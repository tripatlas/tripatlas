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
  | 'localExport';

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
  return {
    mode,
    features,
  };
}

export function hasFeature(profile: CapabilityProfile, feature: AppFeature): boolean {
  return profile.features.has(feature);
}
