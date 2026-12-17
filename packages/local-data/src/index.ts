export type { SqliteDriver, SqliteExecResult, SqliteExecutor, SqlValue } from './driver.js';
export { getUserVersion, migrate, type Migration } from './migrations.js';
export { PROBE_MIGRATIONS } from './probeSchema.js';
export { createSqliteProbeStore } from './probeStore.js';
export { createSerialQueue, type SerialQueue } from './mutex.js';
export { runDriverContract, type DriverContractTarget } from './contract.js';
export { LOCAL_MIGRATIONS, LOCAL_TABLES, LOCAL_TABLE_COLUMNS } from './localSchema.js';
export { createSqliteWorkspaceStore, createSqliteBackupPort } from './workspaceStore.js';
export { createMemoryAttachmentFileStore } from './attachmentFiles.js';
export {
  scanLegacyAttachmentHashes,
  type LegacyAttachmentHashScanResult,
  type LegacyAttachmentIssue,
  type LegacyBlobWriter,
} from './blobMigration.js';
