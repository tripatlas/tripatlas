import type {
  SqliteDriver,
  SqliteExecResult,
  SqliteExecutor,
  SqlValue,
} from '@tripatlas/local-data';
import { createSerialQueue } from '@tripatlas/local-data';

import { NativeSqlite } from './nativeBridge.js';

async function execOn(
  name: string,
  sql: string,
  params?: readonly SqlValue[],
): Promise<SqliteExecResult> {
  const result = await NativeSqlite.execute({ name, sql, params: params ? [...params] : [] });
  return { changes: result.changes ?? 0, lastInsertRowid: result.lastInsertRowid };
}

async function queryOn<T extends Record<string, unknown>>(
  name: string,
  sql: string,
  params?: readonly SqlValue[],
): Promise<T[]> {
  const result = await NativeSqlite.query({ name, sql, params: params ? [...params] : [] });
  return (result.rows ?? []).map((row) => ({ ...row }) as T);
}

/** 原生 SQLite 驱动（直接调用 Android 系统 SQLiteDatabase 的薄桥接）。 */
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
      await NativeSqlite.open({ name });
      opened = true;
    },
    async close() {
      if (!opened) return;
      await NativeSqlite.close({ name });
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
