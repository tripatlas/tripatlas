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
} from './localSchema.js';
export { createSqliteWorkspaceStore, createSqliteBackupPort } from './workspaceStore.js';
export { createSqliteOperatorBindingProvider } from './operatorBinding.js';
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
  scanLegacyAttachmentHashes,
  type LegacyAttachmentHashScanResult,
  type LegacyAttachmentIssue,
  type LegacyBlobWriter,
} from './blobMigration.js';
