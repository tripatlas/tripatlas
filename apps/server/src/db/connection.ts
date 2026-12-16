/**
 * 连接工厂 —— **整个服务端唯一的环境分支点**（部署形态的唯一切换点 / 驱动抽象层收敛方言分支）。
 *
 * ```ts
 * export function createDatabase(url: string = process.env.DATABASE_URL!): Database {
 * if (url.startsWith('file:')) return createSqliteDatabase(url);
 * if (url.startsWith('postgres:') || url.startsWith('postgresql:')) return createPostgresDatabase(url);
 * throw new Error(...);
 * }
 * ```
 *
 * 其余代码（Repository、业务模块、迁移脚本）只见 `Database` 接口，
 * 因此「部署形态在 compose 层切换而服务端零改动」成立。
 */
import { createPostgresDatabase } from './driver/postgres.js';
import { createSqliteDatabase } from './driver/sqlite.js';
import type { Database } from './driver/types.js';

/**
 * 按连接串 scheme 创建数据库句柄。
 *
 * @param url `file:`（SQLite）或 `postgres:` / `postgresql:`（Postgres）。
 * @param options 驱动可选参数。
 * @returns 数据库抽象。
 * @throws Error 当 scheme 不受支持时。
 */
export function createDatabase(
  url: string = process.env.DATABASE_URL ?? '',
  options: { max?: number; ssl?: boolean; busyTimeoutMs?: number } = {},
): Database {
  if (url.startsWith('file:')) {
    return createSqliteDatabase(url, { busyTimeoutMs: options.busyTimeoutMs });
  }
  if (url.startsWith('postgres:') || url.startsWith('postgresql:')) {
    return createPostgresDatabase(url, { max: options.max, ssl: options.ssl });
  }
  throw new Error(`不支持的 DATABASE_URL scheme：${url.slice(0, 12)}…`);
}
