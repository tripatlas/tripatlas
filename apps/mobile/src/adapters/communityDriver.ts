import {
  CapacitorSQLite,
  SQLiteConnection,
  type SQLiteDBConnection,
} from '@capacitor-community/sqlite';
import type {
  SqliteDriver,
  SqliteExecResult,
  SqliteExecutor,
  SqlValue,
} from '@tripatlas/local-data';
import { createSerialQueue } from '@tripatlas/local-data';

async function execOn(
  db: SQLiteDBConnection,
  sql: string,
  params?: readonly SqlValue[],
): Promise<SqliteExecResult> {
  if (params && params.length > 0) {
    const result = await db.run(sql, [...params], false);
    return { changes: result.changes?.changes ?? 0, lastInsertRowid: result.changes?.lastId };
  }
  const result = await db.execute(sql, false);
  return { changes: result.changes?.changes ?? 0, lastInsertRowid: result.changes?.lastId };
}

async function queryOn<T extends Record<string, unknown>>(
  db: SQLiteDBConnection,
  sql: string,
  params?: readonly SqlValue[],
): Promise<T[]> {
  const result = await db.query(sql, params ? [...params] : []);
  return (result.values ?? []).map((row) => ({ ...(row as Record<string, unknown>) }) as T);
}

export interface CommunitySqliteConnection {
  checkConnectionsConsistency(): Promise<{ result?: boolean }>;
  closeAllConnections(): Promise<void>;
  createConnection(
    database: string,
    encrypted: boolean,
    mode: string,
    version: number,
    readonly: boolean,
  ): Promise<SQLiteDBConnection>;
  closeConnection(database: string, readonly: boolean): Promise<void>;
}

/** 社区 SQLite 驱动（@capacitor-community/sqlite 9.0.0，支持 SQLCipher）。 */
export function createCommunitySqliteDriver(
  database: string,
  connection: CommunitySqliteConnection = new SQLiteConnection(CapacitorSQLite),
): SqliteDriver {
  let db: SQLiteDBConnection | null = null;
  const queue = createSerialQueue();

  function requireDb(): SQLiteDBConnection {
    if (!db) throw new Error('社区 SQLite 驱动尚未打开');
    return db;
  }

  return {
    kind: 'community-sqlite',
    async open() {
      if (db) return;
      const consistent = await connection.checkConnectionsConsistency();
      if (!consistent.result) {
        await connection.closeAllConnections();
      }
      const conn = await connection.createConnection(database, false, 'no-encryption', 1, false);
      await conn.open();
      db = conn;
    },
    async close() {
      if (!db) return;
      await db.close();
      await connection.closeConnection(database, false);
      db = null;
    },
    execute(sql, params) {
      return queue.run(async () => execOn(requireDb(), sql, params));
    },
    query(sql, params) {
      return queue.run(async () => queryOn(requireDb(), sql, params));
    },
    transaction<T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
      return queue.run(async () => {
        const conn = requireDb();
        await conn.beginTransaction();
        const tx: SqliteExecutor = {
          execute: (sql, params) => execOn(conn, sql, params),
          query: (sql, params) => queryOn(conn, sql, params),
        };
        try {
          const result = await work(tx);
          await conn.commitTransaction();
          return result;
        } catch (error) {
          try {
            await conn.rollbackTransaction();
          } catch {
            // 保持原始错误抛出。
          }
          throw error;
        }
      });
    },
    async version() {
      const rows = await queue.run(async () =>
        queryOn<{ v: string }>(requireDb(), 'SELECT sqlite_version() AS v'),
      );
      return String(rows[0]?.v ?? 'unknown');
    },
  };
}
