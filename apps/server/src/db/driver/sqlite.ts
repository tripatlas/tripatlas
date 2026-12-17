/**
 * SQLite 驱动实现（`node:sqlite` 的 `DatabaseSync`）。
 *
 * 单容器形态下的 SQLite 并发缓解 要求的并发缓解全部集中在这里：
 * - **SL-1a** `PRAGMA journal_mode = WAL` —— 读写不互斥；
 * - **SL-1b** `PRAGMA busy_timeout` —— 写锁冲突时等待重试而不是立即报 `SQLITE_BUSY`；
 * - **SL-1c** 应用层**写事务串行化** —— 所有语句经一个串行队列执行，同一时刻仅一条语句 / 一个事务在途；
 * 事务内再叠加 `BEGIN IMMEDIATE`（避免写锁升级死锁）与 `SAVEPOINT`（嵌套事务）。
 *
 * 边界（诚实声明）：串行化范围是**单进程内**。单容器形态下服务端只有 1 个进程，
 * 因此串行化即全局串行化；切 `postgres` profile 后由连接池承担并发，**无需改这一层**。
 */
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { splitSqlStatements } from './split.js';
import { normalizeParams, type Database, type QueryResult, type Row, type SqlParam, type TransactionOptions, type Tx } from './types.js';

/**
 * `node:sqlite` 的加载方式。
 *
 * 【为什么不用静态 import】`node:sqlite` 在 Node ≥ 22.5 是**实验性**内置模块，
 * 未登记在 `module.builtinModules` 里 —— 打包器 / 测试运行器会把它当成普通裸包解析并失败
 * （"Failed to load url sqlite"）。改用 `createRequire` 在**运行时**加载，
 * 既绕开静态分析，又保持生产代码零依赖。
 */
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');

/** SQLite 驱动选项。 */
export interface SqliteOptions {
  /** 写锁等待时长（毫秒），默认 5000。 */
  busyTimeoutMs?: number;
}

/**
 * 创建 SQLite 数据库句柄。
 *
 * @param url `file:` 连接串，如 `file:./data/trip.db` 或 `file:/app/data/trip.db`。
 * @param options 驱动选项。
 * @returns 数据库抽象。
 */
export function createSqliteDatabase(url: string, options: SqliteOptions = {}): Database {
  const file = url.replace(/^file:/, '');
  if (file !== ':memory:' && !file.startsWith(':')) {
    mkdirSync(dirname(file), { recursive: true });
  }

  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  const raw = new DatabaseSync(file);

  // ── SL-1a / SL-1b / 外键约束 ────────────────────────────────
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

  // ── SL-1c：应用层串行队列 ─────────────────────────────────
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  /**
   * 事务上下文（AsyncLocalStorage）。
   *
   * 【为什么需要】事务体内如果调用的是 `Database`（而不是事务句柄 `Tx`），
   * 那条语句会排进串行队列 —— 而串行槽位正被当前事务占着 → **死锁**。
   * 用 AsyncLocalStorage 标记「当前异步上下文处于某个事务内」，
   * 于是事务体内的 `db.query/exec` **直接在同一连接上执行**（即属于该事务），
   * 事务外的调用仍然走串行队列。
   *
   * 同时保存当前事务句柄 `tx`：事务体内再调用根 `db.transaction(...)`
   * （例如服务/仓储通过根句柄重入）时，直接委托给 `tx.transaction` 走 SAVEPOINT，
   * 而不是再次向串行队列申请槽位导致死锁。
   *
   * 【为什么安全】SQLite 只有一个连接，且串行队列保证同一时刻只有一条语句在途；
   * 事务期间串行槽位被占，其它请求的语句只能排队，不会与事务交错。
   */
  const txContext = new AsyncLocalStorage<{ tx: Tx }>();

  /** 直接执行（在事务体内使用 —— 事务已持有串行槽位，无需再次排队）。 */
  const runQuery = <T extends Row>(sql: string, params: SqlParam[]): QueryResult<T> => {
    const stmt = raw.prepare(sql);
    const rows = stmt.all(...normalizeParams(params)) as T[];
    return { rows, rowCount: rows.length };
  };

  const runExec = (sql: string, params: SqlParam[]): number => {
    const stmt = raw.prepare(sql);
    const result = stmt.run(...normalizeParams(params));
    return Number(result.changes ?? 0);
  };

  /** 构造绑定到当前连接的事务上下文。 */
  const makeTx = (depth: number): Tx => {
    const tx: Tx = {
      driver: 'sqlite',
      query: async <T extends Row>(sql: string, params: SqlParam[] = []): Promise<QueryResult<T>> =>
        runQuery<T>(sql, params),
      exec: async (sql: string, params: SqlParam[] = []): Promise<number> => runExec(sql, params),
      transaction: async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
        const savepoint = `sp_${depth + 1}`;
        await raw.exec(`SAVEPOINT ${savepoint}`);
        const child = makeTx(depth + 1);
        try {
          const out = await txContext.run({ tx: child }, () => fn(child));
          await raw.exec(`RELEASE ${savepoint}`);
          return out;
        } catch (error) {
          try {
            await raw.exec(`ROLLBACK TO ${savepoint}`);
            await raw.exec(`RELEASE ${savepoint}`);
          } catch {
            /* 回滚失败时保留原始异常 */
          }
          throw error;
        }
      },
      ping: async (): Promise<boolean> => {
        try {
          raw.prepare('SELECT 1').get();
          return true;
        } catch {
          return false;
        }
      },
    };
    return tx;
  };

  return {
    driver: 'sqlite',
    query: async <T extends Row>(sql: string, params: SqlParam[] = []): Promise<QueryResult<T>> => {
      if (txContext.getStore()) return runQuery<T>(sql, params);
      return serial(() => runQuery<T>(sql, params));
    },
    exec: async (sql: string, params: SqlParam[] = []): Promise<number> => {
      if (txContext.getStore()) return runExec(sql, params);
      return serial(() => runExec(sql, params));
    },
    transaction: async <T>(fn: (tx: Tx) => Promise<T>, options?: TransactionOptions): Promise<T> => {
      // 已在事务上下文中：重入根句柄时走 SAVEPOINT，绝不能再次排串行队列（会死锁）。
      const active = txContext.getStore();
      if (active) return active.tx.transaction(fn);

      return serial(async () => {
        const tableRebuild = options?.sqliteTableRebuild === true;
        if (tableRebuild) {
          // PRAGMA foreign_keys 只能在事务外切换；提交前用 foreign_key_check 兜底。
          await raw.exec('PRAGMA foreign_keys = OFF');
        }
        try {
          await raw.exec('BEGIN IMMEDIATE');
          try {
            const tx = makeTx(0);
            const out = await txContext.run({ tx }, () => fn(tx));
            if (tableRebuild) {
              const violations = raw.prepare('PRAGMA foreign_key_check').all() as Array<Record<string, unknown>>;
              if (violations.length > 0) {
                const first = violations[0] ?? {};
                throw new Error(
                  `SQLite 表重建后外键校验失败：table=${String(first['table'] ?? '?')} rowid=${String(first['rowid'] ?? '?')}`,
                );
              }
            }
            await raw.exec('COMMIT');
            return out;
          } catch (error) {
            try {
              await raw.exec('ROLLBACK');
            } catch {
              /* 回滚失败时保留原始异常 */
            }
            throw error;
          }
        } finally {
          if (tableRebuild) {
            try {
              await raw.exec('PRAGMA foreign_keys = ON');
            } catch {
              /* 恢复外键失败不覆盖原始结果 */
            }
          }
        }
      });
    },
    migrate: async (sql: string): Promise<void> => {
      const statements = splitSqlStatements(sql);
      await serial(async () => {
        for (const statement of statements) {
          raw.exec(statement);
        }
      });
    },
    ping: async (): Promise<boolean> => {
      try {
        raw.prepare('SELECT 1').get();
        return true;
      } catch {
        return false;
      }
    },
    close: async (): Promise<void> => {
      try {
        raw.close();
      } catch {
        /* 关闭失败不影响退出流程 */
      }
    },
  };
}
