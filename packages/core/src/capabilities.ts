import type { PlatformRole } from './context.js';
import type { Capability, PlanRole } from './permissions/index.js';

export type AppMode = 'local' | 'cloud';

/**
 * 端侧能力声明：UI 据此决定入口是否出现，而不是让用户点击后收到服务端错误。
 * 本地独立模式没有账号、协作、公开链接、平台管理与 MCP 等在线能力。
 */
export type AppFeature =
  | 'accounts'
  | 'collaboration'
  | 'publicShare'
  | 'platformAdmin'
  | 'platformAi'
  | 'mcp'
  | 'sync'
  | 'remoteConnection'
  | 'ownPlanSync'
  | 'externalAi'
  | 'maps'
  | 'localExport'
  | 'clientDownload'
  | 'appUpdate';

export interface CapabilityProfile {
  readonly mode: AppMode;
  readonly features: ReadonlySet<AppFeature>;
}

/**
 * 能力开关：仅在组合根确实注入了同步端口时开启，避免出现点不开的入口。
 * 未提供选项时不包含这两项能力。
 */
export interface CapabilityOptions {
  readonly remoteConnection?: boolean;
  readonly ownPlanSync?: boolean;
  /** 宿主可提供客户端下载入口并注入下载服务时开启（不在云端默认能力中）。 */
  readonly clientDownload?: boolean;
  /** 宿主可检查并安装客户端更新时开启（仅移动端开启，不在云端默认能力中）。 */
  readonly appUpdate?: boolean;
}

const LOCAL_FEATURES: readonly AppFeature[] = ['externalAi', 'maps', 'localExport'];

const CLOUD_FEATURES: readonly AppFeature[] = [
  'accounts',
  'collaboration',
  'publicShare',
  'platformAdmin',
  'platformAi',
  'mcp',
  'sync',
  'externalAi',
  'maps',
];

export function createCapabilityProfile(mode: AppMode, options: CapabilityOptions = {}): CapabilityProfile {
  const features = new Set<AppFeature>(mode === 'local' ? LOCAL_FEATURES : CLOUD_FEATURES);
  if (options.remoteConnection === true) features.add('remoteConnection');
  if (options.ownPlanSync === true) features.add('ownPlanSync');
  if (options.clientDownload === true) features.add('clientDownload');
  if (options.appUpdate === true) features.add('appUpdate');
  return {
    mode,
    features,
  };
}

export function hasFeature(profile: CapabilityProfile, feature: AppFeature): boolean {
  return profile.features.has(feature);
}

/** 服务端能力清单中的账号身份（账号会话与设备凭证统一指向同一账号）。 */
export interface CapabilityAccount {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly platform_role: PlatformRole;
}

/** 服务端按计划成员关系下发的计划级能力。 */
export interface CapabilityPlanGrant {
  readonly plan_id: string;
  readonly role: PlanRole;
  readonly capabilities: readonly Capability[];
}

/**
 * 服务端能力清单：宿主提供的基础能力（离线/地图/本地导出等）与服务端开放的在线扩展取并集。
 * 计划级能力由成员角色决定，只用于校验和诊断，不作为第二份前端权限矩阵。
 */
export interface ServerCapabilityManifest {
  readonly features: readonly AppFeature[];
  readonly account: CapabilityAccount;
  readonly plan_capabilities: readonly CapabilityPlanGrant[];
}

/**
 * 把服务端下发的在线能力合并进宿主能力档案。
 * 宿主本地能力保留；服务端未开放的在线能力不会出现，服务端撤销后重新合并即可回退。
 */
export function withServerCapabilities(
  base: CapabilityProfile,
  manifest: Pick<ServerCapabilityManifest, 'features'>,
): CapabilityProfile {
  const features = new Set<AppFeature>(base.features);
  for (const feature of manifest.features) features.add(feature);
  return { mode: base.mode, features };
}
