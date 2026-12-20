export type SqlValue = string | number | null;

export interface SqliteExecResult {
  readonly changes: number;
  readonly lastInsertRowid?: number;
}

export interface SqliteExecutor {
  /** 执行单条写/DDL/PRAGMA 语句；带参数时按位置绑定 `?`。 */
  execute(sql: string, params?: readonly SqlValue[]): Promise<SqliteExecResult>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlValue[],
  ): Promise<T[]>;
}

/**
 * 本地 SQLite 驱动端口。
 * 领域层与仓储只依赖这个接口；移动端（Android/iOS）可以接社区插件或原生插件，Node 用内置 node:sqlite 跑契约测试。
 */
export interface SqliteDriver extends SqliteExecutor {
  readonly kind: string;
  open(): Promise<void>;
  close(): Promise<void>;
  /** 串行事务：回调抛错必须回滚；事务回调内只使用传入的 tx，不要重入 driver。 */
  transaction<T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T>;
  /** 底层 SQLite 引擎版本（`SELECT sqlite_version()`）。 */
  version(): Promise<string>;
}
