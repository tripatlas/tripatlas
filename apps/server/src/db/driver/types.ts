/**
 * 存储驱动抽象层的**接口定义**（驱动抽象层的接口定义）。
 *
 * 这是 Repository 层唯一允许依赖的东西 —— Repository 不得 import `sqlite.ts` / `postgres.ts`，
 * 也不得出现任何 `db.driver ===` 的方言分支（Repository 层不得出现方言分支）。
 */

/** 一行结果（统一为对象形态，抹平不同驱动的 row 形态差异）。 */
export type Row = Record<string, unknown>;

/** 查询结果。 */
export interface QueryResult<T extends Row = Row> {
  /** 结果行。 */
  rows: T[];
  /** 受影响 / 返回的行数。 */
  rowCount: number;
}

/**
 * 参数化查询的入参：只允许标量与标量数组，禁止拼接字符串。
 *
 * 说明：`boolean` 与 `Date` 会在驱动层被**归一化**为方言中立的形式
 * （boolean → 0/1 整数，Date → ISO 8601 UTC 文本），因此 Repository 可以放心使用它们。
 */
export type SqlParam = string | number | boolean | null | Uint8Array | Date;

/** 驱动标识。 */
export type DriverName = 'sqlite' | 'postgres';

/** 事务选项。 */
export interface TransactionOptions {
  /**
   * 隔离级别。
   * - SQLite 忽略该参数（其串行化语义已更强）；
   * - Postgres 下发 `SET TRANSACTION ISOLATION LEVEL`。
   */
  isolation?: 'default' | 'serializable';
  /**
   * SQLite 表重建模式（仅 SQLite 根事务使用，Postgres 忽略）。
   *
   * 置为 `true` 时，驱动在事务外临时关闭 `PRAGMA foreign_keys`，
   * 在事务内执行重建并在提交前执行 `PRAGMA foreign_key_check`，
   * 任何外键违规都会回滚整个事务；结束后恢复外键约束。
   * 迁移执行器用它安全地执行 SQLite 的「建新表 → 拷贝 → 删旧表 → 改名」流程。
   */
  sqliteTableRebuild?: boolean;
}

/** 统一数据库抽象。 */
export interface Database {
  /** 驱动标识，用于日志与健康检查。 */
  readonly driver: DriverName;

  /** 执行查询并返回行。 */
  query<T extends Row = Row>(sql: string, params?: SqlParam[]): Promise<QueryResult<T>>;

  /** 执行不返回行的语句（INSERT / UPDATE / DELETE / DDL），返回受影响行数。 */
  exec(sql: string, params?: SqlParam[]): Promise<number>;

  /**
   * 事务。
   *
   * - SQLite：`BEGIN IMMEDIATE` + 应用层串行队列（单容器形态下的 SQLite 并发缓解 SL-1c）；
   * - Postgres：Pool client + `BEGIN`/`COMMIT`/`ROLLBACK`；
   * - 嵌套调用：两者统一用 `SAVEPOINT`（事务语义统一）。
   */
  transaction<T>(fn: (tx: Tx) => Promise<T>, options?: TransactionOptions): Promise<T>;

  /** 执行一段迁移脚本（内部按 `;` 切分语句）。 */
  migrate(sql: string): Promise<void>;

  /** 健康检查：能否执行 `SELECT 1`。 */
  ping(): Promise<boolean>;

  /** 关闭连接池（优雅停机时调用）。 */
  close(): Promise<void>;
}

/** 事务上下文；接口与 Database 相同，语义上绑定到单一连接 / client。 */
export type Tx = Omit<Database, 'transaction' | 'migrate' | 'close'> & {
  /** 嵌套事务 → SAVEPOINT。 */
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
};

/**
 * 参数归一化：把 `boolean` / `Date` / `undefined` 转成两种驱动都接受的标量。
 *
 * 归一化后：
 * - `boolean` → `0` / `1`（与 Repository 层的方言禁令「布尔值统一存 0/1」一致）；
 * - `Date` → ISO 8601 UTC 字符串（与 Repository 层的方言禁令「时间统一存 ISO 8601 UTC 文本」一致）。
 */
export function normalizeParams(params: readonly SqlParam[]): Array<string | number | null | Uint8Array> {
  return params.map((param) => {
    if (param === null) return null;
    if (typeof param === 'boolean') return param ? 1 : 0;
    if (param instanceof Date) return param.toISOString();
    if (param instanceof Uint8Array) return param;
    if (typeof param === 'number') {
      if (!Number.isFinite(param)) throw new TypeError('SQL 参数不支持 NaN / Infinity');
      return param;
    }
    return param;
  });
}
