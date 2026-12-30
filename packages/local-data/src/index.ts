export type { SqliteDriver, SqliteExecResult, SqliteExecutor, SqlValue } from './driver.js';
export { getUserVersion, migrate, type Migration } from './migrations.js';
export { PROBE_MIGRATIONS } from './probeSchema.js';
export { createSqliteProbeStore } from './probeStore.js';
export { createSerialQueue, type SerialQueue } from './mutex.js';
export { runDriverContract, type DriverContractTarget } from './contract.js';
export {
  BACKUP_TABLES,
  LOCAL_MIGRATIONS,
  LOCAL_TABLES,
  LOCAL_TABLE_COLUMNS,
  RESET_TABLES,
  SYNC_TABLES,
  WORKSPACE_RECOVERY_TABLES,
} from './localSchema.js';
export {
  createSqliteWorkspaceStore,
  createSqliteWorkspaceStoreForExecutor,
  createSqliteBackupPort,
} from './workspaceStore.js';
export { recoverAttachmentRestore } from './attachmentRestore.js';
export { createSqliteWorkspaceReset, type SqliteWorkspaceReset } from './workspaceReset.js';
export { createSqliteOperatorBindingProvider, createSqliteOperatorBindingForExecutor } from './operatorBinding.js';
export { readConfirmedAnonymousMembers, recordAnonymousMemberDirectory } from './anonymousMemberDirectory.js';
export {
  createSqliteSyncedWorkspaceStore,
  type SyncedWorkspaceStoreOptions,
} from './syncedWorkspaceStore.js';
export {
  BoundSyncError,
  createSqliteBoundCommandRunner,
  type BoundCommandContext,
  type BoundCommandRunInput,
  type BoundCommandRunner,
  type BoundCommandRunnerOptions,
  type BoundOpWrite,
  type BoundResolutionInput,
  type BoundSyncErrorCode,
  type SyncAck,
  type SyncAckOutcome,
  type SyncAckResult,
  type SyncAckStatus,
} from './boundCommands.js';
export {
  applyAckInTx,
  applyAcksInTx,
  assertBoundBinding,
  dependsOnOrigin,
  ensureReplica,
  isMaintenanceActive,
  listOutbox,
  loadBaselineState,
  loadOverlayOn,
  parseOutboxEnvelope,
  persistBaselineState,
  readBinding,
  refreshConflicts,
  refreshSyncMemberLinksInTx,
  restoreMergeState,
  type BindingRow,
  type BoundBinding,
  type OverlayResult,
  type PendingOutboxRow,
} from './boundSyncState.js';
export {
  SyncCoordinatorError,
  readWireError,
  wireErrorCode,
  wireErrorPlanId,
  wireErrorReason,
  wireRetryAfterMs,
  type SyncCoordinatorErrorCode,
  type WireErrorInfo,
} from './syncErrors.js';
export {
  advancePullCursor,
  applyRemotePage,
  preApplyDedupe,
  type AdvancePullCursorInput,
  type ApplyRemotePageInput,
  type ApplyRemotePageResult,
  type PreApplyDedupeResult,
  type RemoteOpEntry,
  type RemotePullPage,
} from './remoteApply.js';
export {
  assertSnapshotShape,
  buildHydratedState,
  localAheadOfSnapshot,
  purgePlanScope,
  snapshotBootstrap,
  snapshotBootstrapInTx,
  type SnapshotAheadResult,
  type SnapshotBootstrapInput,
  type SnapshotBootstrapResult,
  type SyncSnapshotWrapper,
} from './snapshotBootstrap.js';
export {
  createSyncCoordinator,
  readSyncRuntimeState,
  updateSyncRuntimeState,
  updateSyncRuntimeStateInTx,
  type SyncCoordinator,
  type SyncCoordinatorDeps,
  type SyncPassResult,
  type SyncPullResponse,
  type SyncPushResponse,
  type SyncPushResultEntry,
  type SyncRuntimePatch,
  type SyncRuntimeState,
  type SyncRuntimeStateName,
} from './syncCoordinator.js';
export {
  exportLocalRegisters,
  LocalRegisterExportError,
  type ExportedRegister,
  type LocalBlobRef,
  type LocalRegisterExportErrorCode,
  type LocalRegisterExportResult,
} from './localRegisterExport.js';
export {
  createDefaultBoundCommands,
  createSyncPort,
  SyncPortError,
  type SyncPortDeps,
  type SyncPortErrorCode,
} from './syncPort.js';
export {
  materializePlanProjection,
  materializePlanFromState,
  type MaterializePlanOptions,
} from './projectionMaterializer.js';
export {
  MaintenanceError,
  createSqliteMaintenanceCoordinator,
  resetStaleMaintenance,
  cleanupOrphanTempFiles,
  type MaintenanceCoordinator,
  type MaintenanceErrorCode,
  type MaintenanceReason,
  type MaintenanceState,
  type InFlightSyncWork,
} from './maintenance.js';
export { createMemoryAttachmentFileStore } from './attachmentFiles.js';
export {
  collectAttachmentGarbage,
  collectAttachmentReferences,
  type AttachmentGcInput,
  type AttachmentGcReport,
  type AttachmentReferenceSet,
} from './attachmentGc.js';
export {
  createSpaceRegistry,
  SpaceRegistryError,
  type DeviceBindingRegistryPort,
  type DeviceSpaceBindingRecord,
  type DeviceSpaceRecord,
  type DeviceSpaceSummary,
  type SpaceRegistry,
} from './spaceRegistry.js';
export {
  applySharedRemotePage,
  bootstrapSharedCopy,
  hasSharedCopies,
  listSharedCopies,
  openSharedTxRuntime,
  purgeSharedCopy,
  purgeSharedCopyInTx,
  readSharedCopy,
  readSharedPlanProjection,
  readSharedSyncSummary,
  refreshSharedConflicts,
  resolveSharedConflict,
  runSharedSyncPass,
  type ApplySharedRemotePageInput,
  type ApplySharedRemotePageResult,
  type BootstrapSharedCopyInput,
  type ResolveSharedConflictInput,
  type SharedCopyRow,
  type SharedOutboxRow,
  type SharedSyncFailure,
  type SharedSyncPassDeps,
  type SharedSyncPassResult,
  type SharedSyncReadSummary,
  type SharedTxRuntime,
} from './sharedSync.js';
export {
  runPrivateDraftSyncPass,
  type PrivateDraftSyncPassDeps,
  type PrivateDraftSyncPassResult,
  type PrivateDraftSyncFailure,
} from './privateDraftSync.js';
