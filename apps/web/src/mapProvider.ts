/**
 * Web 宿主地图凭证注入：把构建期环境变量接入共享地图凭证端口。
 * 适配器实现位于 `@tripatlas/ui/online`。
 */
import { setMapCredentialProvider } from '@tripatlas/ui/online';

setMapCredentialProvider(() => ({
  amapKey: (import.meta.env.VITE_AMAP_KEY as string | undefined) ?? '',
  tencentKey: (import.meta.env.VITE_TENCENT_KEY as string | undefined) ?? '',
  amapSecurityCode: (import.meta.env.VITE_AMAP_SECURITY_CODE as string | undefined) ?? '',
}));
