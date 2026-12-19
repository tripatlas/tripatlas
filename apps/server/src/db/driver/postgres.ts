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

/** Postgres TLS 选项：启用 SSL 时始终校验服务端证书（自签 CA 通过 NODE_EXTRA_CA_CERTS 配置）。 */
export function postgresSslConfig(ssl: boolean | undefined): { rejectUnauthorized: true } | undefined {
  return ssl ? { rejectUnauthorized: true } : undefined;
}

/** Postgres 序列化失败 / 死锁的默认最大尝试次数（含首次）。 */
const PG_TRANSACTION_MAX_ATTEMPTS = 3;

/**
 * 判断错误是否为可重试的事务冲突（序列化失败 / 死锁）。
 *
 * SQLSTATE `40001` = serialization_failure，`40P01` = deadlock_detected。
 * 两者都要求调用方回滚整个事务后重试，而不是把半途状态暴露给上层。
 */
export function isRetryablePostgresTransactionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === '40001' || code === '40P01';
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
    ssl: postgresSslConfig(options.ssl),
  });

  /**
   * 事务上下文（AsyncLocalStorage）。
   *
   * 【为什么需要】事务体内如果调用的是 `Database`（而不是事务句柄 `Tx`），
   * 那条语句会从**连接池里另取一个 client** → 不在同一事务里，原子性被破坏。
   * 用 AsyncLocalStorage 绑定「当前异步上下文的事务 client」，
   * 于是事务体内的 `db.query/exec` 自动落到同一 client 上（属于该事务）。
   */
  const txContext = new AsyncLocalStorage<{ client: PoolClient; tx: Tx }>();

  const makeTx = (client: PoolClient, depth: number): Tx => {
    const tx: Tx = {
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
        const savepoint = `sp_${depth + 1}`;
        await client.query(`SAVEPOINT ${savepoint}`);
        const child = makeTx(client, depth + 1);
        try {
          const out = await txContext.run({ client, tx: child }, () => fn(child));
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
    return tx;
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
      // 已在事务上下文中：重入根句柄走 SAVEPOINT，绝不能另取连接（会破坏原子性）。
      const active = txContext.getStore();
      if (active) return active.tx.transaction(fn);

      for (let attempt = 1; ; attempt += 1) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          if (options?.isolation === 'serializable') {
            await client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
          }
          const tx = makeTx(client, 0);
          const out = await txContext.run({ client, tx }, () => fn(tx));
          await client.query('COMMIT');
          client.release();
          return out;
        } catch (error) {
          try {
            await client.query('ROLLBACK');
          } catch {
            /* 回滚失败时保留原始异常 */
          }
          client.release();
          if (attempt < PG_TRANSACTION_MAX_ATTEMPTS && isRetryablePostgresTransactionError(error)) {
            continue;
          }
          throw error;
        }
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
