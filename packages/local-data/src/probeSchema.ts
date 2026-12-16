import type { Migration } from './migrations.js';

/** 启动诊断探针表；独立于业务工作空间数据库。 */
export const PROBE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'probe_records',
    statements: [
      'CREATE TABLE IF NOT EXISTS probe_records (id TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS idx_probe_records_created_at ON probe_records (created_at)',
    ],
  },
];
