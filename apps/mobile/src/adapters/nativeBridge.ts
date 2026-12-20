import { registerPlugin } from '@capacitor/core';
import type { SqlValue } from '@tripatlas/local-data';

export interface NativeSqlitePlugin {
  open(options: { name: string }): Promise<void>;
  close(options: { name: string }): Promise<void>;
  execute(options: {
    name: string;
    sql: string;
    params?: SqlValue[];
  }): Promise<{ changes: number; lastInsertRowid?: number }>;
  query(options: {
    name: string;
    sql: string;
    params?: SqlValue[];
  }): Promise<{ rows: Record<string, unknown>[] }>;
  databasePath(options: { name: string }): Promise<{ path: string }>;
  /** 迁移前备份目录：应用私有 `no_backup/triatlas`（不进入系统备份 / 设备迁移）。 */
  noBackupDir(): Promise<{ path: string }>;
  /** 清理 no_backup 目录下指定前缀的旧迁移备份，仅保留最近 keep 份。 */
  pruneBackupFiles(options: { prefix: string; keep?: number }): Promise<{ deleted: number }>;
  remove(options: { name: string }): Promise<void>;
}

/** 原生 SQLite 桥接的 JS 侧入口（Android 实现见 android/app/src/main/java/.../TriAtlasSqlitePlugin.java，iOS 实现见 apps/ios/App/Plugins/TriAtlasSqlitePlugin.swift）。 */
export const NativeSqlite = registerPlugin<NativeSqlitePlugin>('TriAtlasSqlite');
