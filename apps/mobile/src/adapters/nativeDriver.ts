import type {
  SqliteDriver,
  SqliteExecResult,
  SqliteExecutor,
  SqlValue,
} from '@tripatlas/local-data';
import { createSerialQueue } from '@tripatlas/local-data';

import { NativeSqlite, type NativeSqlitePlugin } from './nativeBridge.js';

type NativeSqliteTransport = Pick<NativeSqlitePlugin, 'open' | 'close' | 'execute' | 'query'>;

async function execOn(
  bridge: NativeSqliteTransport,
  name: string,
  sql: string,
  params?: readonly SqlValue[],
): Promise<SqliteExecResult> {
  const result = await bridge.execute({ name, sql, params: params ? [...params] : [] });
  return { changes: result.changes ?? 0, lastInsertRowid: result.lastInsertRowid };
}

async function queryOn<T extends Record<string, unknown>>(
  bridge: NativeSqliteTransport,
  name: string,
  sql: string,
  params?: readonly SqlValue[],
): Promise<T[]> {
  const result = await bridge.query({ name, sql, params: params ? [...params] : [] });
  return (result.rows ?? []).map((row) => ({ ...row }) as T);
}

/** 原生 SQLite 驱动（直接调用平台系统 SQLite 接口的薄桥接，Android/iOS 共用 JS 侧契约）。 */
export function createNativeSqliteDriver(
  name: string,
  bridge: NativeSqliteTransport = NativeSqlite,
): SqliteDriver {
  let opened = false;
  const queue = createSerialQueue();

  function requireOpen(): void {
    if (!opened) throw new Error('原生 SQLite 驱动尚未打开');
  }

  return {
    kind: 'native-sqlite',
    async open() {
      if (opened) return;
      await bridge.open({ name });
      opened = true;
    },
    async close() {
      if (!opened) return;
      await bridge.close({ name });
      opened = false;
    },
    execute(sql, params) {
      return queue.run(async () => {
        requireOpen();
        return execOn(bridge, name, sql, params);
      });
    },
    query(sql, params) {
      return queue.run(async () => {
        requireOpen();
        return queryOn(bridge, name, sql, params);
      });
    },
    transaction<T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
      return queue.run(async () => {
        requireOpen();
        const tx: SqliteExecutor = {
          execute: (sql, params) => execOn(bridge, name, sql, params),
          query: (sql, params) => queryOn(bridge, name, sql, params),
        };
        await execOn(bridge, name, 'BEGIN IMMEDIATE');
        try {
          const result = await work(tx);
          await execOn(bridge, name, 'COMMIT');
          return result;
        } catch (error) {
          try {
            await execOn(bridge, name, 'ROLLBACK');
          } catch {
            // 保持原始错误抛出。
          }
          throw error;
        }
      });
    },
    async version() {
      const rows = await queryOn(bridge, name, 'SELECT sqlite_version() AS v');
      return String(rows[0]?.v ?? 'unknown');
    },
  };
}
