/**
 * `@tripatlas/sync`：客户端与服务端共用的纯 TypeScript 同步内核。
 * 直接导出 TypeScript 源码，无构建步骤，不依赖 Node、DOM、React 或平台 API。
 */

export * from './errors';
export * from './canonical';
export * from './ids';
export * from './registers';
export * from './causal';
export * from './merge';
export {
  SYNC_PROTOCOL_VERSION,
  SYNC_MERGE_RULES_VERSION,
  SYNC_MIN_CLIENT_VERSION,
  compareClientVersions,
  currentSyncProtocolDescriptor,
  checkSyncProtocolCompatibility,
  type SyncNegotiationErrorCode,
  type SyncProtocolCompatibilityInput,
  type SyncProtocolDescriptor,
  type SyncProtocolCompatibility,
} from './protocol';
export * from './forkMerge';
export * from './projection';
export * from './versionNumbering';
export * from './privateDrafts';
