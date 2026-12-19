/**
 * Web 宿主地图适配器兼容包装：把构建期环境变量注入共享地图凭证端口，
 * 适配器实现位于 `@tripatlas/ui/online`。
 */
import { setMapCredentialProvider } from '@tripatlas/ui/online';

setMapCredentialProvider(() => ({
  amapKey: (import.meta.env.VITE_AMAP_KEY as string | undefined) ?? '',
  tmapKey: (import.meta.env.VITE_TMAP_KEY as string | undefined) ?? '',
  amapSecurityCode: (import.meta.env.VITE_AMAP_SECURITY_CODE as string | undefined) ?? '',
}));

export {
  MAP_SDK_TIMEOUT_MS,
  amapAdapter,
  getAmapKey,
  getAmapSecurityCode,
  getMapAdapter,
  getTmapKey,
  isMapConfigured,
  mapBackendLabel,
  registerMapAdapter,
  segmentMatchesFilter,
  setMapAdapter,
  setMapCredentialProvider,
  tencentAdapter,
} from '@tripatlas/ui/online';
export type { MapAdapter, MapAnchor, MapCredentials, MapFilter, MapInstance } from '@tripatlas/ui/online';
