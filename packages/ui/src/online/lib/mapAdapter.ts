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

import { segmentMatchesFilter as sharedSegmentMatchesFilter } from '@tripatlas/core/renderer';
import type { MapPayload } from '@tripatlas/core/renderer';
import { BASE_TOKENS } from '@tripatlas/core/styles';

/**
 * 地图 SDK 加载超时（毫秒，**唯一口径**）。
 *
 * 【规格 §7】地图脚本 **5 秒**未就绪即按 MAP-3 降级为示意图。
 * 超时一律按失败处理 —— 宁可先给自带示意图，也不让地图面板空着转圈（白屏风险）。
 */
export const MAP_SDK_TIMEOUT_MS = 5000;

/** 渲染器筛选条件（地图只消费它，不自己存状态）。 */
export interface MapFilter {
  day_no?: number;
  mode?: string;
  /** 费用类型涉及的日期（费用类型本身没有坐标）。 */
  days?: number[];
  category?: string;
}

/** 地点标记相对地图容器左上角的像素坐标。 */
export interface MapAnchor {
  x: number;
  y: number;
}

/** 地图实例。 */
export interface MapInstance {
  /** 聚焦若干地点（沿用参考模板的 `fitZoom` 语义：两端必须都在视野内）。 */
  focus: (keys: string[]) => void;
  /**
   * 按筛选收敛可见路段（对应 `lines.setGeometries(show)`）。
   * 老适配器没有实现时，MapView 退化为只挪镜头，不会崩。
   */
  applyFilter?: (filter: MapFilter | null) => void;
  /** 取某地点当前在容器内的投影位置，用于把信息卡锚定在标记旁。 */
  getAnchor?: (key: string) => MapAnchor | null;
  /** 订阅地图视野变化（拖动/缩放），返回取消订阅函数。 */
  watchView?: (listener: () => void) => () => void;
  /** 销毁实例。 */
  destroy: () => void;
}

/** 经纬度点（GCJ-02，与服务端 / 行程坐标一致）。 */
export interface LngLatPoint {
  lat: number;
  lng: number;
}

/** 地图选点控制器：宿主只关心「点一下地图回传坐标」，不接触具体 SDK。 */
export interface CoordinatePickerInstance {
  /** 更新选点标记（传 null 清除）。 */
  setMarker: (point: LngLatPoint | null) => void;
  /** 移动视野到指定点（可选缩放级别）。 */
  focus: (point: LngLatPoint, zoom?: number) => void;
  /** 销毁实例并移除容器内节点。 */
  destroy: () => void;
}

/** 打开地图选点的参数。 */
export interface CoordinatePickerOptions {
  /** 初始标记位置（通常是地点现有坐标）。 */
  initial?: LngLatPoint | null;
  /** 无初始位置时的视野中心。 */
  center?: LngLatPoint | null;
  zoom?: number;
  /** 用户点击地图（或拖拽标记）回传新坐标。 */
  onPick: (point: LngLatPoint) => void;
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
   * @returns 地图实例；任何失败都返回 `null`（宿主随即渲染示意图，不返回空白）
   */
  createMap: (
    container: HTMLElement,
    payload: MapPayload,
    onSelectPlace?: (key: string) => void,
  ) => Promise<MapInstance | null>;
  /**
   * 创建地图选点实例（手动补全坐标用）。
   *
   * 未实现该能力的自定义适配器由调用方降级为手动输入经纬度。
   */
  createPicker?: (
    container: HTMLElement,
    options: CoordinatePickerOptions,
  ) => Promise<CoordinatePickerInstance | null>;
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
  on?: (event: string, handler: () => void) => void;
}

interface AMapMapInstance {
  add: (overlay: unknown) => void;
  remove?: (overlay: unknown) => void;
  setFitView: (overlays?: unknown[]) => void;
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
  tmapKey?: string;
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
export function getTmapKey(): string {
  return mapCredentialsProvider().tmapKey?.trim() ?? '';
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
function loadAmap(): Promise<AMapLike | null> {
  if (amapPromise) return amapPromise;
  const key = getAmapKey();
  if (!key) {
    amapPromise = Promise.resolve(null);
    return amapPromise;
  }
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
    const timer = setTimeout(() => done(null), MAP_SDK_TIMEOUT_MS);
    const script = document.createElement('script');
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(key)}`;
    script.async = true;
    script.onload = () => {
      clearTimeout(timer);
      done((window as unknown as { AMap?: AMapLike }).AMap ?? null);
    };
    script.onerror = () => {
      clearTimeout(timer);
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

/** 高德适配器。 */
export const amapAdapter: MapAdapter = {
  id: 'amap',
  displayName: '高德地图',
  isConfigured: () => getAmapKey().length > 0,
  createMap: async (
    container: HTMLElement,
    payload: MapPayload,
    onSelectPlace?: (key: string) => void,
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
      /**
       * 落点用小圆点而不是默认的大头针。
       *
       * 一趟行程 30+ 个地点，默认大头针在同一座城市里会糊成一片，
       * 还盖住底图上的地名。圆点 + 白描边既有位置感又不挡信息。
       */
      const markerByKey = new Map<string, unknown>();
      const placeByKey = new Map(
        payload.places.map((place) => [place.key, place] as const),
      );
      for (const place of payload.places) {
        if (place.lat === undefined || place.lng === undefined) continue;
        const marker = new sdk.Marker({
          position: new sdk.LngLat(place.lng, place.lat),
          title: place.name,
          anchor: 'center',
          content:
            '<div style="width:10px;height:10px;border-radius:50%;background:var(--accent);' +
            'border:2px solid var(--card);box-shadow:0 1px 3px color-mix(in srgb, var(--ink) 35%, transparent)"></div>',
        });
        // 点击落点 → 宿主弹看板（参考设计的 InfoWindow）。
        marker.on?.('click', () => onSelectPlace?.(place.key));
        map.add(marker);
        markerByKey.set(place.key, marker);
      }
      const segmentOverlays: Array<{
        segment: MapPayload['segments'][number];
        overlay: AMapOverlay;
      }> = [];
      for (const segment of payload.segments) {
        if (segment.from.lat === undefined || segment.from.lng === undefined) continue;
        if (segment.to.lat === undefined || segment.to.lng === undefined) continue;
        const polyline = new sdk.Polyline({
          path: [
            new sdk.LngLat(segment.from.lng, segment.from.lat),
            new sdk.LngLat(segment.to.lng, segment.to.lat),
          ],
          strokeColor: payload.mode_colors[segment.mode] ?? BASE_TOKENS['--sub'],
          strokeWeight: 4,
          strokeOpacity: 0.85,
        });
        map.add(polyline);
        segmentOverlays.push({ segment, overlay: polyline });
      }
      if (markerByKey.size > 0) map.setFitView([...markerByKey.values()]);
      return {
        applyFilter: (filter: MapFilter | null): void => {
          // 筛选时隐藏无关路段（不销毁落点，镜头仍由 focus 负责）。
          for (const item of segmentOverlays) {
            item.overlay.setMap?.(segmentMatchesFilter(item.segment, filter) ? map : null);
          }
        },
        focus: (keys: string[]): void => {
          // 复用已有落点：每次「聚焦」都 new 一批 Marker 加进地图，
          // 会叠出多层重叠标记（既漏内存又看不清）。
          const targets = keys
            .map((key) => markerByKey.get(key))
            .filter((marker): marker is unknown => marker !== undefined);
          // 空数组 = 清空筛选，回到全程总览（与腾讯适配器同一语义）。
          map.setFitView(targets.length > 0 ? targets : [...markerByKey.values()]);
        },
        getAnchor: (key: string): MapAnchor | null => {
          const place = placeByKey.get(key);
          if (!place || place.lat === undefined || place.lng === undefined) return null;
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
            map.destroy();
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
  createPicker: async (
    container: HTMLElement,
    options: CoordinatePickerOptions,
  ): Promise<CoordinatePickerInstance | null> => {
    const sdk = await loadAmap();
    if (!sdk) return null;
    const host = document.createElement('div');
    host.style.width = '100%';
    host.style.height = '100%';
    container.appendChild(host);
    try {
      const focusPoint = options.initial ?? options.center ?? null;
      const map = new sdk.Map(host, {
        zoom: focusPoint ? (options.zoom ?? 13) : 4,
        viewMode: '2D',
        mapStyle: 'amap://styles/normal',
        ...(focusPoint ? { center: new sdk.LngLat(focusPoint.lng, focusPoint.lat) } : {}),
      });
      const markerContent =
        '<div style="width:18px;height:18px;border-radius:50%;background:var(--accent);' +
        'border:3px solid var(--card);box-shadow:0 1px 5px color-mix(in srgb, var(--ink) 45%, transparent)"></div>';
      let marker: AMapOverlay | null = null;
      const setMarker = (point: LngLatPoint | null): void => {
        if (marker) {
          marker.setMap?.(null);
          marker = null;
        }
        if (!point) return;
        marker = new sdk.Marker({
          position: new sdk.LngLat(point.lng, point.lat),
          anchor: 'center',
          content: markerContent,
        });
        map.add(marker);
      };
      setMarker(options.initial ?? null);
      const onClick = (event: unknown): void => {
        const point = readPickedLngLat((event as { lnglat?: unknown } | null)?.lnglat);
        if (!point) return;
        setMarker(point);
        options.onPick(point);
      };
      map.on?.('click', onClick);
      return {
        setMarker,
        focus: (point: LngLatPoint, zoom?: number): void => {
          map.setCenter?.(new sdk.LngLat(point.lng, point.lat));
          if (typeof zoom === 'number') map.setZoom(zoom);
        },
        destroy: () => {
          try {
            map.off?.('click', onClick);
            map.destroy();
          } finally {
            host.remove();
          }
        },
      };
    } catch {
      host.remove();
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
    const key = getTmapKey();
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
 * @param keys 限定地点（空 = 全部）
 * @param sdk SDK（用于构造 LatLng / LatLngBounds）
 */
function boundsOf(
  payload: MapPayload,
  keys: readonly string[],
  sdk: TMapLike,
): unknown | null {
  const wanted = new Set(keys);
  const located = payload.places.filter(
    (place) =>
      place.lat !== undefined &&
      place.lng !== undefined &&
      (wanted.size === 0 || wanted.has(place.key)),
  );
  if (located.length === 0) return null;
  const lats = located.map((place) => place.lat as number);
  const lngs = located.map((place) => place.lng as number);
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
  isConfigured: () => getTmapKey().length > 0 || hasTmapSecurityConfig(),
  createMap: async (
    container: HTMLElement,
    payload: MapPayload,
    onSelectPlace?: (key: string) => void,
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

      /* 落点：一个地点一个圆点，颜色统一取强调色（配色契约在渲染器里，这里只管几何） */
      const markerStyles = {
        dot: new sdk.MarkerStyle({ width: 14, height: 14, anchor: { x: 7, y: 7 }, color: BASE_TOKENS['--accent'] }),
      };
      const placeByKey = new Map(
        payload.places.map((place) => [place.key, place] as const),
      );
      const markerLayer = new sdk.MultiMarker({
        map,
        styles: markerStyles,
        geometries: payload.places
          .filter((place) => place.lat !== undefined && place.lng !== undefined)
          .map((place) => ({
            id: place.key,
            styleId: 'dot',
            position: new sdk.LatLng(place.lat as number, place.lng as number),
          })),
      });
      // 点落点 → 看板（参考设计 markers.on('click', ...)）。
      markerLayer.on?.('click', (event) => onSelectPlace?.(event.geometry.id));

      /* 线段：按交通方式上色（颜色来自渲染器） */
      const lineStyles: Record<string, unknown> = {};
      for (const [mode, color] of Object.entries(payload.mode_colors)) {
        lineStyles[mode] = new sdk.PolylineStyle({ color, width: 4, showArrow: true });
      }
      const geometries: Array<{ id: string; styleId: string; paths: unknown[] }> = [];
      for (const segment of payload.segments) {
        if (segment.from.lat === undefined || segment.from.lng === undefined) continue;
        if (segment.to.lat === undefined || segment.to.lng === undefined) continue;
        geometries.push({
          id: segment.id,
          styleId: segment.mode,
          paths: [
            new sdk.LatLng(segment.from.lat, segment.from.lng),
            new sdk.LatLng(segment.to.lat, segment.to.lng),
          ],
        });
      }
      const lineLayer =
        geometries.length > 0
          ? new sdk.MultiPolyline({ map, styles: lineStyles, geometries })
          : null;

      /* 初始视野：所有落点都要在画面里 */
      const bounds = boundsOf(payload, [], sdk);
      if (bounds) map.fitBounds(bounds, { padding: 40 });

      return {
        applyFilter: (filter: MapFilter | null): void => {
          // 与参考设计一致：筛选直接改线图层，而不是只挪镜头。
          lineLayer?.setGeometries(
            geometries.filter((geometry) => {
              const segment = payload.segments.find((item) => item.id === geometry.id);
              return segment ? segmentMatchesFilter(segment, filter) : true;
            }),
          );
        },
        focus: (keys: string[]): void => {
          // 空数组 = 回到全览（「全部日期」要能缩回去）
          const target = boundsOf(payload, keys, sdk);
          if (target) map.fitBounds(target, { padding: keys.length === 0 ? 40 : 60 });
        },
        getAnchor: (key: string): MapAnchor | null => {
          const place = placeByKey.get(key);
          if (!place || place.lat === undefined || place.lng === undefined) return null;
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
  createPicker: async (
    container: HTMLElement,
    options: CoordinatePickerOptions,
  ): Promise<CoordinatePickerInstance | null> => {
    const sdk = await loadTMap();
    if (!sdk) return null;
    const host = document.createElement('div');
    host.style.width = '100%';
    host.style.height = '100%';
    container.appendChild(host);
    try {
      const focusPoint = options.initial ?? options.center ?? null;
      const map = new sdk.Map(host, {
        center: new sdk.LatLng(focusPoint?.lat ?? 34.5, focusPoint?.lng ?? 108.9),
        zoom: focusPoint ? (options.zoom ?? 13) : 4,
      });
      const markerLayer = new sdk.MultiMarker({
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
      const setMarker = (point: LngLatPoint | null): void => {
        markerLayer.setGeometries(
          point
            ? [{ id: 'pick', styleId: 'pick', position: new sdk.LatLng(point.lat, point.lng) }]
            : [],
        );
      };
      setMarker(options.initial ?? null);
      const onClick = (event: unknown): void => {
        const point = readPickedLngLat((event as { latLng?: unknown } | null)?.latLng);
        if (!point) return;
        setMarker(point);
        options.onPick(point);
      };
      map.on?.('click', onClick);
      return {
        setMarker,
        focus: (point: LngLatPoint, zoom?: number): void => {
          map.setCenter?.(new sdk.LatLng(point.lat, point.lng));
          if (typeof zoom === 'number') map.setZoom?.(zoom);
        },
        destroy: () => {
          try {
            map.off?.('click', onClick);
            map.destroy?.();
          } finally {
            host.remove();
          }
        },
      };
    } catch {
      host.remove();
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
 * 打开地图选点（手动补全坐标用）。
 *
 * 未配置地图凭证、适配器不支持选点或 SDK 初始化失败时返回 `null`，
 * 调用方保留手动输入经纬度的降级路径。
 *
 * @param container 地图容器
 * @param options 初始位置与选点回调
 */
export async function createCoordinatePicker(
  container: HTMLElement,
  options: CoordinatePickerOptions,
): Promise<CoordinatePickerInstance | null> {
  const adapter = getMapAdapter();
  if (!adapter.isConfigured() || typeof adapter.createPicker !== 'function') return null;
  try {
    return await adapter.createPicker(container, options);
  } catch {
    return null;
  }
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
