/**
 * 同源渲染宿主（**红线：同源渲染的唯一挂载点**）。
 * ---------------------------------------------------------------
 * 【红线】行程内容**只有一份实现** —— `@tripatlas/core/renderer`。
 * 本组件**不做任何行程内容渲染**，只负责：
 * 1. 调用共享包的 `renderTripHtml` 得到完整 HTML 文档；
 * 2. 通过 `src/lib/cssScope.ts` 给渲染器 CSS 加作用域，避免污染 App 外壳；
 * 3. 把 body 内容挂载到 DOM，并以**本组件的宿主元素**为界启动渲染器运行时
 * （日期筛选、费用筛选、Tab 激活态、侧栏折叠、地图数据交接、当前筛选态回传）；
 * 4. 把渲染器输出的 `#map` 容器交给 `MapView`（地图本身不是渲染器的一部分）。
 *
 * ⛔ **绝不允许**在此处或任何页面里用 React 组件"重画"行程 HTML ——
 * 那会破坏「App 里看到的 = AI 侧预览的 = 分享页看到的」这一核心承诺。
 *
 * 【为什么运行时以宿主元素为界，而不是全局 document】
 * 同一页可能挂多个实例（草稿审核的「滑动对照」就挂两个）。渲染器运行时以
 * 传入的 root 为界寻址与派发事件，宿主也就只监听自己的元素 —— 两个实例
 * 不会互相覆盖内容，点筛选也不会串台。
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  annotateEditableAnchors,
  annotateEditableAnchorsNow,
  buildMapPayload,
  buildPlaceCard,
  selectMapScope,
  segmentMatchesFilter as sharedSegmentMatchesFilter,
  type CostActuals,
  type MapDataFilter,
  type MapPayload,
  type RenderLayout,
  type TabKey,
} from '@tripatlas/core/renderer';
import type { StyleTokenMap } from '@tripatlas/core/styles';
import type { TripData } from '@tripatlas/core/types';
import {
  activateTripRuntime,
  bootTripRuntime,
  buildStaticTripArtifacts,
  buildTripArtifacts,
  mirrorBodyClass,
  setTripRuntimeActuals,
  setTripRuntimeData,
} from '../lib/tripRender';
import { MapView } from './MapView';
import { useEscapeLayer } from '../hooks/useEscapeLayer.js';
import { TripMapOverlay } from './TripMapOverlay';
import { PlaceMapActions } from './PlaceMapActions.js';
import type { StopRef } from './ItineraryMap.js';
import { CoordinateOverlay } from './coords/CoordinateOverlay.js';
import { CoordinatePickBar } from './coords/CoordinatePickBar.js';
import { CoordinatePickerDialog } from './coords/CoordinatePickerDialog.js';
import { buildCoordinatePickTargets } from './coords/coordinateTargets.js';
import {
  useCoordinatePick,
  type CoordinateSaveResult,
} from './coords/useCoordinatePick.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { useSessionUserId } from '../session.js';
import { getPlanUiState, patchPlanUiState } from '../lib/planUiStore.js';
import { applyRendererFilter } from '../lib/tripRender.js';
import type { CoordinatePoint } from './coords/coordinateModel.js';

/** 渲染器筛选态（宿主侧镜像；值来自渲染器自己，宿主不另存一份）。 */
export interface TripRenderState {
  /** 行程日期筛选（0 = 全部）。 */
  day: number;
  /** 费用日期筛选（0 = 全部）。 */
  cday: number;
  /** 费用类型筛选（空串 = 全部）。 */
  ctype: string;
  /** 当前点中的看点 key（空串 = 未选）。 */
  spot: string;
}

/** 节点被点击时的事件细节（供「记一笔」定位）。 */
export interface TripNodeDetail {
  /** 节点 key。 */
  key: string;
  /** 第几天。 */
  day_no: number;
  /** 时段（空串 = 当天其他）。 */
  slot: string;
  /** 节点类型（meal / slot / segment / spot）。 */
  kind: string;
}

/** 同源渲染宿主属性。 */
export interface TripSurfaceProps {
  /** 行程数据（唯一真源）。 */
  data: TripData;
  /** 样式令牌覆盖（L3 层）。 */
  styleTokens?: StyleTokenMap;
  /** 需要聚焦的地点 key。 */
  focusKeys?: string[];
  /** 是否允许加载真实地图（分享页也开启；无 key 时自动降级为示意图）。 */
  enableMap?: boolean;
  /**
   * 是否渲染地图区域（默认 true）。
   *
   * 【为什么需要】历史分享链接可能保存了 `show_map = false`（新链接始终显示地图）：
   * 关掉时分享页只留行程文字。地图列是渲染器骨架的一部分，宿主要是不管它，
   * 就会留下一条 420px 左栏 + 一片空白地图列。因此关掉时隐藏地图容器、
   * 让左栏吃满整行，并且**不挂载** `MapView`（不做无意义的地图请求）。
   */
  showMapArea?: boolean;
  /**
   * 窄屏且当前有全屏地图入口时，页内地图列从首帧起隐藏：
   * 入口按钮由 React Portal 在后续渲染才挂进 `#trip-actions`，不能等 CSS 的 `:has` 再隐藏，
   * 否则打开行程/草稿会先闪出一张空白地图卡再塌缩。
   */
  inlineMapHidden?: boolean;
  /** 外部可用的宿主元素引用（用于驱动渲染器筛选）。 */
  hostRef?: RefObject<HTMLDivElement>;
  /** 高度样式。 */
  height?: string;
  /**
   * 渲染布局。
   * - `embedded`（默认）：页面内嵌 —— `#app` 填满宿主容器，隐藏渲染器自带的标题；
   * - `standalone`：完整双栏（用于独立预览 / 分享页整屏展示）。
   */
  layout?: RenderLayout;
  /** 需要渲染的页签（缺省三个全出；分享链接不含预算时传入 `['trip', 'stay']`）。 */
  tabs?: readonly TabKey[];
  /**
   * 「实际记账」列的数据（**只有登录态且传了就出现**）。
   *
   * 【为什么是可选 prop】分享页拿不到账单，不能也不该有这个列；
   * 钱只在 JS 里传，不进 `TripData`、不进 HTML 字符串。
   */
  actuals?: CostActuals | null;
  /** 首次启动时回放的筛选态（宿主从上次的事件里记住的值）。 */
  initialState?: TripRenderState | null;
  /** 筛选态变化（供宿主记住并在重挂时回放）。 */
  onStateChange?: (state: TripRenderState) => void;
  /** 点中某个行程节点（「记一笔」叠加层据此定位）。 */
  onNodeSelect?: (detail: TripNodeDetail) => void;
  /**
   * 全屏地图浮层是否打开（受控）。
   * 地图筛选 / 聚焦 / 看板状态仍由本组件统一持有，浮层与页内地图共用一份。
   */
  mapOpen?: boolean;
  /** 启用每日地点地图按钮：窄屏打开浮层，宽屏聚焦已有并排地图。 */
  onMapOpen?: () => void;
  /** 请求关闭全屏地图浮层（返回键 / Esc / 关闭按钮）。 */
  onMapClose?: () => void;
  /**
   * 坐标编辑：传入后桌面端卡片坐标图标与手机端地图抽屉图标可点击，
   * 在页面地图上选点并二次确认后调用本回调保存手动坐标（GCJ-02）。
   * 无地图可用时回退到手工输入弹层；不传时坐标图标只读展示。
   */
  onSaveCoords?: (placeKey: string, point: CoordinatePoint) => CoordinateSaveResult;
  /** 手工输入弹层中清除坐标（可选）。 */
  onClearCoords?: (placeKey: string) => CoordinateSaveResult;
  /** 宿主的坐标错误提示（显示在确认条 / 手工输入弹层内）。 */
  coordsError?: string | null;
  /** 开始一次坐标编辑时通知宿主（可清理上一次的错误提示）。 */
  onCoordPickStart?: () => void;
  /** 只读草稿：桌面端卡片上显示不可点击的坐标状态图标（移动端不渲染）。 */
  readOnlyCoords?: boolean;
  /**
   * 挂载模式：
   * - `interactive`（默认）：启动渲染器运行时、地图与交互监听；
   * - `static`：只静态挂载共享渲染器产出的 HTML / CSS（不含运行时脚本），
   *   不启动任何监听与地图，供草稿评审等只读预览场景使用（整页单滚动）。
   */
  mode?: 'interactive' | 'static';
  /**
   * 计划 id：传入时把日期筛选与视图 tab 持久化到路由外 store（每次 runtime boot 后回放，
   * 覆盖版本切换 / 行内编辑 / 后台同步重挂）；不传时保持组件内部状态（分享页等）。
   */
  renderStateScope?: string;
  /** 仅主行程提供。day / spot 是一次性定位，today 随日历更新。 */
  itineraryEntry?: { today: number | null; day: number | null; spot: string };
}

/** 渲染器 `trip:filter` 事件的 detail（字段都可能缺省）。 */
export interface TripFilterDetail extends MapDataFilter {
  /** 费用页的「类型」筛选。 */
  category?: string;
  /** 费用页的「日期」筛选（与类型取交集）。 */
  cost_day_no?: number;
}

/** 是否带有效筛选条件（行程日期 / 费用日期 / 费用类型 / 命中日期集合）。 */
export function hasTripFilter(filter: TripFilterDetail | undefined | null): boolean {
  return (
    (typeof filter?.day_no === 'number' && filter.day_no > 0) ||
    Boolean(filter?.mode) ||
    (typeof filter?.cost_day_no === 'number' && filter.cost_day_no > 0) ||
    (typeof filter?.category === 'string' && filter.category !== '') ||
    Array.isArray(filter?.days)
  );
}

/**
 * 按筛选条件收敛交通段（地图与示意图共用同一套口径）。
 *
 * 实现委托共享渲染器的 `segmentMatchesFilter`，宿主不维护第二套判定。
 *
 * @param payload 地图载荷
 * @param filter 渲染器给的筛选态
 */
export function segmentsForFilter(
  payload: MapPayload,
  filter: TripFilterDetail | undefined | null,
): MapPayload['segments'] {
  if (!hasTripFilter(filter)) return payload.segments;
  return payload.segments.filter((segment) =>
    sharedSegmentMatchesFilter(segment, filter ?? null),
  );
}

/**
 * 宿主元素 + 运行时启动参数（`__tripBoot`）。
 *
 * 【为什么要挂在元素上】见 effect 里的注释：脚本异步执行，宿主与自动启动两条路
 * 必须拿到同一份参数，否则「筛选态回放」会随机丢失。
 */
interface TripHostWithBoot extends HTMLElement {
  __tripBoot?: { state: object | null; actuals: unknown };
}

let tripSurfaceScopeSeq = 0;

/**
 * 需要整体重挂才能更新的行程结构指纹（标题 / meta / 天编号）。
 *
 * 地点属性、贴士、口碑等编辑不改这些字段，走运行时增量重画（保留外壳与地图实例）；
 * 标题或天结构变化时仍退回整份重建，保证标题栏与日期 chip 同步。
 */
function tripStructureKey(data: TripData): string {
  return JSON.stringify({
    title: data.title,
    meta: data.meta,
    days: (data.days ?? []).map((day) => day.day_no),
  });
}

/** 同一天重复到访同一地点时，按时间轴节点精确定位原卡片。 */
function findStopElement(host: HTMLElement | null, { dayNo, key, nodeKey }: { dayNo?: number; key: string; nodeKey?: string }) {
  const day = dayNo ? `.daycard[data-d="${dayNo}"]` : '.daycard';
  const spots = host?.querySelectorAll<HTMLElement>(`#daylist ${day} .spot[data-key]`);
  return Array.from(spots ?? []).find(spot => spot.dataset.key === key &&
    (!nodeKey || spot.closest<HTMLElement>('[data-live-node]')?.dataset.liveNode === nodeKey));
}

/** 同源渲染宿主。 */
export function TripSurface({
  data,
  styleTokens,
  focusKeys = [],
  enableMap = true,
  showMapArea = true,
  inlineMapHidden = false,
  hostRef,
  height,
  layout = 'embedded',
  tabs,
  actuals = null,
  initialState = null,
  onStateChange,
  onNodeSelect,
  mapOpen = false,
  onMapOpen,
  onMapClose,
  onSaveCoords,
  onClearCoords,
  coordsError = null,
  onCoordPickStart,
  readOnlyCoords = false,
  mode = 'interactive',
  renderStateScope,
  itineraryEntry,
}: TripSurfaceProps): JSX.Element {
  const isStatic = mode === 'static';
  const userId = useSessionUserId();
  const narrow = useIsNarrowViewport();
  const reactId = useId();
  const instanceScopeRef = useRef('');
  if (!instanceScopeRef.current) {
    tripSurfaceScopeSeq += 1;
    instanceScopeRef.current = `ts${tripSurfaceScopeSeq}-${reactId.replace(/[^A-Za-z0-9_-]/g, '')}`;
  }
  const instanceScope = instanceScopeRef.current;
  const internalRef = useRef<HTMLDivElement | null>(null);
  const targetRef = hostRef ?? internalRef;
  const [mapElement, setMapElement] = useState<HTMLElement | null>(null);
  const [payload, setPayload] = useState<MapPayload | null>(null);
  /** 已挂载的宿主元素（坐标图标叠加层据此观察渲染器重画）。 */
  const [hostElement, setHostElement] = useState<HTMLElement | null>(null);
  /**
   * `#side` 的滚动位置（跨 innerHTML 整体替换保留）。
   *
   * 【为什么需要】数据更新现在走运行时增量重画（不替换 `#side`），滚动位置自然保留；
   * 仅在整体重挂（标题 / 天结构变化、布局切换）替换 `host.innerHTML` 时才会换新 `#side`，
   * 此时用这里的记录恢复位置，避免「改到第 5 天会被弹回第 1 天」。
   */
  const sideScrollRef = useRef(0);
  /**
   * 宿主槽位缓存（`#trip-actions` 等由 React Portal 挂载的节点）。
   *
   * 【为什么】数据一变本组件就整体替换 `host.innerHTML`；若槽位节点跟着重建，
   * 挂在里面的按钮会在一次点击的 mousedown→click 之间被换掉，造成「要点两次」。
   * 重挂前把旧槽位节点摘存下来、重挂后回插同一个节点，Portal 不丢事件。
   */
  const hostSlotsRef = useRef<Map<string, Element>>(new Map());
  /** 渲染器筛选态的最新镜像：重挂（换 data）时回放，保证 chip 与内容一致。 */
  const stateRef = useRef<TripRenderState>(
    initialState ?? { day: 0, cday: 0, ctype: '', spot: '' },
  );
  const enteredScope = useRef<string | null>(null);
  const candidate = itineraryEntry?.today;
  const todayDay = candidate && data.days.some((day) => day.day_no === candidate) ? candidate : null;
  /** 最近一次同步给运行时的实际记账数据快照，避免引用变化触发整页重画。 */
  const actualsKeyRef = useRef('');
  /** 回调走 ref：effect 只在数据/布局变化时重挂，不该因回调换身份重挂。 */
  const callbackRef = useRef({ onStateChange, onNodeSelect });
  callbackRef.current = { onStateChange, onNodeSelect };

  /** 当前筛选条件（日期 / 费用），降级示意图用它只画相关线段与落点。 */
  const [filterDetail, setFilterDetail] = useState<TripFilterDetail>({});
  /** 点「看点」聚焦的单个地点；空串 = 不聚焦。 */
  const [spotKey, setSpotKey] = useState('');
  /** 点当日交通段时选中的段 id（同起终点多段按 id 区分）。 */
  const [activeSegmentId, setActiveSegmentId] = useState('');
  const readingSpot = useRef<HTMLElement | null>(null);
  const openingMapDay = useRef<number | null>(null);
  const [locatedStop, setLocatedStop] = useState<StopRef>();
  const [tripTabActive, setTripTabActive] = useState(true);
  const pendingStop = useRef<StopRef | null>(null);

  /** 坐标编辑会话：桌面内联地图与手机地图抽屉共用同一套状态与确认逻辑。 */
  const coordPick = useCoordinatePick({
    ...(onSaveCoords ? { onSave: onSaveCoords } : {}),
    ...(onClearCoords ? { onClear: onClearCoords } : {}),
    error: coordsError,
  });
  const coordPickSession = coordPick.session;
  const cancelCoordPick = coordPick.cancel;
  useEffect(() => {
    if ((!onSaveCoords || readOnlyCoords) && coordPickSession) cancelCoordPick();
  }, [onSaveCoords, readOnlyCoords, coordPickSession, cancelCoordPick]);
  /** 坐标会话回调需要即时值：统一走 ref，开启 / 回退函数保持稳定。 */
  const coordPickEnvRef = useRef({
    data,
    mapElement,
    mapOpen,
    narrow,
    isStatic,
    enableMap,
    showMapArea,
    onSaveCoords,
    onCoordPickStart,
    pick: coordPick,
  });
  coordPickEnvRef.current = {
    data,
    mapElement,
    mapOpen,
    narrow,
    isStatic,
    enableMap,
    showMapArea,
    onSaveCoords,
    onCoordPickStart,
    pick: coordPick,
  };

  /** 点击卡片 / 地图目录坐标图标：先聚焦目标，再进入地图拾取（无地图可用时回退手工输入）。 */
  const startCoordPick = useCallback((placeKey: string, relatedKeys?: readonly string[]): void => {
    const env = coordPickEnvRef.current;
    if (!env.onSaveCoords) return;
    const { targets, initialKey } = buildCoordinatePickTargets(env.data, placeKey, relatedKeys);
    if (targets.length === 0) return;
    // 地图聚焦：景点单点 / 交通段两端（抽屉条目同步高亮）。
    // 还没坐标的目标不参与聚焦：带着无坐标 key 去聚焦会让底图回退到全程视野（视角被重置）。
    const hasCoords = (key: string): boolean =>
      targets.some((target) => target.key === key && target.coords !== null && target.coords !== undefined);
    if (relatedKeys && relatedKeys.length > 1) {
      if (relatedKeys.every(hasCoords)) {
        setSpotKey('');
        const fromKey = relatedKeys[0];
        const toKey = relatedKeys[1];
        const matched = env.data.segments.find(
          (segment) => segment.from_key === fromKey && segment.to_key === toKey,
        );
        setActiveSegmentId(matched?.id ?? '');
      }
    } else if (hasCoords(initialKey)) {
      setActiveSegmentId('');
      setSpotKey(placeKey);
    }
    const hasOverlayMap = env.mapOpen;
    const hasInlineMap =
      Boolean(env.mapElement) && !env.isStatic && env.enableMap && env.showMapArea && !env.narrow;
    env.onCoordPickStart?.();
    env.pick.start({ targets, initialKey }, { manual: !(hasOverlayMap || hasInlineMap) });
  }, []);

  /** 当前地图实例无法拾取（降级为示意图 / 不支持）时回退到手工输入弹层。 */
  const handlePickUnavailable = useCallback((): void => {
    coordPickEnvRef.current.pick.fallbackToManual();
  }, []);

  /** 地图拾取中的 Esc 取消本次会话（不写入）。 */
  const coordPickingActive = Boolean(coordPickSession?.map);
  useEscapeLayer(coordPickingActive, () => coordPickEnvRef.current.pick.cancel(), 'trip-surface-coord-pick');

  /** 地图浮层关闭时取消未完成的坐标会话，避免确认条挂在不可见的地图上。 */
  const lastMapOpenRef = useRef(mapOpen);
  useEffect(() => {
    if (lastMapOpenRef.current && !mapOpen) {
      coordPickEnvRef.current.pick.cancel();
      openingMapDay.current = null;
    }
    lastMapOpenRef.current = mapOpen;
  }, [mapOpen]);

  // 渲染产物：fragment 是**共享包产出的原始 HTML**，一字不改。
  // 交互模式只在挂载 / 重挂时构建整份产物；数据更新走运行时增量重画（见下方 data effect）。
  // 静态只读模式不内联运行时脚本与数据区，挂载后不启动任何监听 / 地图。
  const renderOptions = useMemo(
    () => ({
      layout,
      instanceScope,
      ...(styleTokens ? { styleTokens } : {}),
      ...(tabs ? { tabs } : {}),
    }),
    [layout, instanceScope, styleTokens, tabs],
  );
  const renderOptionsRef = useRef(renderOptions);
  renderOptionsRef.current = renderOptions;
  const dataRef = useRef(data);
  dataRef.current = data;
  /** 整体重挂计数器（运行时不可用 / 结构变化时退回整份重建）。 */
  const [remountNonce, setRemountNonce] = useState(0);
  const renderOptionsKey = JSON.stringify({
    layout,
    tabs: tabs ?? null,
    styleTokens: styleTokens ?? null,
  });
  const mountKey = JSON.stringify({
    renderOptionsKey,
    instanceScope,
    isStatic,
    showMapArea,
    inlineMapHidden,
    narrow,
    renderStateScope,
    userId,
    remountNonce,
  });
  /** 已挂载进运行时的数据引用（`null` = 尚未挂载）；同引用跳过增量更新。 */
  const appliedDataRef = useRef<TripData | null>(null);
  /** 当前挂载对应的结构指纹；标题 / 天结构变化时退回整体重挂。 */
  const mountedStructureRef = useRef('');

  // 静态只读预览需要随数据变化重建产物；交互模式只需 CSS（与数据无关）。
  const staticArtifacts = useMemo(
    () => (isStatic ? buildStaticTripArtifacts(data, instanceScope) : null),
    [isStatic, data, instanceScope],
  );
  const scopedCss = useMemo(
    () =>
      isStatic
        ? (staticArtifacts?.scopedCss ?? '')
        : buildTripArtifacts(dataRef.current, renderOptionsRef.current).scopedCss,
    // 交互模式只在布局 / 作用域变化时重算，数据更新不影响 CSS。
    [isStatic, staticArtifacts, instanceScope, renderOptionsKey],
  );

  useLayoutEffect(() => {
    setHostElement(targetRef.current);
  }, [targetRef, isStatic, mountKey]);

  /**
   * 静态只读模式必须在浏览器布局前把共享渲染器 HTML 写入宿主：
   * 若等到 passive effect 才填充，切换改前/改后时新面板会先以一帧空内容参与布局，
   * 评审页滚动容器的高度瞬间塌陷，滚动位置被浏览器夹回顶部。
   */
  useLayoutEffect(() => {
    if (!isStatic || !staticArtifacts) return undefined;
    const host = targetRef.current;
    if (!host) return undefined;
    host.innerHTML = staticArtifacts.fragment;
    return () => {
      host.innerHTML = '';
    };
  }, [staticArtifacts, targetRef, isStatic]);

  // 非静态宿主与静态预览一样在布局阶段写入渲染产物：MapView 的 Portal 与槽位
  // 在同一帧提交，浏览器首次绘制前就已有地图占位/窄屏隐藏态，不会先画一帧空白地图列。
  useLayoutEffect(() => {
    const host = targetRef.current;
    if (!host || isStatic) return undefined;
    const currentData = dataRef.current;
    const artifacts = buildTripArtifacts(currentData, renderOptionsRef.current);

    // 0) 读取跨重挂的日期/视图状态；把启动参数（筛选态 / 实际记账数据）挂在根元素上：
    // 动态插入的 `<script>` 由浏览器**排队**执行，宿主这次同步启动可能赶在脚本
    // 安装之前 —— 那时由运行时的自动启动接手，读这里同一份参数，行为一致。
    const persisted = renderStateScope ? getPlanUiState(userId, renderStateScope) : {};
    const persistedDay =
      typeof persisted.rendererDay === 'number' && Number.isFinite(persisted.rendererDay)
        ? persisted.rendererDay
        : undefined;
    const scope = JSON.stringify([userId, renderStateScope]);
    const entry = enteredScope.current !== scope ? itineraryEntry : undefined;
    const explicit = entry?.day != null;
    const fresh = entry && !initialState && !focusKeys.length && !persisted.rendererView;
    const defaultDay = fresh ? todayDay ?? 0 : stateRef.current.day;
    let bootState: TripRenderState = {
      ...stateRef.current,
      day: entry?.day ?? persistedDay ?? defaultDay,
      spot: entry ? entry.spot : stateRef.current.spot,
    };
    if (entry) enteredScope.current = scope;

    // 1) 挂载共享包产出的 body 内容。
    host.innerHTML = artifacts.fragment;
    // 1.1) 回插之前缓存的宿主槽位节点（保持同一个 DOM 节点，Portal 与点击不丢）。
    host.querySelectorAll<HTMLElement>('[data-host-slot]').forEach((placeholder) => {
      const name = placeholder.getAttribute('data-host-slot') ?? '';
      if (name === '') return;
      const cached = hostSlotsRef.current.get(name);
      if (cached) placeholder.replaceWith(cached);
      else hostSlotsRef.current.set(name, placeholder);
    });

    // 1.2) 目标日期在新版本中不存在（天数变少）时回落「全部」0 并更新 store。
    if (bootState.day > 0 && !host.querySelector(`#daybar button[data-day="${bootState.day}"]`)) {
      bootState = { ...bootState, day: 0, spot: '' };
    }
    if (renderStateScope && (explicit || bootState.day !== (persistedDay ?? 0))) {
      patchPlanUiState(userId, renderStateScope, {
        rendererDay: bootState.day,
        ...(explicit ? { rendererView: 'trip' } : {}),
      });
    }
    stateRef.current = bootState;
    (host as TripHostWithBoot).__tripBoot = { state: bootState, actuals };

    // 2.1) 恢复 `#side` 滚动位置（新元素，必须在替换之后设）。
    const nextSide = host.querySelector<HTMLElement>('#side');
    if (nextSide && sideScrollRef.current > 0) nextSide.scrollTop = sideScrollRef.current;

    // 3) 折叠态镜像：渲染器把状态写在 `document.body.collapsed` 上。
    const cleanupMirror = mirrorBodyClass(host);

    // 4) 以本宿主为界启动运行时，并回放上次的筛选态（chip 高亮与内容必须一致）。
    // 在运行时启动前选中恢复的页签，避免用隐藏页签的筛选去校验已保存的地点。
    const view = renderStateScope && !explicit ? persisted.rendererView : undefined;
    const radio = view === 'trip' || view === 'cost' || view === 'stay'
      ? host.querySelector<HTMLInputElement>(`input[data-tab-key="tab-${view}"]`)
      : undefined;
    if (radio) radio.checked = true;
    let initialFilter: TripFilterDetail = {};
    const rememberFilter = (event: Event): void => {
      if (event.target === host) initialFilter = (event as CustomEvent<TripFilterDetail>).detail ?? {};
    };
    host.addEventListener('trip:filter', rememberFilter);
    // 执行共享包生成的同一段运行时脚本（React 的 innerHTML 不会自动执行 script）。
    activateTripRuntime(host);
    const bridge = bootTripRuntime(host, {
      state: bootState,
      actuals,
    });
    radio?.dispatchEvent(new Event('change', { bubbles: true }));
    host.removeEventListener('trip:filter', rememberFilter);
    setFilterDetail(initialFilter);
    const renderedState = window.__tripRendererGetState?.(host);
    if (typeof renderedState?.spot === 'string') stateRef.current = { ...bootState, spot: renderedState.spot };
    setSpotKey(stateRef.current.spot);
    setActiveSegmentId('');
    setLocatedStop(undefined);
    actualsKeyRef.current = JSON.stringify(actuals ?? null);

    // 4.5) 运行时首次 paint 之后再给 DOM 打稳定锚点（data-eid），并在后续重渲染后自动重打。
    // 就地编辑交互由页面（`ItineraryTab`）挂到这些锚点上，本组件只负责"锚点可靠"；
    // 顺序不能反：boot 会重画 #daylist，先打标会被这次重画清掉。
    setTripTabActive(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-trip"]')?.checked ?? true);
    const detachAnchors = annotateEditableAnchors(host, currentData);

    // 5) 从当前行程数据派生地图数据，并清空地图占位（地图由 MapView 接管）。
    setPayload(buildMapPayload(currentData));
    const mapContainer = host.querySelector<HTMLElement>('#map');
    if (mapContainer && showMapArea) {
      mapContainer.innerHTML = '';
      if (narrow && inlineMapHidden) {
        // 窄屏由全屏地图浮层承接：同步隐藏并不要再挂第二个隐藏的 MapView。
        mapContainer.style.display = 'none';
        mapContainer.style.background = '';
        setMapElement(null);
      } else {
        mapContainer.style.background = 'var(--surface-2)';
        setMapElement(mapContainer);
      }
    } else {
      // 分享链接关掉「在地图上看」：收起地图列，让左栏吃满整行，且不挂载 MapView。
      if (mapContainer) {
        mapContainer.innerHTML = '';
        mapContainer.style.display = 'none';
      }
      const side = host.querySelector<HTMLElement>('#side');
      if (side && !showMapArea) side.style.width = '100%';
      setMapElement(null);
    }

    appliedDataRef.current = currentData;
    mountedStructureRef.current = tripStructureKey(currentData);

    return () => {
      // 清空 innerHTML 之前先把 `#side` 的滚动位置存下来 —— 下一次 effect 拿到的
      // 是一个**全新**元素，不复位就等于「每改一个字弹回第 1 天」（见 sideScrollRef）。
      const side = host.querySelector<HTMLElement>('#side');
      if (side) sideScrollRef.current = side.scrollTop;
      bridge?.destroy?.();
      detachAnchors();
      cleanupMirror();
      // 清空之前先缓存宿主槽位节点，下一次重挂回插同一个节点。
      host.querySelectorAll<HTMLElement>('[data-host-slot]').forEach((slot) => {
        const name = slot.getAttribute('data-host-slot') ?? '';
        if (name !== '') hostSlotsRef.current.set(name, slot);
      });
      host.innerHTML = '';
      appliedDataRef.current = null;
      mountedStructureRef.current = '';
      setMapElement(null);
    };
    // actuals 不进依赖：它是「数据更新」而不是「重新挂载」的触发条件（见下方 effect）。
  }, [mountKey, targetRef, isStatic]);

  // 只标记渲染器自己的按钮。跨午夜不能重启运行时或触发日期点击。
  useLayoutEffect(() => {
    if (isStatic || todayDay === null) return;
    const chip = targetRef.current?.querySelector<HTMLButtonElement>(`#daybar button[data-day="${todayDay}"]`);
    if (!chip) return;
    const label = chip.textContent;
    chip.textContent = `${label} · 今天`;
    chip.setAttribute('aria-current', 'date');
    return () => {
      chip.textContent = label;
      chip.removeAttribute('aria-current');
    };
  }, [mountKey, targetRef, isStatic, todayDay]);

  /**
   * 数据更新：位置属性 / 贴士 / 口碑等编辑不改标题与天结构时，只把新数据交给运行中的
   * 渲染器实例增量重画（保留外壳、滚动位置、`#map` 与地图实例，避免整页重挂卡顿）。
   * 标题 / 天结构变化或运行时不可用时才退回整体重挂。
   */
  useLayoutEffect(() => {
    if (isStatic) return;
    const host = targetRef.current;
    const applied = appliedDataRef.current;
    if (!host || applied === null || applied === data) return;
    if (mountedStructureRef.current === tripStructureKey(data) && setTripRuntimeData(host, data)) {
      // 运行时重画了 #daylist：同步补回 data-eid 锚点，不等 MutationObserver 微任务。
      annotateEditableAnchorsNow(host);
      appliedDataRef.current = data;
      setPayload(buildMapPayload(data));
      return;
    }
    setRemountNonce((nonce) => nonce + 1);
  }, [data, isStatic, targetRef, remountNonce]);

  /** 实际记账数据变化：只换列数据，不重挂行程（重挂会丢滚动位置与就地编辑焦点）。 */
  useEffect(() => {
    const host = targetRef.current;
    if (!host) return;
    const key = JSON.stringify(actuals ?? null);
    if (actualsKeyRef.current === key) return;
    actualsKeyRef.current = key;
    // 运行时脚本若尚未安装（异步执行 / 自动启动路径），把最新数据同步到启动参数里，
    // 让 auto-boot 拿到的是最新值而不是挂载瞬间的旧值。
    const boot = (host as TripHostWithBoot).__tripBoot;
    if (boot) boot.actuals = actuals ?? null;
    setTripRuntimeActuals(host, actuals ?? null);
  }, [actuals, targetRef, mountKey]);

  const locatePlace = useCallback((stop: StopRef, origin: HTMLElement) => {
    targetRef.current?.dispatchEvent(new CustomEvent('trip:locate-place', {
      detail: { place_key: stop.key, origin, day_no: stop.dayNo },
    }));
    setLocatedStop(stop);
  }, [targetRef]);

  const openPlaceMap = (stop: StopRef, button: HTMLButtonElement): void => {
    // 同一地点可出现多次。记录实际入口，并让浮层按此还焦。
    readingSpot.current = button;
    if (narrow) button.focus({ preventScroll: true });
    locatePlace(stop, button);
    if (narrow) {
      openingMapDay.current = stop.dayNo;
      onMapOpen?.();
    }
  };

  /** 监听本实例的筛选与聚焦；推导范围时统一使用当前行程载荷。 */
  useLayoutEffect(() => {
    const host = targetRef.current;
    if (!host || isStatic) return undefined;
    const onFilter = (event: Event): void => setFilterDetail((event as CustomEvent<TripFilterDetail>).detail ?? {});
    const onState = (event: Event): void => {
      const detail = (event as CustomEvent<TripRenderState>).detail;
      if (!detail) return;
      stateRef.current = detail;
      if (renderStateScope && typeof detail.day === 'number') {
        patchPlanUiState(userId, renderStateScope, { rendererDay: detail.day });
      }
      callbackRef.current.onStateChange?.(detail);
    };
    const onTab = (event: Event): void => {
      const detail = (event as CustomEvent<{ tab?: unknown }>).detail;
      if (!detail || typeof detail.tab !== 'string' || detail.tab === '') return;
      setTripTabActive(detail.tab === 'trip');
      if (renderStateScope) {
        patchPlanUiState(userId, renderStateScope, { rendererView: detail.tab });
      }
    };
    const onNode = (event: Event): void => {
      const detail = (event as CustomEvent<TripNodeDetail>).detail;
      if (!detail || !detail.key) return;
      callbackRef.current.onNodeSelect?.(detail);
    };
    const onFocus = (event: Event): void => {
      const detail = (event as CustomEvent<{ place_key?: string; origin?: HTMLElement }>).detail;
      const origin = detail?.origin;
      const dayNo = Number(origin?.closest<HTMLElement>('.daycard')?.dataset.d);
      if (origin && detail.place_key && dayNo) {
        if (origin.hasAttribute('data-map-card')) readingSpot.current = origin;
        const nodeKey = origin.closest<HTMLElement>('[data-live-node]')?.dataset.liveNode;
        setLocatedStop({ dayNo, key: detail.place_key, nodeKey });
      } else setLocatedStop(undefined);
      setSpotKey(typeof detail?.place_key === 'string' ? detail.place_key : '');
      setActiveSegmentId('');
    };
    /** 当日交通段卡点击：只选中这一段并挪地图到两端，不弹地点看板。 */
    const onSegmentFocus = (event: Event): void => {
      const detail = (event as CustomEvent<{
        segment_id?: string;
        from_key?: string;
        to_key?: string;
      }>).detail;
      setSpotKey('');
      setLocatedStop(undefined);
      if (typeof detail?.segment_id === 'string') {
        setActiveSegmentId(detail.segment_id);
        return;
      }
      const keys = [detail?.from_key, detail?.to_key].filter(
        (key): key is string => typeof key === 'string' && key !== '',
      );
      const matched =
        keys.length === 2
          ? dataRef.current.segments.find(
              (segment) => segment.from_key === keys[0] && segment.to_key === keys[1],
            )
          : undefined;
      setActiveSegmentId(matched?.id ?? '');
    };
    /**
     * 只认「自己这一份」的事件：运行时在 `root` 上派发（`bubbles: true`），
     * 因此本宿主与 document 都能收到。同页多实例时，别的宿主派发的事件
     * `event.target` 是**它**的元素 —— 直接忽略，否则点筛选会串台。
     * 直接派发在 document 上的事件同样接受。
     */
    const own = (event: Event): boolean => event.target === host || event.target === document;
    const guarded = (handler: (event: Event) => void) => (event: Event): void => {
      if (own(event)) handler(event);
    };
    const filterListener = guarded(onFilter);
    const stateListener = guarded(onState);
    const tabListener = guarded(onTab);
    const nodeListener = guarded(onNode);
    const focusListener = guarded(onFocus);
    const segmentListener = guarded(onSegmentFocus);
    host.addEventListener('trip:filter', filterListener);
    host.addEventListener('trip:state', stateListener);
    host.addEventListener('trip:tab', tabListener);
    host.addEventListener('trip:node', nodeListener);
    host.addEventListener('trip:focus', focusListener);
    host.addEventListener('trip:focus-segment', segmentListener);
    // 直接派发在 document 上的同名事件同样接受。
    document.addEventListener('trip:filter', filterListener);
    document.addEventListener('trip:tab', tabListener);
    document.addEventListener('trip:focus', focusListener);
    document.addEventListener('trip:focus-segment', segmentListener);
    return () => {
      host.removeEventListener('trip:filter', filterListener);
      host.removeEventListener('trip:state', stateListener);
      host.removeEventListener('trip:tab', tabListener);
      host.removeEventListener('trip:node', nodeListener);
      host.removeEventListener('trip:focus', focusListener);
      host.removeEventListener('trip:focus-segment', segmentListener);
      document.removeEventListener('trip:filter', filterListener);
      document.removeEventListener('trip:tab', tabListener);
      document.removeEventListener('trip:focus', focusListener);
      document.removeEventListener('trip:focus-segment', segmentListener);
    };
  }, [isStatic, targetRef, renderStateScope, userId]);

  const syncMapSelection = useCallback((place_key: string, segment_id = '', day_no?: number) => {
    targetRef.current?.dispatchEvent(new CustomEvent('trip:map-selection', {
      detail: { place_key, segment_id, day_no },
    }));
  }, [targetRef]);

  /** 点浮层跳转目录的景点条目：单点聚焦并清掉路段选中。 */
  const handleSelectPlace = useCallback((key: string, dayNo?: number, nodeKey?: string): void => {
    if (dayNo && nodeKey) {
      const origin = findStopElement(targetRef.current, { dayNo, key, nodeKey });
      if (origin) {
        locatePlace({ dayNo, key, nodeKey }, origin);
        return;
      }
    }
    // 地图落点没有到访时段，和正文一样取当前范围内的首站，不沿用上一次站序点击。
    const first = !dayNo && !mapOpen ? findStopElement(targetRef.current, { key }) : undefined;
    const firstDay = Number(first?.closest<HTMLElement>('.daycard')?.dataset.d);
    syncMapSelection(key, '', dayNo);
    setActiveSegmentId('');
    setSpotKey(key);
    setLocatedStop(dayNo ? { dayNo, key, nodeKey } : firstDay ? {
      dayNo: firstDay, key, nodeKey: first?.closest<HTMLElement>('[data-live-node]')?.dataset.liveNode,
    } : undefined);
  }, [syncMapSelection, targetRef, locatePlace, mapOpen]);
  /** 点交通段（目录 / 地图 / 列表面板）：按段 id 选中；再点同一段或传空串取消。 */
  const handleSelectSegment = useCallback((segmentId: string): void => {
    setSpotKey('');
    setLocatedStop(undefined);
    const next = activeSegmentId === segmentId ? '' : segmentId;
    syncMapSelection('', next);
    setActiveSegmentId(next);
  }, [activeSegmentId, syncMapSelection]);
  const handleClearSpot = useCallback((): void => {
    syncMapSelection('');
    setSpotKey('');
    setLocatedStop(undefined);
  }, [syncMapSelection]);

  // 地图浏览不驱动正文重画。只有「查看这一站」才切换日期、移动阅读位置；
  // 浮层关闭后再定位，避免被对话框还焦覆盖。
  const viewStop = useCallback((dayNo: number, key: string, nodeKey?: string): void => {
    const target = { dayNo, key, nodeKey };
    if (mapOpen) {
      pendingStop.current = target;
      return;
    }
    const host = targetRef.current;
    if (!host || !data.days.some(day => day.day_no === dayNo && day.place_keys.includes(key))) return;
    const tab = host.querySelector<HTMLInputElement>('input[data-tab-key="tab-trip"]');
    if (tab && !tab.checked) tab.click();
    if (stateRef.current.day && stateRef.current.day !== dayNo) applyRendererFilter(host, { day_no: dayNo });
    const spot = findStopElement(host, target);
    if (!spot) return;
    locatePlace(target, spot);
    spot.focus({ preventScroll: true });
    spot.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [mapOpen, targetRef, data.days, locatePlace]);
  useEffect(() => {
    if (mapOpen || !pendingStop.current) return;
    const { dayNo, key, nodeKey } = pendingStop.current;
    pendingStop.current = null;
    viewStop(dayNo, key, nodeKey);
  }, [mapOpen, viewStop]);
  const navigation = onMapOpen && tripTabActive && !coordPickSession ? {
    itineraryDays: data.days,
    ...(locatedStop && locatedStop.key === spotKey ? { locatedStop } : {}),
    onViewStop: viewStop,
    onReturnToTrip: () => {
      if (mapOpen) return; // 浮层通过 useCustomModal 自动还焦。
      const origin = readingSpot.current;
      const target = origin?.isConnected && origin.getClientRects().length ? origin : targetRef.current?.querySelector<HTMLElement>('#daybar [aria-pressed="true"]');
      target?.focus({ preventScroll: true });
    },
  } : {};
  const mapScope = useMemo(() => payload && selectMapScope(data, payload, filterDetail), [data, payload, filterDetail]);
  const filteredFocusKeys = hasTripFilter(filterDetail) ? mapScope?.keys ?? [] : focusKeys;
  const filteredEmpty = hasTripFilter(filterDetail) && mapScope?.places.length === 0;
  const clearMapFilter = hasTripFilter(filterDetail) ? () => {
    const host = targetRef.current;
    if (!host) return;
    if (tripTabActive) applyRendererFilter(host, { day_no: 0 });
    else window.__tripRendererSetState?.({ cday: 0, ctype: '' }, host);
  } : undefined;
  useLayoutEffect(() => {
    if (!mapScope || (mapOpen && tripTabActive)) return; // 行程浮层有自己的日期范围。
    if (spotKey && !mapScope.places.some(place => place.key === spotKey)) handleClearSpot();
    if (activeSegmentId && !mapScope.segments.some(segment => segment.id === activeSegmentId)) handleSelectSegment('');
    if (locatedStop && filterDetail.day_no && locatedStop.dayNo !== filterDetail.day_no) setLocatedStop(undefined);
  }, [mapScope, mapOpen, tripTabActive, spotKey, activeSegmentId, locatedStop, filterDetail.day_no, handleClearSpot, handleSelectSegment]);
  /** 坐标编辑会话中的确认条：桌面端浮在页内地图上，手机端放进地图抽屉顶部。 */
  const coordPickMapMode = Boolean(coordPickSession?.map);
  const coordPickBarNode =
    coordPickSession && coordPickSession.map && coordPick.target ? (
      <CoordinatePickBar
        targets={coordPickSession.targets}
        activeKey={coordPickSession.activeKey}
        picked={coordPickSession.picked}
        busy={coordPick.busy}
        error={coordPick.error}
        variant={mapOpen ? 'inline' : 'floating'}
        onSelectTarget={coordPick.switchTarget}
        onCancel={coordPick.cancel}
        onConfirm={coordPick.confirm}
      />
    ) : null;
  /** 拾取中不显示地点看板，避免盖住地图点击区域。 */
  const mapPlaceCard = coordPickSession
    ? undefined
    : spotKey
      ? buildPlaceCard(data, spotKey)
      : undefined;
  const coordPickMarker = coordPickMapMode ? (coordPickSession?.picked ?? null) : null;

  return (
    <>
      {/*
        渲染器 CSS（已加 `.trip-render-host` 作用域前缀）。
        必须是宿主的**兄弟节点**：挂载时会整体替换宿主的 innerHTML。
      */}
      <style data-testid="trip-scoped-css" dangerouslySetInnerHTML={{ __html: scopedCss }} />
      <div
        ref={targetRef}
        className={isStatic ? 'trip-render-host trip-render-host--static' : 'trip-render-host'}
        data-testid="trip-render-host"
        data-trip-scope={instanceScope}
        data-trip-place-actions={onMapOpen ? '1' : undefined}
        style={height ? { height } : undefined}
      />
      {onMapOpen ? <PlaceMapActions host={hostElement} places={data.places} dialog={narrow} onLocate={openPlaceMap} /> : null}
      {mapElement && !mapOpen
        ? createPortal(
            <MapView
              {...navigation}
              payload={payload}
              focusKeys={filteredFocusKeys}
              empty={filteredEmpty}
              onClearFilter={clearMapFilter}
              filter={filterDetail}
              spotKey={spotKey}
              activeSegmentId={activeSegmentId}
              placeCard={mapPlaceCard}
              onClearSpot={handleClearSpot}
              onSelectPlace={handleSelectPlace}
              onSelectSegment={handleSelectSegment}
              enableMap={enableMap}
              picking={coordPickMapMode}
              pickMarker={coordPickMarker}
              onPickPoint={coordPick.pick}
              onPickUnavailable={handlePickUnavailable}
            />,
            mapElement,
          )
        : null}
      {!mapOpen && coordPickBarNode && mapElement
        ? createPortal(coordPickBarNode, mapElement)
        : null}
      {mapOpen && payload ? (
        <TripMapOverlay
          {...navigation}
          data={data}
          payload={payload}
          filter={filterDetail}
          focusKeys={filteredFocusKeys}
          empty={filteredEmpty}
          onClearFilter={clearMapFilter}
          spotKey={spotKey}
          activeSegmentId={activeSegmentId}
          placeCard={mapPlaceCard}
          enableMap={enableMap}
          enableDayFilter={tripTabActive}
          initialDay={openingMapDay.current}
          onClose={() => onMapClose?.()}
          onSelectPlace={handleSelectPlace}
          onSelectSegment={handleSelectSegment}
          onClearSpot={handleClearSpot}
          picking={coordPickMapMode}
          pickMarker={coordPickMarker}
          onPickPoint={coordPick.pick}
          onPickUnavailable={handlePickUnavailable}
          {...(onSaveCoords && !readOnlyCoords ? { onPickCoords: startCoordPick } : {})}
          {...(coordPickBarNode ? { pickBar: coordPickBarNode } : {})}
        />
      ) : null}
      {!narrow && (onSaveCoords || readOnlyCoords) ? (
        <CoordinateOverlay
          host={hostElement}
          places={data.places}
          segments={data.segments}
          readOnly={Boolean(readOnlyCoords) || !onSaveCoords}
          {...(onSaveCoords ? { onPick: startCoordPick } : {})}
        />
      ) : null}
      {coordPickSession && !coordPickSession.map ? (
        <CoordinatePickerDialog
          open
          targets={coordPickSession.targets}
          initialKey={coordPickSession.activeKey}
          busy={coordPick.busy}
          error={coordPick.error}
          onClose={coordPick.cancel}
          onConfirm={coordPick.confirmManual}
          {...(onClearCoords ? { onClear: coordPick.clearManual } : {})}
        />
      ) : null}
    </>
  );
}

export default TripSurface;
