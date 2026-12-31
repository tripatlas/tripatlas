/**
 * 地图适配器（**供应商可替换**）。
 * ---------------------------------------------------------------
 * 【事实：在线底图都要凭证，没有真正「免 key」的嵌入】
 * - 高德 JS API 2.0：**必须**带 key，无 key 直接鉴权失败（白屏 / 报错）；
 * - 腾讯 GL `gljs?v=1.exp`：能拉到瓦片，但没有凭证时会**盖一层
 * 「当前产品鉴权失败」水印**。参考模板里之所以看着正常，是因为它跑在
 * **带地图代理的预览环境**里（页面顶部注入了 `window._TMapSecurityConfig.serviceHost`），
 * 不是真的免 key。
 *
 * 因此本文件的策略是：
 * 1. 宿主注入高德凭证 → 高德（正式、可绑域名配额）；
 * 2. 宿主注入腾讯凭证（或运行时存在 `_TMapSecurityConfig` 代理）→ 腾讯 GL；
 * 3. 共享 UI 不读取宿主环境变量；宿主通过 `setMapCredentialProvider` 注入凭证。
 * 运行期若因测试 / 异常未拿到凭证，`createMap` 返回 `null`，页面仍用
 * **自带示意图**（纯 SVG、零外部请求、无第三方水印、离线可用）。**不报错、不阻断浏览**。
 *
 * 【供应商不写死】任何实现 `MapAdapter` 的对象都能通过 `registerMapAdapter` 顶替。
 * 【配色】线段颜色取自渲染器给出的 `payload.mode_colors`，**不在此处硬编码**。
 */

import { hasMapPoint, segmentMatchesFilter as sharedSegmentMatchesFilter } from '@tripatlas/core/renderer';
import type { MapDataFilter, MapPayload } from '@tripatlas/core/renderer';
import { BASE_TOKENS } from '@tripatlas/core/styles';

/**
 * 地图 SDK 加载超时（毫秒，**唯一口径**）。
 *
 * 【规格 §7】地图脚本 **5 秒**未就绪即按 MAP-3 降级为示意图。
 * 超时一律按失败处理 —— 宁可先给自带示意图，也不让地图面板空着转圈（白屏风险）。
 */
export const MAP_SDK_TIMEOUT_MS = 5000;

/** 渲染器筛选条件（地图只消费它，不自己存状态）。 */
export interface MapFilter extends MapDataFilter {
  category?: string;
}

interface MapVisibility {
  filter: MapFilter | null;
  placeKeys?: readonly string[];
}

/** 地点标记相对地图容器左上角的像素坐标。 */
export interface MapAnchor {
  x: number;
  y: number;
}

/** 经纬度点（GCJ-02，与服务端 / 行程坐标一致）。 */
export interface LngLatPoint {
  lat: number;
  lng: number;
}

/** 地图拾取模式选项：在已有地图上点击 / 轻点拾取坐标，并显示临时标记。 */
export interface MapPickOptions {
  /** 初始临时标记位置（null / 缺省不显示）。 */
  marker?: LngLatPoint | null;
  /** 用户点击 / 轻点地图拾取到坐标（GCJ-02）时回调；适配器同时更新临时标记。 */
  onPick: (point: LngLatPoint) => void;
}

/** 地图拾取会话：一个拾取模式实例对应一次点选，关闭时摘掉监听与临时标记。 */
export interface MapPickSession {
  /** 更新 / 清除临时标记（相同坐标不重复创建）。 */
  setMarker: (point: LngLatPoint | null) => void;
  /** 退出拾取模式并清理临时标记。 */
  close: () => void;
}

/** 地图实例。 */
export interface MapInstance {
  /** 聚焦若干地点（沿用参考模板的 `fitZoom` 语义：两端必须都在视野内）。 */
  focus: (keys: string[]) => void;
  /**
   * 按筛选收敛路段与落点；placeKeys 包含当日地点与命中路段端点（空数组 = 不显示落点）。
   * 老适配器没有实现时，MapView 退化为只挪镜头，不会崩。
   */
  applyFilter?: (filter: MapFilter | null, placeKeys?: readonly string[]) => void;
  /** 取某地点当前在容器内的投影位置，用于把信息卡锚定在标记旁。 */
  getAnchor?: (key: string) => MapAnchor | null;
  /** 订阅地图视野变化（拖动/缩放），返回取消订阅函数。 */
  watchView?: (listener: () => void) => () => void;
  /**
   * 进入地图拾取模式（点击 / 轻点地图回传坐标并显示临时标记）。
   * 未实现该能力的适配器返回 `null`，宿主回退到手工输入坐标。
   */
  setPickMode?: (options: MapPickOptions) => MapPickSession | null;
  /**
   * 高亮交通段（`null` 取消）。选中段保持交通方式颜色，加粗并置于顶层，
   * 其余线段淡化；不实现时只保留普通样式。
   */
  setActiveSegment?: (segmentId: string | null, adjacentIds?: readonly string[]) => void;
  /** 销毁实例。 */
  destroy: () => void;
}

/** 地图适配器接口。 */
export interface MapAdapter {
  /** 适配器 id。 */
  readonly id: string;
  /** 展示名。 */
  readonly displayName: string;
  /** 是否已配置（没有 key 就直接降级，不发任何网络请求）。 */
  isConfigured: () => boolean;
  /**
   * 创建地图实例。
   *
   * @param container 容器元素
   * @param payload 渲染器输出的地图序列化数据
   * @param onSelectPlace 点击落点时回调（宿主据此弹出看板）
   * @param onSelectSegment 点击线段时回调段 id；点击地图空白时传空串，取消地点或线路选择。
   * @returns 地图实例；任何失败都返回 `null`（宿主随即渲染示意图，不返回空白）
   */
  createMap: (
    container: HTMLElement,
    payload: MapPayload,
    onSelectPlace?: (key: string) => void,
    onSelectSegment?: (segmentId: string) => void,
    onPreviewPlace?: (key: string) => void,
    initialVisibility?: () => MapVisibility,
  ) => Promise<MapInstance | null>;
  /** 最近一次建图失败的诊断码/信息（如 network_timeout、INVALID_USER_DOMAIN），供降级条区分原因与重试。 */
  getLastError?: () => string | null;
}

/** 从高德 / 腾讯事件坐标对象中读出 GCJ-02 经纬度。 */
function readPickedLngLat(value: unknown): LngLatPoint | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as {
    getLng?: () => number;
    getLat?: () => number;
    lng?: unknown;
    lat?: unknown;
    longitude?: unknown;
    latitude?: unknown;
  };
  const lng = typeof raw.getLng === 'function' ? raw.getLng() : (raw.lng ?? raw.longitude);
  const lat = typeof raw.getLat === 'function' ? raw.getLat() : (raw.lat ?? raw.latitude);
  if (typeof lng !== 'number' || typeof lat !== 'number') return null;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

/**
 * 筛选是否保留某一段。
 *
 * 实现只有一份：`@tripatlas/core/renderer` 的 `segmentMatchesFilter`
 * （渲染器运行时地图用的也是它）。这里转出同名导出，保证「渲染器里保留下来的段」
 * 与「App 里保留下来的段」不可能不一致。
 */
export function segmentMatchesFilter(
  segment: MapPayload['segments'][number],
  filter: MapFilter | null,
): boolean {
  return sharedSegmentMatchesFilter(segment, filter);
}

function filteredMarkerKeys(payload: MapPayload, filter: MapFilter | null, keys?: readonly string[]): Set<string> | null {
  if (keys !== undefined) return new Set(keys);
  if (!filter?.day_no && !filter?.mode && !Array.isArray(filter?.days)) return null;
  return new Set(payload.segments.filter(segment => segmentMatchesFilter(segment, filter))
    .flatMap(segment => [segment.from_key, segment.to_key]));
}

function visibleSegment(segment: MapPayload['segments'][number], filter: MapFilter | null, keys: Set<string> | null): boolean {
  return segmentMatchesFilter(segment, filter) && (!keys || (keys.has(segment.from_key) && keys.has(segment.to_key)));
}

/** 把 SDK 的像素返回值（对象或 getter 形式）归一成 `{x, y}`。 */
function readAnchorPoint(value: unknown): MapAnchor | null {
  if (!value || typeof value !== 'object') return null;
  const point = value as {
    x?: unknown;
    y?: unknown;
    getX?: () => number;
    getY?: () => number;
  };
  const x = typeof point.getX === 'function' ? point.getX() : point.x;
  const y = typeof point.getY === 'function' ? point.getY() : point.y;
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** 把十六进制颜色按比例混向另一个颜色（用于淡化非选中线段）。 */
function mixHexColor(from: string, to: string, ratio: number): string {
  const parse = (value: string): [number, number, number] | null => {
    const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
    if (!match) return null;
    const hex = match[1] ?? '';
    const valueInt = parseInt(hex, 16);
    if (!Number.isFinite(valueInt)) return null;
    return [(valueInt >> 16) & 255, (valueInt >> 8) & 255, valueInt & 255];
  };
  const a = parse(from);
  const b = parse(to);
  if (!a || !b) return from;
  const channel = (index: number): string =>
    Math.round((a[index] ?? 0) + ((b[index] ?? 0) - (a[index] ?? 0)) * ratio)
      .toString(16)
      .padStart(2, '0');
  return `#${channel(0)}${channel(1)}${channel(2)}`;
}

/** 线段中点的方位角（正北为 0，顺时针）与经纬度。 */
function segmentArrowGeometry(segment: MapPayload['segments'][number]): {
  lng: number;
  lat: number;
  angle: number;
} | null {
  const from = segment.from;
  const to = segment.to;
  if (
    from.lat === undefined ||
    from.lng === undefined ||
    to.lat === undefined ||
    to.lng === undefined
  ) {
    return null;
  }
  const lat = (from.lat + to.lat) / 2;
  const lng = (from.lng + to.lng) / 2;
  const dx = (to.lng - from.lng) * Math.cos((lat * Math.PI) / 180);
  const dy = to.lat - from.lat;
  if (dx === 0 && dy === 0) return null;
  return { lng, lat, angle: (Math.atan2(dx, dy) * 180) / Math.PI };
}

/** 方向箭头（从 from 指向 to），颜色沿用该段交通方式。 */
function arrowMarkerHtml(
  angle: number,
  color: string,
  active: boolean,
  dimmed = false,
): string {
  const size = active ? 22 : 16;
  const opacity = active ? 1 : dimmed ? 0.25 : 0.8;
  return (
    `<div style="width:${size}px;height:${size}px;transform:rotate(${angle.toFixed(1)}deg);opacity:${opacity};` +
    'display:flex;align-items:center;justify-content:center;pointer-events:auto;cursor:pointer">' +
    `<svg width="${size}" height="${size}" viewBox="0 0 20 20" aria-hidden="true">` +
    `<path d="M10 1.5 L18 18 L10 14 L2 18 Z" fill="${color}" stroke="${BASE_TOKENS['--card']}" stroke-width="1.5" stroke-linejoin="round"/>` +
    '</svg></div>'
  );
}

/** 高德 JS API 2.0 的最小类型声明（只用到本项目需要的部分）。 */
interface AMapLike {
  Map: new (
    container: HTMLElement,
    options: Record<string, unknown>,
  ) => AMapMapInstance;
  Marker: new (options: Record<string, unknown>) => AMapOverlay;
  Polyline: new (options: Record<string, unknown>) => AMapOverlay;
  LngLat: new (lng: number, lat: number) => unknown;
}

interface AMapOverlay {
  setMap?: (map: unknown) => void;
  setOptions?: (options: Record<string, unknown>) => void;
  setContent?: (content: string) => void;
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  off?: (event: string, handler: (...args: unknown[]) => void) => void;
}

interface AMapMapInstance {
  add: (overlay: unknown) => void;
  remove?: (overlay: unknown) => void;
  setFitView: (
    overlays?: unknown[],
    immediately?: boolean,
    avoid?: number[],
    maxZoom?: number,
  ) => void;
  getZoom: () => number;
  setZoom: (zoom: number) => void;
  setCenter?: (center: unknown) => void;
  on?: (event: string, handler: (event: unknown) => void) => void;
  off?: (event: string, handler: (event: unknown) => void) => void;
  lngLatToContainer?: (lngLat: unknown) => unknown;
  destroy: () => void;
}

/** 宿主注入的地图凭证（共享 UI 不读取宿主环境变量）。 */
export interface MapCredentials {
  amapKey?: string;
  tencentKey?: string;
  amapSecurityCode?: string;
}

/** 地图凭证提供者；默认返回空凭证（自动降级为示意图）。 */
let mapCredentialsProvider: () => MapCredentials = () => ({});

/**
 * 注入地图凭证读取函数（由 Web / 移动宿主在启动时注入）。
 *
 * @param provider 每次调用时返回当前凭证（便于宿主响应环境变化）
 */
export function setMapCredentialProvider(provider: () => MapCredentials): void {
  mapCredentialsProvider = provider;
}

/** 高德 JS API 加载状态。 */
let amapPromise: Promise<AMapLike | null> | null = null;

/**
 * 读取高德 key（由宿主通过 `setMapCredentialProvider` 注入）。
 *
 * @returns key（空串 = 没有在线底图，走自带示意图）
 */
export function getAmapKey(): string {
  return mapCredentialsProvider().amapKey?.trim() ?? '';
}

/**
 * 读取高德**安全密钥**（jscode）。
 *
 * @returns jscode（空串 = 没配，按「明文方式」不设置）
 */
export function getAmapSecurityCode(): string {
  return mapCredentialsProvider().amapSecurityCode?.trim() ?? '';
}

/**
 * 读取腾讯地图 key。
 *
 * @returns key（空串 = 未配置腾讯直连凭证）
 */
export function getTencentKey(): string {
  return mapCredentialsProvider().tencentKey?.trim() ?? '';
}

/** 是否存在运行时注入的腾讯代理配置（预览环境 / 自建 serviceHost）。 */
function hasTmapSecurityConfig(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { _TMapSecurityConfig?: unknown })._TMapSecurityConfig)
  );
}

/**
 * 在**脚本加载之前**写入安全配置。
 *
 * 顺序是硬要求：`window._AMapSecurityConfig` 必须在 JS API 脚本执行前就位，
 * 之后再设无效（官方文档明确写了这条）。
 */
function applyAmapSecurityConfig(): void {
  const code = getAmapSecurityCode();
  if (!code || typeof window === 'undefined') return;
  const holder = window as unknown as { _AMapSecurityConfig?: Record<string, unknown> };
  holder._AMapSecurityConfig = { ...(holder._AMapSecurityConfig ?? {}), securityJsCode: code };
}

/**
 * 动态加载高德 JS API 2.0。
 *
 * @returns SDK 对象；加载失败返回 `null`（调用方降级）。
 */
let amapLastError: string | null = null;

function loadAmap(): Promise<AMapLike | null> {
  if (amapPromise) return amapPromise;
  const key = getAmapKey();
  if (!key) {
    amapLastError = 'missing_key';
    amapPromise = Promise.resolve(null);
    return amapPromise;
  }
  amapLastError = null;
  const promise = new Promise<AMapLike | null>((resolve) => {
    if (typeof window === 'undefined') {
      resolve(null);
      return;
    }
    // 必须在注入脚本之前
    applyAmapSecurityConfig();
    const existing = (window as unknown as { AMap?: AMapLike }).AMap;
    if (existing) {
      resolve(existing);
      return;
    }
    // 【超时兜底】与腾讯分支同一套 `settled` + `done` 语义：脚本挂起（网络黑洞 /
    // CSP 拦了但不报错）时 Promise 必须能 settle，否则 `createMap` 永不返回、页面空白。
    let settled = false;
    const done = (value: AMapLike | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      amapLastError = 'network_timeout';
      done(null);
    }, MAP_SDK_TIMEOUT_MS);
    const script = document.createElement('script');
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(key)}`;
    script.async = true;
    script.onload = () => {
      clearTimeout(timer);
      const sdk = (window as unknown as { AMap?: AMapLike }).AMap ?? null;
      if (!sdk) amapLastError = 'sdk_unavailable';
      done(sdk);
    };
    script.onerror = () => {
      clearTimeout(timer);
      amapLastError = 'network_error';
      done(null);
    };
    document.head.appendChild(script);
  });
  amapPromise = promise;
  // 【失败可重试】解析结果为 `null` 时清掉模块级缓存，让下一次 `createMap`
  // 重新加载 SDK（用户点「重试加载地图」才有意义）。**只重置失败态**，
  // 成功态继续缓存 —— 不重复拉取已就绪的 SDK。
  void promise.then((sdk) => {
    if (sdk === null && amapPromise === promise) amapPromise = null;
  });
  return promise;
}

/**
 * 高德自动取景的最大缩放级别。
 *
 * `setFitView` 对单个落点默认会把镜头放大到 17.5 级；在桌面大画布上，
 * 高德在 17 级以上的连续缩放动画每帧重绘开销过高（帧率约掉到 25fps）。
 * 限制到 16 级既保留街区级视野，又让整段缩放动画保持满帧。
 */
const AMAP_FIT_MAX_ZOOM = 16;

/** SDK 可能把同一次点击分别派给覆盖物和底图，先后顺序不固定。等当前事件派发结束再判断空白。 */
function bindMapClicks(map: Pick<AMapMapInstance, 'on' | 'off'>, select?: (id: string) => void) {
  let overlay = false;
  let picking = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const schedule = (hit: boolean) => {
    if (!select || picking) return;
    overlay ||= hit;
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (!overlay && !picking) select('');
      overlay = false;
    }, 0);
  };
  const background = () => schedule(false);
  if (select) map.on?.('click', background);
  return {
    overlay: () => schedule(true),
    picking: (active: boolean) => {
      clearTimeout(pending);
      overlay = false;
      picking = active;
    },
    destroy: () => {
      clearTimeout(pending);
      if (select) map.off?.('click', background);
    },
  };
}

/** 高德适配器。 */
export const amapAdapter: MapAdapter = {
  id: 'amap',
  displayName: '高德地图',
  isConfigured: () => getAmapKey().length > 0,
  getLastError: () => amapLastError,
  createMap: async (
    container: HTMLElement,
    payload: MapPayload,
    onSelectPlace?: (key: string) => void,
    onSelectSegment?: (segmentId: string) => void,
    onPreviewPlace?: (key: string) => void,
    initialVisibility?: () => MapVisibility,
  ): Promise<MapInstance | null> => {
    const sdk = await loadAmap();
    if (!sdk) return null;
    try {
      // 同腾讯适配器：独占内层节点，避免严格模式双跑时两个实例抢同一个容器
      const host = document.createElement('div');
      host.style.width = '100%';
      host.style.height = '100%';
      container.appendChild(host);
      const map = new sdk.Map(host, {
        zoom: 9,
        viewMode: '2D',
        mapStyle: 'amap://styles/normal',
      });
      const clicks = bindMapClicks(map, onSelectSegment);
      /**
       * 落点用小圆点而不是默认的大头针。
       *
       * 一趟行程 30+ 个地点，默认大头针在同一座城市里会糊成一片，
       * 还盖住底图上的地名。圆点 + 白描边既有位置感又不挡信息。
       */
      const markerByKey = new Map<string, AMapOverlay>();
      const initial = initialVisibility?.();
      let visibleMarkerKeys = filteredMarkerKeys(payload, initial?.filter ?? null, initial?.placeKeys);
      const placeByKey = new Map(
        payload.places.map((place) => [place.key, place] as const),
      );
      for (const place of payload.places) {
        if (!hasMapPoint(place)) continue;
        const marker = new sdk.Marker({
          position: new sdk.LngLat(place.lng, place.lat),
          title: place.name,
          anchor: 'center',
          content:
            '<div style="width:10px;height:10px;border-radius:50%;background:var(--accent);' +
            'border:2px solid var(--card);box-shadow:0 1px 3px color-mix(in srgb, var(--ink) 35%, transparent)"></div>',
        });
        // 点击落点 → 宿主弹看板（参考设计的 InfoWindow）。
        marker.on?.('click', () => {
          clicks.overlay();
          onSelectPlace?.(place.key);
        });
        if (onPreviewPlace) {
          marker.on?.('mouseover', () => onPreviewPlace(place.key));
          marker.on?.('mouseout', () => onPreviewPlace(''));
        }
        if (!visibleMarkerKeys || visibleMarkerKeys.has(place.key)) map.add(marker);
        markerByKey.set(place.key, marker);
      }
      const segmentOverlays: Array<{
        segment: MapPayload['segments'][number];
        overlay: AMapOverlay;
        halo: AMapOverlay;
        arrow: AMapOverlay | null;
        visible: boolean;
      }> = [];
      for (const segment of payload.segments) {
        if (!hasMapPoint(segment.from) || !hasMapPoint(segment.to)) continue;
        const path = [
          new sdk.LngLat(segment.from.lng, segment.from.lat),
          new sdk.LngLat(segment.to.lng, segment.to.lat),
        ];
        const color = payload.mode_colors[segment.mode] ?? BASE_TOKENS['--sub'];
        const polyline = new sdk.Polyline({
          path,
          strokeColor: color,
          strokeWeight: 4,
          strokeOpacity: 0.85,
          zIndex: 50,
        });
        // 光晕只在校中时挂到地图上：垫在选中线下方，保持方式色但让白底/深底都显眼。
        const halo = new sdk.Polyline({
          path,
          strokeColor: BASE_TOKENS['--card'],
          strokeWeight: 12,
          strokeOpacity: 0.95,
          zIndex: 51,
        });
        const arrowGeometry = segmentArrowGeometry(segment);
        const visible = visibleSegment(segment, initial?.filter ?? null, visibleMarkerKeys);
        let arrow: AMapOverlay | null = null;
        if (arrowGeometry) {
          arrow = new sdk.Marker({
            position: new sdk.LngLat(arrowGeometry.lng, arrowGeometry.lat),
            anchor: 'center',
            zIndex: 53,
            content: arrowMarkerHtml(arrowGeometry.angle, color, false),
          });
          arrow.on?.('click', () => {
            clicks.overlay();
            onSelectSegment?.(segment.id);
          });
          if (visible) map.add(arrow);
        }
        polyline.on?.('click', () => {
          clicks.overlay();
          onSelectSegment?.(segment.id);
        });
        if (visible) map.add(polyline);
        segmentOverlays.push({ segment, overlay: polyline, halo, arrow, visible });
      }
      let highlighted = new Set<string>();
      const applyActiveSegment = (): void => {
        const activeVisible = segmentOverlays.some((item) => highlighted.has(item.segment.id) && item.visible);
        for (const item of segmentOverlays) {
          const active = item.visible && highlighted.has(item.segment.id);
          const dimmed = activeVisible && !active;
          item.overlay.setOptions?.({
            strokeWeight: active ? 7 : 4,
            strokeOpacity: active ? 1 : dimmed ? 0.2 : 0.85,
            zIndex: active ? 52 : 50,
          });
          item.halo.setMap?.(active ? map : null);
          const arrowGeometry = segmentArrowGeometry(item.segment);
          if (item.arrow && arrowGeometry) {
            const color = payload.mode_colors[item.segment.mode] ?? BASE_TOKENS['--sub'];
            item.arrow.setContent?.(arrowMarkerHtml(arrowGeometry.angle, color, active, dimmed));
          }
        }
      };
      /** 统一的自动取景：显式带上避让边距与最大缩放级别，避免单点放大到 17.5 级。 */
      const fitView = (targets: unknown[]): void => {
        map.setFitView(targets, false, [60, 60, 60, 60], AMAP_FIT_MAX_ZOOM);
      };
      const initialMarkers = [...markerByKey].filter(([key]) => !visibleMarkerKeys || visibleMarkerKeys.has(key));
      if (initialMarkers.length > 0) fitView(initialMarkers.map(([, marker]) => marker));

      /* 坐标拾取：点击地图回传 GCJ-02 坐标并落一个临时标记。 */
      const pickMarkerContent =
        '<div style="width:18px;height:18px;border-radius:50%;background:var(--accent);' +
        'border:3px solid var(--card);box-shadow:0 1px 5px color-mix(in srgb, var(--ink) 45%, transparent)"></div>';
      let pickMarker: AMapOverlay | null = null;
      let pickPoint: LngLatPoint | null = null;
      const setPickMarker = (point: LngLatPoint | null): void => {
        if (
          point &&
          pickPoint &&
          pickPoint.lat === point.lat &&
          pickPoint.lng === point.lng
        ) {
          return;
        }
        if (pickMarker) {
          pickMarker.setMap?.(null);
          pickMarker = null;
        }
        pickPoint = point;
        if (!point) return;
        pickMarker = new sdk.Marker({
          position: new sdk.LngLat(point.lng, point.lat),
          anchor: 'center',
          content: pickMarkerContent,
        });
        map.add(pickMarker);
      };

      return {
        setPickMode: (options: MapPickOptions): MapPickSession => {
          clicks.picking(true);
          let closed = false;
          const onClick = (event: unknown): void => {
            if (closed) return;
            const point = readPickedLngLat((event as { lnglat?: unknown } | null)?.lnglat);
            if (!point) return;
            setPickMarker(point);
            options.onPick(point);
          };
          map.on?.('click', onClick);
          if (options.marker) setPickMarker(options.marker);
          return {
            setMarker: (point: LngLatPoint | null): void => {
              if (!closed) setPickMarker(point);
            },
            close: (): void => {
              if (closed) return;
              closed = true;
              map.off?.('click', onClick);
              clicks.picking(false);
              setPickMarker(null);
            },
          };
        },
        setActiveSegment: (segmentId: string | null, adjacentIds?: readonly string[]): void => {
          highlighted = new Set(adjacentIds ?? (segmentId ? [segmentId] : []));
          applyActiveSegment();
        },
        applyFilter: (filter: MapFilter | null, placeKeys?: readonly string[]): void => {
          visibleMarkerKeys = filteredMarkerKeys(payload, filter, placeKeys);
          for (const [key, marker] of markerByKey) {
            marker.setMap?.(!visibleMarkerKeys || visibleMarkerKeys.has(key) ? map : null);
          }
          for (const item of segmentOverlays) {
            item.visible = visibleSegment(item.segment, filter, visibleMarkerKeys);
            if (!item.visible) highlighted.delete(item.segment.id);
            item.overlay.setMap?.(item.visible ? map : null);
            item.arrow?.setMap?.(item.visible ? map : null);
          }
          applyActiveSegment();
        },
        focus: (keys: string[]): void => {
          // 复用已有落点：每次「聚焦」都 new 一批 Marker 加进地图，
          // 会叠出多层重叠标记（既漏内存又看不清）。
          const targets = [...markerByKey].filter(([key]) => (!visibleMarkerKeys || visibleMarkerKeys.has(key)) &&
            (keys.length === 0 || keys.includes(key))).map(([, marker]) => marker);
          // 空结果保留视野，不把 SDK 的空目标解释成整张图。
          if (targets.length > 0) fitView(targets);
        },
        getAnchor: (key: string): MapAnchor | null => {
          const place = placeByKey.get(key);
          if (!place || !hasMapPoint(place) || (visibleMarkerKeys && !visibleMarkerKeys.has(key))) return null;
          if (typeof map.lngLatToContainer !== 'function') return null;
          return readAnchorPoint(map.lngLatToContainer(new sdk.LngLat(place.lng, place.lat)));
        },
        watchView: (listener: () => void): (() => void) => {
          const events = ['mapmove', 'zoomchange', 'resize'];
          if (typeof map.on !== 'function') return () => undefined;
          for (const event of events) map.on(event, listener);
          return () => {
            for (const event of events) map.off?.(event, listener);
          };
        },
        destroy: () => {
          try {
            clicks.destroy();
            map.destroy();
          } finally {
            host.remove();
          }
        },
      };
    } catch (cause) {
      // 初始化异常一律降级，不抛给页面；保留错误信息（如高德鉴权错误码）供降级条展示原因。
      const detail = cause instanceof Error ? cause.message : String(cause ?? '');
      amapLastError = detail || 'init_failed';
      return null;
    }
  },
};

/* ══════════════════════════════════════════════════════════════
 * 腾讯地图 GL（宿主注入凭证直连，或 `_TMapSecurityConfig` 代理）
 * ══════════════════════════════════════════════════════════════ */

/** 腾讯地图 GL 的最小类型声明（只用到本项目需要的部分）。 */
interface TMapLike {
  Map: new (container: HTMLElement | string, options: Record<string, unknown>) => TMapInstance;
  LatLng: new (lat: number, lng: number) => unknown;
  LatLngBounds: new (sw: unknown, ne: unknown) => unknown;
  MultiMarker: new (options: Record<string, unknown>) => {
    setGeometries: (items: unknown[]) => void;
    on?: (event: string, handler: (event: { geometry: { id: string } }) => void) => void;
  };
  MultiPolyline: new (options: Record<string, unknown>) => {
    setGeometries: (items: unknown[]) => void;
    on?: (event: string, handler: (event: { geometry?: { id?: string } }) => void) => void;
  };
  MarkerStyle: new (options: Record<string, unknown>) => unknown;
  PolylineStyle: new (options: Record<string, unknown>) => unknown;
}

interface TMapInstance {
  fitBounds: (bounds: unknown, options?: Record<string, unknown>) => void;
  projectToContainer?: (latLng: unknown) => unknown;
  setCenter?: (center: unknown) => void;
  setZoom?: (zoom: number) => void;
  on?: (event: string, handler: (event: unknown) => void) => void;
  off?: (event: string, handler: (event: unknown) => void) => void;
  destroy?: () => void;
}

/** 腾讯地图 GL 加载状态。 */
let tmapPromise: Promise<TMapLike | null> | null = null;

/** SDK 脚本地址（基础地址；直连时在加载处追加 `key` 参数）。 */
const TMAP_SRC = 'https://map.qq.com/api/gljs?v=1.exp';

/**
 * 动态加载腾讯地图 GL。
 *
 * @returns SDK 对象；加载失败 / 超时返回 `null`（调用方降级）
 */
function loadTMap(): Promise<TMapLike | null> {
  if (tmapPromise) return tmapPromise;
  const promise = new Promise<TMapLike | null>((resolve) => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      resolve(null);
      return;
    }
    const existing = (window as unknown as { TMap?: TMapLike }).TMap;
    if (existing) {
      resolve(existing);
      return;
    }
    let settled = false;
    const done = (value: TMapLike | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // 超时按失败处理 —— 宁可先给示意图，也不让面板空着转圈（规格 §7：5 秒）。
    const timer = setTimeout(() => done(null), MAP_SDK_TIMEOUT_MS);
    const script = document.createElement('script');
    // 代理模式（`_TMapSecurityConfig`）由 serviceHost 附加 key，脚本 URL 不带 key；
    // 直连模式才把构建期 key 放进 query。
    const key = getTencentKey();
    script.src = key && !hasTmapSecurityConfig() ? `${TMAP_SRC}&key=${encodeURIComponent(key)}` : TMAP_SRC;
    script.async = true;
    script.onload = () => {
      clearTimeout(timer);
      done((window as unknown as { TMap?: TMapLike }).TMap ?? null);
    };
    script.onerror = () => {
      clearTimeout(timer);
      done(null);
    };
    document.head.appendChild(script);
  });
  tmapPromise = promise;
  // 【失败可重试】同高德分支：解析结果为 `null` 时清掉缓存，下一次 createMap 重新加载；
  // 成功态继续缓存，不重复拉取已就绪的 SDK。
  void promise.then((sdk) => {
    if (sdk === null && tmapPromise === promise) tmapPromise = null;
  });
  return promise;
}

/**
 * 按当前视野取包围盒（没有可用坐标时返回 null）。
 *
 * @param payload 地图载荷
 * @param keys 显式限定地点；null = 全部，空数组没有取景目标
 * @param sdk SDK（用于构造 LatLng / LatLngBounds）
 */
function boundsOf(
  payload: MapPayload,
  keys: readonly string[] | null,
  sdk: TMapLike,
): unknown | null {
  const wanted = keys && new Set(keys);
  const located = payload.places.filter(hasMapPoint).filter(place => !wanted || wanted.has(place.key));
  if (located.length === 0) return null;
  const lats = located.map((place) => place.lat);
  const lngs = located.map((place) => place.lng);
  const sw = new sdk.LatLng(Math.min(...lats), Math.min(...lngs));
  const ne = new sdk.LatLng(Math.max(...lats), Math.max(...lngs));
  return new sdk.LatLngBounds(sw, ne);
}

/** 腾讯地图适配器。 */
export const tencentAdapter: MapAdapter = {
  id: 'tencent',
  displayName: '腾讯地图',
  /**
   * 有宿主注入的腾讯凭证直连，或有运行时 `_TMapSecurityConfig`（预览环境 / 自建代理）
   * 才算可用。没有凭证时 SDK 会在图上盖「当前产品鉴权失败」水印 —— 宁可不建图，退回自带示意图。
   */
  isConfigured: () => getTencentKey().length > 0 || hasTmapSecurityConfig(),
  createMap: async (
    container: HTMLElement,
    payload: MapPayload,
    onSelectPlace?: (key: string) => void,
    onSelectSegment?: (segmentId: string) => void,
    onPreviewPlace?: (key: string) => void,
    initialVisibility?: () => MapVisibility,
  ): Promise<MapInstance | null> => {
    const sdk = await loadTMap();
    if (!sdk) return null;
    try {
      // 【为什么套一层内层 div】React 严格模式下 effect 会跑两遍，两次 createMap
      // 打同一个容器会互相踩（第二个实例检测到已有实例就不再建 canvas，
      // 而第一个实例的 destroy 又把 canvas 带走 → 最后什么都没有）。
      // 每次初始化独占一个内层节点，destroy 只清自己那一份。
      const host = document.createElement('div');
      host.style.width = '100%';
      host.style.height = '100%';
      container.appendChild(host);
      const map = new sdk.Map(host, { center: new sdk.LatLng(34.5, 108.9), zoom: 4 });
      const clicks = bindMapClicks(map, onSelectSegment);

      /* 落点：一个地点一个圆点，颜色统一取强调色（配色契约在渲染器里，这里只管几何） */
      const markerStyles = {
        dot: new sdk.MarkerStyle({ width: 14, height: 14, anchor: { x: 7, y: 7 }, color: BASE_TOKENS['--accent'] }),
      };
      const placeByKey = new Map(
        payload.places.map((place) => [place.key, place] as const),
      );
      const markerGeometries = payload.places.filter(hasMapPoint).map(place => ({
        id: place.key,
        styleId: 'dot',
        position: new sdk.LatLng(place.lat, place.lng),
      }));
      const initial = initialVisibility?.();
      let visibleMarkerKeys = filteredMarkerKeys(payload, initial?.filter ?? null, initial?.placeKeys);
      const visibleMarkers = () => markerGeometries.filter(({ id }) => !visibleMarkerKeys || visibleMarkerKeys.has(id));
      const markerLayer = new sdk.MultiMarker({
        map,
        styles: markerStyles,
        geometries: visibleMarkers(),
      });
      // 点落点 → 看板（参考设计 markers.on('click', ...)）。
      markerLayer.on?.('click', (event) => {
        clicks.overlay();
        onSelectPlace?.(event.geometry.id);
      });
      if (onPreviewPlace) {
        markerLayer.on?.('mouseover', (event) => onPreviewPlace(event.geometry.id));
        markerLayer.on?.('mouseout', () => onPreviewPlace(''));
      }

      /* 线段：按交通方式上色（颜色来自渲染器）；选中时加粗并描边，其余淡化。 */
      const lineStyles: Record<string, unknown> = {};
      for (const [mode, color] of Object.entries(payload.mode_colors)) {
        lineStyles[mode] = new sdk.PolylineStyle({ color, width: 4, showArrow: true });
        lineStyles[`${mode}:dim`] = new sdk.PolylineStyle({
          color: mixHexColor(color, BASE_TOKENS['--card'], 0.72),
          width: 4,
          showArrow: true,
        });
        lineStyles[`${mode}:active`] = new sdk.PolylineStyle({
          color,
          width: 7,
          showArrow: true,
          borderWidth: 2,
          borderColor: BASE_TOKENS['--card'],
        });
      }
      const geometries: Array<{ id: string; styleId: string; paths: unknown[] }> = [];
      for (const segment of payload.segments) {
        if (!hasMapPoint(segment.from) || !hasMapPoint(segment.to)) continue;
        geometries.push({
          id: segment.id,
          styleId: segment.mode,
          paths: [
            new sdk.LatLng(segment.from.lat, segment.from.lng),
            new sdk.LatLng(segment.to.lat, segment.to.lng),
          ],
        });
      }
      const segmentById = new Map(payload.segments.map((segment) => [segment.id, segment] as const));
      let lastFilter = initial?.filter ?? null;
      const visibleLines = () => geometries.filter(({ id }) => {
        const segment = segmentById.get(id);
        return segment && visibleSegment(segment, lastFilter, visibleMarkerKeys);
      });
      const lineLayer =
        geometries.length > 0
          ? new sdk.MultiPolyline({ map, styles: lineStyles, geometries: visibleLines() })
          : null;
      lineLayer?.on?.('click', (event) => {
        const id = event.geometry?.id;
        if (id) {
          clicks.overlay();
          onSelectSegment?.(id);
        }
      });
      let highlighted = new Set<string>();
      const syncLineLayer = (): void => {
        if (!lineLayer) return;
        const visible = visibleLines();
        const activeVisible = visible.some((geometry) => highlighted.has(geometry.id));
        const ordered = activeVisible
          ? [...visible.filter(({ id }) => !highlighted.has(id)), ...visible.filter(({ id }) => highlighted.has(id))]
          : visible;
        lineLayer.setGeometries(
          ordered.map((geometry) => {
            const mode = segmentById.get(geometry.id)?.mode ?? 'within';
            const styleId =
              !activeVisible
                ? mode
                : highlighted.has(geometry.id)
                  ? `${mode}:active`
                  : `${mode}:dim`;
            return { ...geometry, styleId };
          }),
        );
      };

      /* 初始视野：所有落点都要在画面里 */
      const bounds = boundsOf(payload, visibleMarkerKeys && [...visibleMarkerKeys], sdk);
      if (bounds) map.fitBounds(bounds, { padding: 40 });

      /* 坐标拾取：点击地图回传 GCJ-02 坐标并落一个临时标记。 */
      const pickLayer = new sdk.MultiMarker({
        map,
        styles: {
          pick: new sdk.MarkerStyle({
            width: 20,
            height: 20,
            anchor: { x: 10, y: 10 },
            color: BASE_TOKENS['--accent'],
          }),
        },
        geometries: [],
      });
      let pickPoint: LngLatPoint | null = null;
      const setPickMarker = (point: LngLatPoint | null): void => {
        if (
          point &&
          pickPoint &&
          pickPoint.lat === point.lat &&
          pickPoint.lng === point.lng
        ) {
          return;
        }
        pickPoint = point;
        pickLayer.setGeometries(
          point
            ? [{ id: 'pick', styleId: 'pick', position: new sdk.LatLng(point.lat, point.lng) }]
            : [],
        );
      };

      return {
        setPickMode: (options: MapPickOptions): MapPickSession => {
          clicks.picking(true);
          let closed = false;
          const onClick = (event: unknown): void => {
            if (closed) return;
            const point = readPickedLngLat((event as { latLng?: unknown } | null)?.latLng);
            if (!point) return;
            setPickMarker(point);
            options.onPick(point);
          };
          map.on?.('click', onClick);
          if (options.marker) setPickMarker(options.marker);
          return {
            setMarker: (point: LngLatPoint | null): void => {
              if (!closed) setPickMarker(point);
            },
            close: (): void => {
              if (closed) return;
              closed = true;
              map.off?.('click', onClick);
              clicks.picking(false);
              setPickMarker(null);
            },
          };
        },
        setActiveSegment: (segmentId: string | null, adjacentIds?: readonly string[]): void => {
          highlighted = new Set(adjacentIds ?? (segmentId ? [segmentId] : []));
          syncLineLayer();
        },
        applyFilter: (filter: MapFilter | null, placeKeys?: readonly string[]): void => {
          visibleMarkerKeys = filteredMarkerKeys(payload, filter, placeKeys);
          markerLayer.setGeometries(visibleMarkers());
          lastFilter = filter;
          for (const id of highlighted) {
            const segment = segmentById.get(id);
            if (!segment || !visibleSegment(segment, filter, visibleMarkerKeys)) highlighted.delete(id);
          }
          syncLineLayer();
        },
        focus: (keys: string[]): void => {
          const visible = keys.length > 0 ? keys.filter(key => !visibleMarkerKeys || visibleMarkerKeys.has(key))
            : visibleMarkerKeys && [...visibleMarkerKeys];
          const target = boundsOf(payload, visible, sdk);
          if (target) map.fitBounds(target, { padding: keys.length === 0 ? 40 : 60 });
        },
        getAnchor: (key: string): MapAnchor | null => {
          const place = placeByKey.get(key);
          if (!place || !hasMapPoint(place) || (visibleMarkerKeys && !visibleMarkerKeys.has(key))) return null;
          if (typeof map.projectToContainer !== 'function') return null;
          return readAnchorPoint(map.projectToContainer(new sdk.LatLng(place.lat, place.lng)));
        },
        watchView: (listener: () => void): (() => void) => {
          const events = ['pan', 'zoom', 'resize', 'bounds_changed'];
          if (typeof map.on !== 'function') return () => undefined;
          for (const event of events) map.on(event, listener);
          return () => {
            for (const event of events) map.off?.(event, listener);
          };
        },
        destroy: () => {
          try {
            clicks.destroy();
            map.destroy?.();
          } finally {
            host.remove();
          }
        },
      };
    } catch {
      // 初始化异常一律降级，不抛给页面。
      return null;
    }
  },
};

/** 适配器注册表。 */
const registry = new Map<string, MapAdapter>([
  [tencentAdapter.id, tencentAdapter],
  [amapAdapter.id, amapAdapter],
]);

/**
 * 默认适配器。
 *
 * 高德 key 与腾讯 key 的「二选一」在构建期已强制校验；运行期仍按
 * 「高德 key 优先，否则腾讯」解析，支持测试 env 切换与代理模式（无 key 但有
 * `_TMapSecurityConfig`）。没有可用凭证时腾讯 `isConfigured` 返回 `false`，
 * `MapView` 随即退回自带示意图。
 */
function resolveDefaultAdapterId(): string {
  return getAmapKey() ? amapAdapter.id : tencentAdapter.id;
}

/** 显式切换后的适配器 id；未设置时按当前注入凭证解析默认值。 */
let activeAdapterId: string | null = null;

/**
 * 注册一个地图适配器（**供应商可替换**的入口）。
 *
 * @param adapter 适配器
 */
export function registerMapAdapter(adapter: MapAdapter): void {
  registry.set(adapter.id, adapter);
}

/**
 * 切换当前使用的地图适配器。
 *
 * @param id 适配器 id
 * @returns 是否切换成功（id 不存在时返回 false）
 */
export function setMapAdapter(id: string): boolean {
  if (!registry.has(id)) return false;
  activeAdapterId = id;
  return true;
}

/** 取当前适配器。 */
export function getMapAdapter(): MapAdapter {
  const id = activeAdapterId ?? resolveDefaultAdapterId();
  return registry.get(id) ?? tencentAdapter;
}

/**
 * **唯一**的「地图是否可配置」判定口径。
 *
 * 全仓（`MapView`、页头信息行等）都应调用它，**不允许各处自己判断 key**：
 * 判断分散就会漂移 —— 某处认「有 key」、另一处认「有安全配置」，同一形势下
 * 一个说能出图、一个说降级，用户看到的就是「有时有图有时没图」。
 *
 * @returns 当前适配器是否已配置（= 当前适配器 `isConfigured`）
 */
export function isMapConfigured(): boolean {
  return getMapAdapter().isConfigured();
}


/**
 * 示意图的展示名（**两档文案之一**）。
 *
 * 【为什么不写「公开瓦片，免 key」】用户不能配 key、也不关心底图来源，
 * 只需要知道「这是示意图」还是「这是地图」。
 */
const SKETCH_BACKEND_LABEL = '示意图';

/** 在线地图的展示名（**两档文案之一**；不回传供应商名）。 */
const ONLINE_BACKEND_LABEL = '地图';

/**
 * 当前底图后端的展示名（供页头信息行直接显示）。
 *
 * - 已配置 → `地图`；
 * - 未配置 → `示意图`。
 *
 * 【为什么不返回供应商名】用户可见文案只有两档词汇（`地图` / `示意图`）：
 * 高德 / 腾讯这类实现细节属于代码注释与 README，不该出现在页面上。
 *
 * @returns 展示名（可直接上屏的中文）
 */
export function mapBackendLabel(): string {
  return isMapConfigured() ? ONLINE_BACKEND_LABEL : SKETCH_BACKEND_LABEL;
}
