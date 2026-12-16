/**
 * Postgres 驱动实现（`pg` 的 `Pool` + `PoolClient`）。
 *
 * 驱动抽象层的两个实现 / 占位符的方言差异处理：
 * - 占位符统一用 `?`，在本驱动发送前翻译为 `$n`（`toPgSql`）；
 * - 事务：`BEGIN`/`COMMIT`/`ROLLBACK`，嵌套统一用 `SAVEPOINT`；
 * - 隔离级别：`SET TRANSACTION ISOLATION LEVEL`（SQLite 侧忽略该参数）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolClient } from 'pg';

import { toPgSql } from './placeholder.js';
import { splitSqlStatements } from './split.js';
import { normalizeParams, type Database, type QueryResult, type Row, type SqlParam, type TransactionOptions, type Tx } from './types.js';

/** Postgres 驱动选项。 */
export interface PostgresOptions {
  /** 连接池上限。 */
  max?: number;
  /** 是否启用 SSL。 */
  ssl?: boolean;
}

/**
 * 创建 Postgres 数据库句柄。
 *
 * @param url `postgres://` / `postgresql://` 连接串。
 * @param options 驱动选项。
 * @returns 数据库抽象。
 */
export function createPostgresDatabase(url: string, options: PostgresOptions = {}): Database {
  const pool = new Pool({
    connectionString: url,
    max: options.max ?? 10,
    ssl: options.ssl ? { rejectUnauthorized: false } : undefined,
  });

  /**
   * 事务上下文（AsyncLocalStorage）。
   *
   * 【为什么需要】事务体内如果调用的是 `Database`（而不是事务句柄 `Tx`），
   * 那条语句会从**连接池里另取一个 client** → 不在同一事务里，原子性被破坏。
   * 用 AsyncLocalStorage 绑定「当前异步上下文的事务 client」，
   * 于是事务体内的 `db.query/exec` 自动落到同一 client 上（属于该事务）。
   */
  const txContext = new AsyncLocalStorage<{ client: PoolClient }>();

  const makeTx = (client: PoolClient, depth: number): Tx => {
    const savepoint = `sp_${depth + 1}`;
    return {
      driver: 'postgres',
      query: async <T extends Row>(sql: string, params: SqlParam[] = []): Promise<QueryResult<T>> => {
        const result = await client.query(toPgSql(sql), normalizeParams(params));
        return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
      },
      exec: async (sql: string, params: SqlParam[] = []): Promise<number> => {
        const result = await client.query(toPgSql(sql), normalizeParams(params));
        return result.rowCount ?? 0;
      },
      transaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        await client.query(`SAVEPOINT ${savepoint}`);
        try {
          const out = await fn(makeTx(client, depth + 1));
          await client.query(`RELEASE ${savepoint}`);
          return out;
        } catch (error) {
          try {
            await client.query(`ROLLBACK TO ${savepoint}`);
            await client.query(`RELEASE ${savepoint}`);
          } catch {
            /* 回滚失败时保留原始异常 */
          }
          throw error;
        }
      },
      ping: async (): Promise<boolean> => {
        try {
          await client.query('SELECT 1');
          return true;
        } catch {
          return false;
        }
      },
    };
  };

  return {
    driver: 'postgres',
    query: async <T extends Row>(sql: string, params: SqlParam[] = []): Promise<QueryResult<T>> => {
      const bound = txContext.getStore()?.client;
      const result = bound
        ? await bound.query(toPgSql(sql), normalizeParams(params))
        : await pool.query(toPgSql(sql), normalizeParams(params));
      return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
    },
    exec: async (sql: string, params: SqlParam[] = []): Promise<number> => {
      const bound = txContext.getStore()?.client;
      const result = bound
        ? await bound.query(toPgSql(sql), normalizeParams(params))
        : await pool.query(toPgSql(sql), normalizeParams(params));
      return result.rowCount ?? 0;
    },
    transaction: async <T>(fn: (tx: Tx) => Promise<T>, options?: TransactionOptions): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        if (options?.isolation === 'serializable') {
          await client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
        }
        const out = await txContext.run({ client }, () => fn(makeTx(client, 0)));
        await client.query('COMMIT');
        return out;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          /* 回滚失败时保留原始异常 */
        }
        throw error;
      } finally {
        client.release();
      }
    },
    migrate: async (sql: string): Promise<void> => {
      const statements = splitSqlStatements(sql);
      const bound = txContext.getStore()?.client;
      for (const statement of statements) {
        if (bound) await bound.query(toPgSql(statement));
        else await pool.query(toPgSql(statement));
      }
    },
    ping: async (): Promise<boolean> => {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    close: async (): Promise<void> => {
      await pool.end();
    },
  };
}
