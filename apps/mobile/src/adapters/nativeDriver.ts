import type {
  SqliteDriver,
  SqliteExecResult,
  SqliteExecutor,
  SqlValue,
} from '@tripatlas/local-data';
import { createSerialQueue } from '@tripatlas/local-data';

import { ProbeSqlite } from './nativeBridge.js';

async function execOn(
  name: string,
  sql: string,
  params?: readonly SqlValue[],
): Promise<SqliteExecResult> {
  const result = await ProbeSqlite.execute({ name, sql, params: params ? [...params] : [] });
  return { changes: result.changes ?? 0, lastInsertRowid: result.lastInsertRowid };
}

async function queryOn<T extends Record<string, unknown>>(
  name: string,
  sql: string,
  params?: readonly SqlValue[],
): Promise<T[]> {
  const result = await ProbeSqlite.query({ name, sql, params: params ? [...params] : [] });
  return (result.rows ?? []).map((row) => ({ ...row }) as T);
}

/** 候选 B 的驱动：直接包装 Android 系统 SQLiteDatabase 的薄插件。 */
export function createNativeSqliteDriver(name: string): SqliteDriver {
  let opened = false;
  const queue = createSerialQueue();

  function requireOpen(): void {
    if (!opened) throw new Error('原生 SQLite 驱动尚未打开');
  }

  return {
    kind: 'native-sqlite',
    async open() {
      if (opened) return;
      await ProbeSqlite.open({ name });
      opened = true;
    },
    async close() {
      if (!opened) return;
      await ProbeSqlite.close({ name });
      opened = false;
    },
    execute(sql, params) {
      return queue.run(async () => {
        requireOpen();
        return execOn(name, sql, params);
      });
    },
    query(sql, params) {
      return queue.run(async () => {
        requireOpen();
        return queryOn(name, sql, params);
      });
    },
    transaction<T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
      return queue.run(async () => {
        requireOpen();
        const tx: SqliteExecutor = {
          execute: (sql, params) => execOn(name, sql, params),
          query: (sql, params) => queryOn(name, sql, params),
        };
        await execOn(name, 'BEGIN IMMEDIATE');
        try {
          const result = await work(tx);
          await execOn(name, 'COMMIT');
          return result;
        } catch (error) {
          try {
            await execOn(name, 'ROLLBACK');
          } catch {
            // 保持原始错误抛出。
          }
          throw error;
        }
      });
    },
    async version() {
      const rows = await queryOn<{ v: string }>(name, 'SELECT sqlite_version() AS v');
      return String(rows[0]?.v ?? 'unknown');
    },
  };
}
