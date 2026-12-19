import {
  createCapabilityProfile,
  type AppFeature,
  type CapabilityProfile,
} from '@tripatlas/core';

/**
 * 能力行为矩阵使用的端侧档案。
 *
 * - local-unbound：未绑定本地空间，只具备本地能力；
 * - bound-basic：已绑定账号计划库，服务端仅开放基础在线能力（无协作、公开分享、平台管理与 MCP）；
 * - bound-full：服务端能力全开（含协作、分享、平台 AI、MCP、平台管理）。
 */
export const LOCAL_UNBOUND: CapabilityProfile = createCapabilityProfile('local');

const BOUND_BASIC_FEATURES: readonly AppFeature[] = [
  'accounts',
  'sync',
  'remoteConnection',
  'ownPlanSync',
  'externalAi',
  'maps',
  'localExport',
];

export const BOUND_BASIC: CapabilityProfile = {
  mode: 'local',
  features: new Set<AppFeature>(BOUND_BASIC_FEATURES),
};

export const BOUND_FULL: CapabilityProfile = createCapabilityProfile('cloud', {
  remoteConnection: true,
  ownPlanSync: true,
});

/** 各档案的期望能力集合（供测试断言）。 */
export const CAPABILITY_MATRIX = {
  localUnbound: {
    profile: LOCAL_UNBOUND,
    allowed: ['externalAi', 'maps', 'localExport'] as readonly AppFeature[],
    denied: [
      'accounts',
      'collaboration',
      'publicShare',
      'platformAdmin',
      'platformAi',
      'mcp',
      'sync',
    ] as readonly AppFeature[],
  },
  boundBasic: {
    profile: BOUND_BASIC,
    allowed: [
      'accounts',
      'sync',
      'remoteConnection',
      'ownPlanSync',
      'externalAi',
      'maps',
      'localExport',
    ] as readonly AppFeature[],
    denied: [
      'collaboration',
      'publicShare',
      'platformAdmin',
      'platformAi',
      'mcp',
    ] as readonly AppFeature[],
  },
  boundFull: {
    profile: BOUND_FULL,
    allowed: [
      'accounts',
      'collaboration',
      'publicShare',
      'platformAdmin',
      'platformAi',
      'mcp',
      'sync',
      'externalAi',
      'maps',
      'remoteConnection',
      'ownPlanSync',
    ] as readonly AppFeature[],
    denied: [] as readonly AppFeature[],
  },
} as const;
