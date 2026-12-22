/**
 * 在线底图凭证校验（构建期与测试共用）。
 *
 * 地图必须二选一：高德（`VITE_AMAP_KEY`）或腾讯（`VITE_TENCENT_KEY`）。
 * 两边同时配置会让「当前到底用哪家」依赖隐式优先级，排查时极难判断；
 * 两边都没配置则只能回退示意图，与「在线底图必须可用」的部署约定冲突。
 */
export type MapProviderId = 'amap' | 'tencent';

/** 与地图凭证有关的环境变量子集。 */
export interface MapCredentialEnv {
  readonly VITE_AMAP_KEY?: string | undefined;
  readonly VITE_TENCENT_KEY?: string | undefined;
}

/** 去掉首尾空白；未设置按空串处理。 */
function readCredential(value: string | undefined): string {
  return value?.trim() ?? '';
}

/**
 * 校验地图凭证并返回选中的供应商。
 *
 * @throws {Error} 两者都未配置，或两者同时配置。
 */
export function assertMapCredentials(env: MapCredentialEnv): MapProviderId {
  const amap = readCredential(env.VITE_AMAP_KEY);
  const tmap = readCredential(env.VITE_TENCENT_KEY);
  if (amap && tmap) {
    throw new Error(
      '地图凭证只能二选一：VITE_AMAP_KEY（高德）与 VITE_TENCENT_KEY（腾讯）不能同时配置，请移除其中一个。',
    );
  }
  if (amap) return 'amap';
  if (tmap) return 'tencent';
  throw new Error(
    '缺少地图凭证：必须配置 VITE_AMAP_KEY（高德）或 VITE_TENCENT_KEY（腾讯）之一。' +
      '本地开发写入 apps/web/.env.local；Docker 构建通过 build-arg / 仓库根 .env 传入。',
  );
}
