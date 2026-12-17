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
  remove(options: { name: string }): Promise<void>;
}

/** 原生 SQLite 桥接的 JS 侧入口（原生实现见 android/app/src/main/java/.../TriAtlasSqlitePlugin.java）。 */
export const NativeSqlite = registerPlugin<NativeSqlitePlugin>('TriAtlasSqlite');
