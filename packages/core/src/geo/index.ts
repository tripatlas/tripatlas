/**
 * 地理坐标子模块出口（`@tripatlas/core/geo`）。
 * ---------------------------------------------------------------
 * 纯函数、零依赖、零 DOM：可在 Node / 浏览器 / 移动端通用。
 * 职责单一 —— 把入口处不同来源的坐标统一纠偏成 GCJ-02，之后全链路零转换。
 */
export {
  wgs84ToGcj02,
  bd09ToGcj02,
  gcj02ToWgs84,
  normalizePlaceCrs,
  normalizeTripCrs,
} from './crs.js';
export type { LatLng, CrsPlaceLike, CrsTripLike } from './crs.js';
export {
  DEFAULT_GEOCODE_MIN_CONFIDENCE,
  DEFAULT_GEOCODE_CONFIDENCE_MARGIN,
  resolveTripGeometry,
  resolveOriginCoords,
  selectClearGeocodeCandidate,
  type ResolveState,
  type ResolveReportEntry,
  type ResolveTripResult,
  type ResolveTripGeometryOptions,
  type ResolveOriginOptions,
  type OfflineAdminCenterLookup,
} from './resolve.js';
export { defaultOfflineAdminCenterLookup, adminCenterShortName } from './offlineAdminCenter.js';
export { CHINA_ADMIN_CENTERS } from './chinaAdminCenters.js';
export type {
  GeocodeQuery,
  GeocodeCandidate,
  GeocodeResolveOptions,
  PlaceGeocoderPort,
} from '../ports/geocoder.js';
