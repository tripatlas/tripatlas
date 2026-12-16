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
  | 'externalAi'
  | 'maps'
  | 'localExport';

export interface CapabilityProfile {
  readonly mode: AppMode;
  readonly features: ReadonlySet<AppFeature>;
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

export function createCapabilityProfile(mode: AppMode): CapabilityProfile {
  return {
    mode,
    features: new Set(mode === 'local' ? LOCAL_FEATURES : CLOUD_FEATURES),
  };
}

export function hasFeature(profile: CapabilityProfile, feature: AppFeature): boolean {
  return profile.features.has(feature);
}
