import { registerPlugin } from '@capacitor/core';
import type { SqlValue } from '@tripatlas/local-data';

export interface ProbeSqlitePlugin {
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

/** 候选 B：自写薄插件的 JS 侧桥接（原生实现见 android/app/src/main/java/.../ProbeSqlitePlugin.java）。 */
export const ProbeSqlite = registerPlugin<ProbeSqlitePlugin>('ProbeSqlite');
