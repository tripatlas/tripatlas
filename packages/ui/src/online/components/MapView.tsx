/**
 * 地图视图（可降级）。
 * ---------------------------------------------------------------
 * 【红线 · 地图可降级】
 * - 首选：高德 / 腾讯在线地图（由 `src/lib/mapAdapter.ts` 的适配器决定，靠凭证启用）；
 * - 降级形态**唯一**：凭证缺失 / 引擎没起来 / 5s 未就绪 / 离线 一律渲染
 * **自带示意图**（`SketchMap`：公开瓦片 + SVG 点线），**不白屏、不报错**；
 * 瓦片也拉不到时只剩 SVG 点线，仍可看行程。
 * - 失败时保留唯一保底形态（示意图），但降级条区分原因（网络不可用 / 当前来源未授权 /
 *   授权校验失败 / 加载失败），不暴露凭证、供应商细节或内部堆栈；宿主网络恢复时自动重试一次。
 * - 供应商可替换：实际渲染委托给 `src/lib/mapAdapter.ts` 的适配器。
 *
 * 【为什么降级只留示意图】只给一串「地点 · 坐标」时，用户看到的是清单而不是地图，
 * 会以为地图坏了。示意图即使瓦片被拦也仍有点线骨架，是「像地图」的最小保底形态；
 * 不提供「看列表 / 看示意图」切换。
 *
 * 【数据来源】地图数据由共享渲染器的 `buildMapPayload(data)` 从当前行程派生，
 * 宿主与渲染器运行时使用同一份派生逻辑。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { MapPayload } from '@tripatlas/core/renderer';
import type { PlaceCard, PopupPosition } from '@tripatlas/core/renderer';
import { hasMapPoint, mapEmptyText, positionMapPopup, sanitizeHttpUrl } from '@tripatlas/core/renderer';
import {
  getMapAdapter,
  isMapConfigured,
  type LngLatPoint,
  type MapAnchor,
  type MapFilter,
  type MapInstance,
  type MapPickSession,
} from '../lib/mapAdapter';
import { useItineraryMap, type StopRef } from './ItineraryMap';
import type { ItineraryDay } from '@tripatlas/core/types';
import { SketchMap } from './SketchMap';
import { getHostPort } from '../host.js';

/** 把适配器的失败码/错误信息翻译成降级条可读原因（不暴露密钥或内部堆栈）。 */
function mapFailureText(code: string | null | undefined): string {
  const text = String(code ?? '').toLowerCase();
  if (text.includes('invalid_user_domain')) return '地图服务未授权当前应用来源';
  if (
    text.includes('invalid_user_scode') ||
    text.includes('userkey_plat_nomatch') ||
    text.includes('invalid_user_key')
  ) {
    return '在线地图授权校验失败';
  }
  if (text.includes('network') || text.includes('timeout')) return '网络不可用，在线地图加载失败';
  return '在线地图加载失败';
}

export { positionMapPopup };
export type { PopupPosition };

/** 地点看板分组顺序与标题（与每日行程地点行共用同一套字段模型）。 */
const PLACE_CARD_GROUPS: ReadonlyArray<{ key: PlaceCard['fields'][number]['group']; title: string }> = [
  { key: 'info', title: '实用信息' },
  { key: 'tips', title: '看点与贴士' },
  { key: 'rating', title: '口碑依据' },
];

/** 地图视图属性。 */
export interface MapViewProps {
  itineraryDays?: Pick<ItineraryDay, 'day_no' | 'place_keys' | 'timeline'>[];
  /** 地图由每日卡片打开时，记住对应日期上的这一次到访。 */
  locatedStop?: StopRef;
  onViewStop?: (dayNo: number, key: string, nodeKey?: string) => void;
  onReturnToTrip?: () => void;
  /** 浮层展开时复用跳转目录，不再并排放第二组站点。 */
  directory?: { expanded: boolean; selected?: StopRef; preview?: StopRef; select: (stop: StopRef) => void };
  /** 渲染器输出的地图序列化数据。 */
  payload: MapPayload | null;
  /** 需要聚焦的地点 key。 */
  focusKeys?: string[];
  /** 筛选要求可见集合为空，不回退成全量。 */
  empty?: boolean;
  onClearFilter?: () => void;
  /** 渲染器当前的日期 / 费用类型筛选（降级示意图据此只画相关线段）。 */
  filter?: MapFilter;
  /** 单点聚焦（点击「看点」时传入地点 key）。 */
  spotKey?: string;
  /** 当前选中的交通段 id（统一用段 id 区分同起终点的多段）。 */
  activeSegmentId?: string;
  /** 地图点击看板内容（由共享渲染器构建，宿主只摆放纯文本）。 */
  placeCard?: PlaceCard;
  /** 清除单点聚焦，回到筛选视野。 */
  onClearSpot?: () => void;
  /** 是否允许加载真实地图（false 时直接使用公开瓦片示意图）。 */
  enableMap?: boolean;
  /** 地点被点击时的回调。 */
  onSelectPlace?: (key: string, dayNo?: number, nodeKey?: string) => void;
  /** 线段被点击时的回调（再次点击由宿主切换选中/取消）。 */
  onSelectSegment?: (segmentId: string) => void;
  /** 坐标拾取模式：为 true 时点击 / 轻点地图拾取坐标并显示临时标记。 */
  picking?: boolean;
  /** 拾取中的临时标记位置（null / 缺省不显示）。 */
  pickMarker?: LngLatPoint | null;
  /** 拾取到坐标（GCJ-02）时回调。 */
  onPickPoint?: (point: LngLatPoint) => void;
  /** 当前地图无法拾取（降级为示意图 / 适配器不支持 / 建图失败）时回调，宿主回退手工输入。 */
  onPickUnavailable?: () => void;
}

/** 地图视图。 */
const EMPTY_KEYS: string[] = [];
export function MapView(props: MapViewProps): JSX.Element {
  const route = useItineraryMap(props);
  const {
    payload,
    focusKeys = EMPTY_KEYS,
    empty = false,
    onClearFilter,
    filter,
    spotKey = '',
    activeSegmentId = '',
    placeCard,
    onClearSpot,
    enableMap = true,
    onSelectPlace,
    onSelectSegment,
    picking = false,
    pickMarker = null,
    onPickPoint,
    onPickUnavailable,
  } = props;
  const filtered = empty || Boolean(filter?.day_no || filter?.mode || Array.isArray(filter?.days));
  const visibleKeys = filtered ? focusKeys : undefined;
  const visiblePlaces = useMemo(() => {
    const wanted = visibleKeys && new Set(visibleKeys);
    return empty ? [] : payload?.places.filter(place => !wanted || wanted.has(place.key)) ?? [];
  }, [payload, visibleKeys, empty]);
  const emptyText = payload ? mapEmptyText(visiblePlaces, filter) : '暂无地点数据';
  const unlocatedCount = visiblePlaces.filter(place => !hasMapPoint(place)).length;
  const anchorKey = route.current?.key ?? spotKey;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef(route.previewKey);
  previewRef.current = route.previewKey;
  const onSelectRef = useRef(onSelectPlace);
  onSelectRef.current = onSelectPlace;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<MapInstance | null>(null);
  /** 最新地图载荷走 ref：只有几何 / 配色变化才重建地图实例，名称 / 类型变化直接复用。 */
  const payloadRef = useRef<MapPayload | null>(payload);
  payloadRef.current = payload;
  const geometryKey = useMemo(() => {
    if (!payload) return '';
    return JSON.stringify({
      places: payload.places
        .filter(hasMapPoint)
        .map((place) => [place.key, place.lat, place.lng]),
      segments: payload.segments
        .filter((segment) => hasMapPoint(segment.from) && hasMapPoint(segment.to))
        .map((segment) => [
          segment.id,
          segment.day_no,
          segment.mode,
          segment.from_key,
          segment.to_key,
          segment.from.lat,
          segment.from.lng,
          segment.to.lat,
          segment.to.lng,
        ]),
      colors: payload.mode_colors,
    });
  }, [payload]);
  /** 最新聚焦参数：建图完成时 effect 不会重跑，需要从这里取当前值。 */
  const focusRef = useRef<{
    focusKeys: string[];
    spotKey: string;
    activeSegmentId: string;
    payload: MapPayload | null;
  }>({ focusKeys, spotKey, activeSegmentId, payload });
  const activeIdRef = useRef(activeSegmentId);
  activeIdRef.current = activeSegmentId;
  const filterRef = useRef<MapFilter | undefined>(filter);
  filterRef.current = filter;
  const visibleKeysRef = useRef(visibleKeys);
  visibleKeysRef.current = visibleKeys;
  focusRef.current = { focusKeys, spotKey, activeSegmentId, payload };
  /** 用户主动关闭看板时置位：仅清除聚焦，不把镜头拉回全览。 */
  const closeIntentRef = useRef(false);
  const [detailsKey, setDetailsKey] = useState('');
  useEffect(() => { setDetailsKey(''); }, [spotKey]);
  const [anchor, setAnchor] = useState<MapAnchor | null>(null);
  const [rootSize, setRootSize] = useState({ width: 0, height: 0 });
  const [popupSize, setPopupSize] = useState({ width: 0, height: 0 });
  /** 建图完成/销毁后递增，驱动依赖实例的锚点计算重新执行。 */
  const [instanceNonce, setInstanceNonce] = useState(0);
  /** 在线地图实例是否已就绪（false 且未降级 = 正在加载）。 */
  const [online, setOnline] = useState(false);
  /** 初始就判明不可用在线底图时直接进入示意图，首帧不再先画一张空白地图画布。 */
  const initialDegraded = !enableMap || !isMapConfigured();
  /** 当前拾取会话（退出拾取模式 / 重挂地图时关闭并清理临时标记）。 */
  const pickSessionRef = useRef<MapPickSession | null>(null);
  /** 回调与拾取参数走 ref：effect 不因回调换身份重跑。 */
  // 回调与拾取参数走 ref：effect 不因回调换身份重跑。
  const pickRef = useRef({ picking, pickMarker, onPickPoint, onPickUnavailable, onSelectSegment });
  pickRef.current = { picking, pickMarker, onPickPoint, onPickUnavailable, onSelectSegment };

  const handleAnchorChange = useCallback((next: MapAnchor | null): void => {
    setAnchor((prev) => {
      if (prev === next) return prev;
      if (prev && next && prev.x === next.x && prev.y === next.y) return prev;
      return next;
    });
  }, []);

  /** 点落点 → 单点聚焦 + 看板（点击回调由宿主保存筛选状态）；拾取模式下点击地图只用于选点。 */
  const selectPlace = (key: string): void => {
    if (pickRef.current.picking) return;
    onSelectRef.current?.(key);
  };

  /** 点线段 → 回调宿主切换选中（拾取模式下不响应）。 */
  const selectSegment = (segmentId: string): void => {
    if (pickRef.current.picking) return;
    pickRef.current.onSelectSegment?.(segmentId);
  };

  /**
   * 聚焦优先级：单点看点 > 选中交通段的两端 > 日期/费用筛选。
   * 聚焦端点按段 id 从 payload 里取，同起终点的多段互不混淆。
   */
  const focusKeysForSegment = (
    segmentId: string,
    currentPayload: MapPayload | null,
  ): string[] => {
    if (!segmentId || !currentPayload) return [];
    const segment = currentPayload.segments.find((item) => item.id === segmentId);
    return segment ? [segment.from_key, segment.to_key] : [];
  };
  const focusTarget = (): string[] => {
    if (spotKey) return [spotKey];
    const segmentKeys = focusKeysForSegment(activeSegmentId, payload);
    if (segmentKeys.length > 0) return segmentKeys;
    return focusKeys;
  };
  const [degraded, setDegraded] = useState(initialDegraded);
  const [reason, setReason] = useState(initialDegraded ? '示意图' : '');
  /**
   * 重试计数器（**唯一**的重建图触发口）。
   *
   * 适配器本身支持失败后重试（`createMap` 返回 `null` 时会清掉加载缓存，
   * 下次调用重新加载 SDK），但渲染层过去没有入口能触发第二次调用。
   * 这里只负责**递增**，真正的建图依旧由下方 effect 统一负责
   * （这样 cleanup 的 `instance.destroy` 一定会先跑，不会造出两个实例）。
   */
  const [retryNonce, setRetryNonce] = useState(0);
  /** 本次重试的 `createMap` 是否还没 settle（settle 前按钮置灰、文案改口）。 */
  const [retrying, setRetrying] = useState(false);

  /** 初始化地图（落点几何 / 配色、`enableMap`、重试计数变化时重建；Tab 切换只改显隐）。 */
  useEffect(() => {
    const container = containerRef.current;
    const currentPayload = payloadRef.current;
    if (!container || !currentPayload) {
      setOnline(false);
      return undefined;
    }
    const adapter = getMapAdapter();
    if (!enableMap) {
      setOnline(false);
      setDegraded(true);
      setReason('示意图');
      setRetrying(false);
      return undefined;
    }
    // 统一口径：只看「当前适配器是否配置好」（不允许各处自己判断 key）。
    if (!isMapConfigured()) {
      setOnline(false);
      setDegraded(true);
      setReason('示意图');
      setRetrying(false);
      return undefined;
    }
    let cancelled = false;
    void adapter
      .createMap(container, currentPayload, selectPlace, selectSegment, route.enabled
        ? (key) => { if (!pickRef.current.picking) previewRef.current(key); }
        : undefined, () => ({ filter: filterRef.current ?? null, placeKeys: visibleKeysRef.current }))
      .then((instance) => {
        if (cancelled) {
          instance?.destroy();
          return;
        }
        if (!instance) {
          setOnline(false);
          setDegraded(true);
          setReason(`${mapFailureText(adapter.getLastError?.())}，显示示意图`);
          setRetrying(false);
          return;
        }
        instanceRef.current = instance;
        // 首次建图时把当前筛选/看点视野补上：focus effect 不依赖 ref 变化。
        instance.applyFilter?.(filterRef.current ?? null, visibleKeysRef.current);
        instance.setActiveSegment?.(activeIdRef.current || null);
        const current = focusRef.current;
        const activeKeys = focusKeysForSegment(current.activeSegmentId, current.payload);
        instance.focus(
          current.spotKey
            ? [current.spotKey]
            : activeKeys.length > 0
              ? activeKeys
              : current.focusKeys,
        );
        setOnline(true);
        setDegraded(false);
        setRetrying(false);
        setInstanceNonce((nonce) => nonce + 1);
      })
      .catch(() => {
        // 适配器内部一般自己兜住了；万一漏了也不能让页面白屏
        if (!cancelled) {
          setOnline(false);
          setDegraded(true);
          setReason(`${mapFailureText(adapter.getLastError?.())}，显示示意图`);
          setRetrying(false);
        }
      });
    return () => {
      // 重试 / 换载荷都会先走这里：已有实例一定在新建之前销毁。
      cancelled = true;
      instanceRef.current?.destroy();
      instanceRef.current = null;
      setOnline(false);
    };
  }, [geometryKey, enableMap, retryNonce]);

  /**
   * 坐标拾取模式：在线地图就绪且适配器支持 `setPickMode` 时进入拾取会话
   * （点击 / 轻点地图回传坐标并显示临时标记）；降级为示意图、仍在加载、
   * 适配器不支持或会话创建失败时，通知宿主回退到手工输入。
   */
  useEffect(() => {
    if (!picking) return undefined;
    const reportUnavailable = (): void => {
      pickRef.current.onPickUnavailable?.();
    };
    if (degraded || !payloadRef.current || !enableMap) {
      reportUnavailable();
      return undefined;
    }
    if (!online) return undefined; // 建图仍未完成（等待结果）
    const instance = instanceRef.current;
    if (!instance || typeof instance.setPickMode !== 'function') {
      reportUnavailable();
      return undefined;
    }
    const marker = pickRef.current.pickMarker;
    const session = instance.setPickMode({
      ...(marker ? { marker } : {}),
      onPick: (point) => pickRef.current.onPickPoint?.(point),
    });
    if (!session) {
      reportUnavailable();
      return undefined;
    }
    pickSessionRef.current = session;
    return () => {
      pickSessionRef.current = null;
      session.close();
    };
  }, [picking, degraded, online, instanceNonce, geometryKey, enableMap]);

  /** 同步拾取中的临时标记（与适配器点击落点同坐标时不重复创建）。 */
  const pickMarkerLat = pickMarker?.lat;
  const pickMarkerLng = pickMarker?.lng;
  useEffect(() => {
    if (!picking) return;
    pickSessionRef.current?.setMarker(
      pickMarkerLat !== undefined && pickMarkerLng !== undefined
        ? { lat: pickMarkerLat, lng: pickMarkerLng }
        : null,
    );
  }, [picking, pickMarkerLat, pickMarkerLng, online, instanceNonce]);

  /**
   * 重新加载在线地图。
   *
   * 【为什么只递增 nonce 而不直接 `createMap`】建图的生命周期（含 cleanup 的
   * `destroy`）统归上面的 effect；在 onClick 里直接调会绕过 cleanup，
   * React 严格模式的双次挂载很容易留下两个地图实例。
   */
  const retryMap = (): void => {
    setRetrying(true);
    // 先回到「非降级」把建图容器显出来：把隐藏（零尺寸）容器交给 SDK 建图，
    // 真底图会按 0 尺寸渲染，之后不会再自己 resize。容器可见后再让 effect 建图。
    setDegraded(false);
    setRetryNonce((nonce) => nonce + 1);
  };

  /** 断网导致降级后，宿主网络恢复时自动重建一次在线地图。 */
  useEffect(() => {
    const unsubscribe = getHostPort().subscribeOnline?.(() => {
      if (!enableMap || !isMapConfigured() || online || retrying) return;
      setDegraded(false);
      setRetrying(true);
      setRetryNonce((nonce) => nonce + 1);
    });
    return () => {
      unsubscribe?.();
    };
  }, [enableMap, online, retrying]);

  /**
   * 是否给「重新加载地图」按钮：只有**已配置凭证但建不出来**才给。
   * 没配 key / 宿主关掉在线地图时重试多少次都不可能成功，显示按钮只会误导。
   */
  const canRetry = enableMap && isMapConfigured();

  /** 筛选必须先于取景：新焦点可能是刚恢复的落点。 */
  useEffect(() => {
    instanceRef.current?.applyFilter?.(filter ?? null, visibleKeys);
  }, [filter, visibleKeys, degraded]);

  /**
   * 聚焦请求（空数组 = 回到全程视野；单点看点优先于筛选）。
   * 用户点关闭按钮清掉看点时保留当前视野；筛选/日期变化仍会重新聚焦。
   */
  useEffect(() => {
    focusRef.current = { focusKeys, spotKey, activeSegmentId, payload };
    if (closeIntentRef.current) {
      closeIntentRef.current = false;
      if (!spotKey) return;
    }
    instanceRef.current?.focus(focusTarget());
  }, [focusKeys, spotKey, activeSegmentId, geometryKey, filter, route.reset]);

  /** 选中段同步到在线地图（保留方式色，加粗/光晕/淡化其余线段）。 */
  useEffect(() => {
    instanceRef.current?.setActiveSegment?.(activeSegmentId || null, route.adjacent);
  }, [activeSegmentId, degraded, instanceNonce, geometryKey, route.adjacent]);

  /** 记录地图容器尺寸，供看板贴边与翻转判断。 */
  useEffect(() => {
    const root = route.enabled ? stageRef.current : rootRef.current;
    if (!root) return undefined;
    const update = (): void => {
      const width = root.clientWidth || root.getBoundingClientRect().width;
      const height = root.clientHeight || root.getBoundingClientRect().height;
      setRootSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    update();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update);
      observer.observe(root);
    }
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [geometryKey, degraded, route.enabled]);

  /** 在线地图：读取标记的投影坐标，并跟随拖动/缩放更新。 */
  useEffect(() => {
    if (!anchorKey) {
      setAnchor(null);
      return undefined;
    }
    if (degraded) return undefined;
    const instance = instanceRef.current;
    if (!instance?.getAnchor) {
      setAnchor(null);
      return undefined;
    }
    const update = (): void => {
      handleAnchorChange(instance.getAnchor?.(anchorKey) ?? null);
    };
    update();
    const stopWatch = instance.watchView?.(update);
    window.addEventListener('resize', update);
    return () => {
      stopWatch?.();
      window.removeEventListener('resize', update);
    };
  }, [degraded, anchorKey, instanceNonce, geometryKey, filter, visibleKeys, handleAnchorChange]);

  /** 信息卡渲染后测量实际尺寸，用于首次摆放即贴边不溢出。 */
  useLayoutEffect(() => {
    const card = popupRef.current;
    if (!card) {
      setPopupSize((prev) => (prev.width === 0 && prev.height === 0 ? prev : { width: 0, height: 0 }));
      return;
    }
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    setPopupSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  });

  const handleClosePopup = (): void => {
    if (route.pinned) {
      setDetailsKey('');
      return;
    }
    closeIntentRef.current = true;
    setAnchor(null);
    onClearSpot?.();
  };

  const popupPosition =
    spotKey && anchor && rootSize.width > 0 && rootSize.height > 0
      ? positionMapPopup(anchor, rootSize, popupSize)
      : null;

  /** 看板链接只允许 http/https：即便上游传入非法 scheme，这里也不生成可点击链接。 */
  const safeLinkHref = placeCard?.link ? sanitizeHttpUrl(placeCard.link.href) : undefined;

  /** 地图点击看板：文案由共享渲染器 buildPlaceCard 产出，这里只摆纯文本节点。 */
  const infoCard = spotKey && placeCard?.title ? (
    <div
      key={spotKey}
      ref={popupRef}
      className={`ta-map-popup${popupPosition ? '' : ' ta-map-popup--docked'}`}
      data-testid="map-info-card"
      data-placement={popupPosition?.placement}
      role="dialog"
      aria-label={`${placeCard.title} 看板`}
      style={
        popupPosition
          ? ({
              left: popupPosition.left,
              top: popupPosition.top,
              '--ta-popup-arrow': `${popupPosition.arrowX}px`,
            } as CSSProperties)
          : undefined
      }
    >
      <div className="ta-map-popup__head">
        <b>{placeCard.title}</b>
        {placeCard.typeLabel ? (
          <span className="ta-map-popup__type" data-place-type>
            {placeCard.typeLabel}
          </span>
        ) : null}
        {onClearSpot ? (
          <button type="button" onClick={handleClosePopup} aria-label="关闭看板">
            ✕
          </button>
        ) : null}
      </div>
      {placeCard.badges.length > 0 ? (
        <div className="ta-map-popup__badges" data-testid="map-info-badges">
          {placeCard.badges.map((badge) => (
            <span className="ta-map-popup__badge" data-badge={badge.key} key={badge.key}>
              <b>{badge.label}</b>
              <span>{badge.value}</span>
            </span>
          ))}
        </div>
      ) : null}
      {PLACE_CARD_GROUPS.map((group) => {
        const rows = placeCard.fields.filter((field) => field.group === group.key);
        if (rows.length === 0) return null;
        return (
          <section className="ta-map-popup__group" data-field-group={group.key} key={group.key}>
            <div className="ta-map-popup__group-title">{group.title}</div>
            <dl className="ta-map-popup__fields">
              {rows.map((field) => (
                <div className="ta-map-popup__field" data-field={field.key} key={field.key}>
                  <dt>{field.label}</dt>
                  <dd>{field.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        );
      })}
      {placeCard.link && safeLinkHref ? (
        <div className="ta-map-popup__row">
          <a href={safeLinkHref} target="_blank" rel="noreferrer">
            {placeCard.link.label}
          </a>
        </div>
      ) : null}
    </div>
  ) : null;

  if (!payload) {
    return (
      <div className="ta-map-fallback" data-testid="map-fallback">
        <div className="ta-map-fallback__head">暂无地点数据</div>
      </div>
    );
  }

  /** 「重新加载地图」按钮（降级条内，小号；沿用降级条既有 class，不引新设计变量）。 */
  const retryButton = canRetry ? (
    <button
      type="button"
      className="ta-map-degraded__switch"
      data-testid="map-retry"
      onClick={retryMap}
      disabled={retrying}
      style={retrying ? { cursor: 'progress', opacity: 0.7 } : undefined}
    >
      {retrying ? '重新加载中…' : '重新加载地图'}
    </button>
  ) : null;

  const stage = (
    <>
      {/*
        【建图容器**始终挂载**，降级时仅隐藏】重试要能复用同一个 DOM 节点：
        若容器随降级分支一起卸载，重试成功后的实例会落在已被移除的节点上（底图空白）。
      */}
      <div
        ref={containerRef}
        className="ta-map-canvas"
        data-testid={degraded ? undefined : 'map-canvas'}
        aria-hidden={degraded ? true : undefined}
        style={{
          display: degraded ? 'none' : 'block',
          position: 'relative',
          zIndex: 1,
          width: '100%',
          height: '100%',
          minHeight: route.enabled ? 0 : 240,
          background: online ? 'var(--surface-2)' : 'transparent',
        }}
      />
      {!degraded && (!online || Boolean(emptyText && !picking)) ? (
        // 在线地图初始化期间只显示中性加载占位，不再先铺示意图瓦片再闪切成在线地图。
        <div className="ta-map-pending-viz" aria-hidden={emptyText && !picking ? undefined : true}
          style={emptyText && !picking ? { zIndex: 2, pointerEvents: 'auto' } : undefined}>
          {emptyText && !picking ? (
            <div className="ta-map-fallback" data-testid="map-fallback" data-empty="true" role="status">
              <div className="ta-map-fallback__head">{emptyText}</div>
              {onClearFilter ? <button type="button" className="ta-map-degraded__switch" onClick={onClearFilter}>清除筛选</button> : null}
            </div>
          ) : <div className="ta-map-loading" data-testid="map-loading">正在加载地图…</div>}
        </div>
      ) : null}
      {online && !degraded && !emptyText && unlocatedCount > 0 && !picking ? (
        <div className="ta-map-degraded__bar" style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 2 }}>
          <span className="ta-map-degraded__reason">另有 {unlocatedCount} 个地点暂无坐标</span>
        </div>
      ) : null}
      {/* 重试期间：降级条浮在底图上方（`#map` 是 position:relative），只换按钮文案与可点状态 */}
      {retrying && !degraded ? (
        <div
          className="ta-map-degraded__bar"
          style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 7 }}
        >
          <span className="ta-map-degraded__reason">正在重新加载在线地图…</span>
          {retryButton}
        </div>
      ) : null}
      {route.enabled && anchor && !degraded && route.current ? (
        <span aria-hidden="true" className="ta-route-map__marker" style={{ left: anchor.x, top: anchor.y }} />
      ) : null}
      {!route.pinned || detailsKey === spotKey ? infoCard : null}
      {degraded ? (
        <div className="ta-map-degraded">
          {reason !== '示意图' || retryButton ? (
            <div className="ta-map-degraded__bar">
              <span className="ta-map-degraded__reason">{reason}</span>
              {retryButton}
            </div>
          ) : null}
          <SketchMap
            payload={payload}
            itinerary={route.enabled}
            highlightedKey={route.current?.key}
            adjacentIds={route.adjacent}
            reset={route.reset}
            onPreviewPlace={route.enabled ? route.previewKey : undefined}
            focusKeys={focusKeys}
            empty={empty}
            onClearFilter={onClearFilter}
            activeSegmentId={activeSegmentId}
            {...(filter ? { filter } : {})}
            {...(spotKey ? { spotKey } : {})}
            {...(onClearSpot ? { onClearSpot } : {})}
            onSelectPlace={selectPlace}
            onSelectSegment={selectSegment}
            onAnchorChange={handleAnchorChange}
          />
        </div>
      ) : null}
    </>
  );
  return (
    <div
      className={picking ? 'ta-mapview ta-mapview--picking' : route.enabled ? 'ta-mapview ta-route-map' : 'ta-mapview'}
      data-picking={picking ? 'true' : undefined}
      ref={rootRef}
    >
      <div
        className={route.enabled ? 'ta-route-map__stage' : undefined}
        style={route.enabled ? undefined : { display: 'contents' }}
        ref={stageRef}
      >
        {stage}
      </div>
      {route.controls(infoCard && route.pinned && placeCard && (
        placeCard.badges.length || placeCard.fields.length || safeLinkHref
      ) ? (
        <button type="button" className="ta-route-stops__details" aria-expanded={detailsKey === spotKey}
          onClick={() => setDetailsKey(detailsKey === spotKey ? '' : spotKey)}>地点详情</button>
      ) : null)}
    </div>
  );
}

export default MapView;
