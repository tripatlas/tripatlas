/**
 * 坐标参考系（CRS）纠偏 —— 入口一次性把坐标转成 GCJ-02。
 * ---------------------------------------------------------------
 * 【为什么需要这一层】不同来源的地点坐标可能落在不同坐标系：
 * - 高德 / 腾讯地图 → **GCJ-02**（火星坐标，本项目全链路唯一存储口径）；
 * - GPS / 多数 AI 直接给的经纬度 → **WGS-84**（国际标准，境内与 GCJ-02 相差数百米）；
 * - 百度地图 → **BD-09**（在 GCJ-02 基础上二次偏移）。
 * 若混着用，同一个地点在「坐标来源」与「地图落点」之间会整体偏移，
 * 表现为「点飘到隔壁街区」。
 *
 * 【口径：入口纠偏一次，之后全链路零转换】
 * `place.crs` 只用来**标记来源**。入库前调用 `normalizeTripCrs`（不可变）把它转成
 * GCJ-02 并把 `crs` 置为 `'gcj02'`；内存与存储里此后永远是 GCJ-02，渲染 / 地图 /
 * 导出都不做任何坐标系换算。
 *
 * 【纯函数 · 零依赖 · 零 DOM】本文件只用 `Math`，可在 Node / 浏览器 / 移动端通用。
 *
 * 【精度】境内近似即可，转换误差约 ~1e-5 度（米级以下）。境外坐标原样返回
 * （国内偏移算法在境外无意义，强行换算反而引入错误）。
 */

/** 克拉索夫斯基椭球长半轴（GCJ-02 近似算法常数）。 */
const AXIS = 6378245.0;

/** 椭球第一偏心率平方（GCJ-02 近似算法常数）。 */
// 克拉索夫斯基椭球偏心率平方常数，按 IEEE-754 双精度字面量使用。
// eslint-disable-next-line no-loss-of-precision
const EE = 0.00669342162296594323;

/** 圆周率。 */
const PI = Math.PI;

/** BD-09 / GCJ-02 互转算法使用的常数（π × 3000 / 180）。 */
const X_PI = (PI * 3000.0) / 180.0;

/** 经纬度点。 */
export interface LatLng {
  /** 纬度。 */
  lat: number;
  /** 经度。 */
  lng: number;
}

/**
 * 是否在中国境外（境外不做偏移，原样返回）。
 *
 * @param lat 纬度
 * @param lng 经度
 */
function outOfChina(lat: number, lng: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

/**
 * 纬度偏移量计算（GCJ-02 近似算法的内部函数）。
 *
 * @param x lng - 105
 * @param y lat - 35
 */
function transformLat(x: number, y: number): number {
  let ret =
    -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

/**
 * 经度偏移量计算（GCJ-02 近似算法的内部函数）。
 *
 * @param x lng - 105
 * @param y lat - 35
 */
function transformLng(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

/**
 * WGS-84 → GCJ-02（境内近似）。
 *
 * @param lat WGS-84 纬度
 * @param lng WGS-84 经度
 * @returns GCJ-02 坐标（境外原样返回）
 */
export function wgs84ToGcj02(lat: number, lng: number): LatLng {
  if (outOfChina(lat, lng)) return { lat, lng };
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((AXIS * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLng = (dLng * 180.0) / ((AXIS / sqrtMagic) * Math.cos(radLat) * PI);
  return { lat: lat + dLat, lng: lng + dLng };
}

/**
 * GCJ-02 → WGS-84（迭代反解，境内近似）。
 *
 * GCJ-02 的正向换算没有解析逆，这里用不动点迭代逼近：
 * 以 GCJ-02 为初值，反复用正向公式修正，直至残差 < 1e-9 度（远小于米级）。
 *
 * @param lat GCJ-02 纬度
 * @param lng GCJ-02 经度
 * @returns WGS-84 坐标（境外原样返回）
 */
export function gcj02ToWgs84(lat: number, lng: number): LatLng {
  if (outOfChina(lat, lng)) return { lat, lng };
  let wgsLat = lat;
  let wgsLng = lng;
  for (let i = 0; i < 10; i += 1) {
    const forward = wgs84ToGcj02(wgsLat, wgsLng);
    const dLat = forward.lat - lat;
    const dLng = forward.lng - lng;
    if (Math.abs(dLat) < 1e-9 && Math.abs(dLng) < 1e-9) break;
    wgsLat -= dLat;
    wgsLng -= dLng;
  }
  return { lat: wgsLat, lng: wgsLng };
}

/**
 * BD-09 → GCJ-02（境内近似）。
 *
 * 百度 BD-09 在 GCJ-02 基础上做了二次偏移，这里用标准本地近似公式反算。
 *
 * @param lat BD-09 纬度
 * @param lng BD-09 经度
 * @returns GCJ-02 坐标（境外原样返回）
 */
export function bd09ToGcj02(lat: number, lng: number): LatLng {
  if (outOfChina(lat, lng)) return { lat, lng };
  const x = lng - 0.0065;
  const y = lat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * X_PI);
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * X_PI);
  return { lat: z * Math.sin(theta), lng: z * Math.cos(theta) };
}

/** 可被纠偏的地点最小结构（只依赖这几项，避免与领域类型强耦合）。 */
export interface CrsPlaceLike {
  /** 纬度。 */
  lat?: number | undefined;
  /** 经度。 */
  lng?: number | undefined;
  /** 来源坐标系（缺省 = gcj02）。 */
  crs?: string | undefined;
}

/**
 * 归一化 CRS 标记是否为指定坐标系。
 *
 * 上游（AI / 导入侧）可能写成 `WGS84` / `wgs-84` / `BD_09` / `BD-09` 等，
 * 大小写与连接符不该让显式声明的坐标系退化成未知。
 *
 * @param value 原始 `crs` 标记。
 * @param normalized 归一化后的目标标记（如 `wgs84` / `bd09`）。
 */
function isCrsMarker(value: unknown, normalized: 'wgs84' | 'bd09'): boolean {
  if (typeof value !== 'string') return false;
  return value.trim().toLowerCase().replace(/[\s_-]+/g, '') === normalized;
}

/**
 * 把一个地点的坐标纠偏成 GCJ-02（**纯函数、不可变**）。
 *
 * 口径：
 * - 显式声明 WGS-84（`wgs84` / `WGS-84` 等变体）且坐标齐全
 * → 用 `wgs84ToGcj02` 转换，`crs` 置为 `'gcj02'`；
 * - 显式声明 BD-09（`bd09` / `BD-09` / `BD_09` 等变体）且坐标齐全
 * → 用 `bd09ToGcj02` 转换，`crs` 置为 `'gcj02'`；
 * - 其余（`gcj02` / `unknown` / 缺省）→ 坐标**原样保留**（视为已是 GCJ-02），
 * `crs` 置为 `'gcj02'`；**不按坐标范围猜测**，避免境内边界误判。
 * - 无坐标（lat/lng 缺失）→ 坐标不动，`crs` 置为 `'gcj02'`。
 *
 * @param place 原始地点
 * @returns 新的地点对象（原对象不被修改）
 */
export function normalizePlaceCrs<T extends CrsPlaceLike>(
  place: T,
): Omit<T, 'crs'> & { crs: 'gcj02' } {
  const hasCoords = typeof place.lat === 'number' && typeof place.lng === 'number';
  if (hasCoords && isCrsMarker(place.crs, 'wgs84')) {
    const converted = wgs84ToGcj02(place.lat as number, place.lng as number);
    return {
      ...place,
      lat: converted.lat,
      lng: converted.lng,
      crs: 'gcj02',
    } as Omit<T, 'crs'> & { crs: 'gcj02' };
  }
  if (hasCoords && isCrsMarker(place.crs, 'bd09')) {
    const converted = bd09ToGcj02(place.lat as number, place.lng as number);
    return {
      ...place,
      lat: converted.lat,
      lng: converted.lng,
      crs: 'gcj02',
    } as Omit<T, 'crs'> & { crs: 'gcj02' };
  }
  return { ...place, crs: 'gcj02' } as Omit<T, 'crs'> & { crs: 'gcj02' };
}

/** 可被纠偏的行程最小结构（只依赖 `places`，避免与 `TripData` 强耦合成循环依赖）。 */
export interface CrsTripLike<P extends CrsPlaceLike> {
  /** 地点字典。 */
  places: P[];
}

/**
 * 把一个行程里的全部地点纠偏成 GCJ-02（**不可变、逐地点处理**）。
 *
 * 只处理 `places` 数组本身；其余字段（含 `place_infos` 等）原样引用，不深拷贝。
 * 已经 `gcj02` / `unknown` / 缺省的地点坐标不会被改动（避免把正确坐标再转一次）。
 *
 * @param trip 原始行程
 * @returns 新的行程对象（原对象不被修改；`places` 为新数组）
 */
export function normalizeTripCrs<T extends CrsTripLike<CrsPlaceLike>>(trip: T): T {
  const places = trip.places.map((place) => normalizePlaceCrs(place));
  return { ...trip, places } as T;
}
