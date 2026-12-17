/**
 * 迁移执行器（迁移脚本的双库同源约定）。
 *
 * 规则：
 * 1. 文件命名 `NNN_name.sql`，按**文件名**升序执行；
 * 2. **同一套 `.sql` 在 SQLite 与 Postgres 上执行** —— 方言差异通过
 * `NNN_name.pg.sql` / `NNN_name.sqlite.sql` 表达：
 * - 存在同基名的通用文件时，driver 专属文件**覆盖**通用文件；
 * - 没有同基名通用文件时，driver 专属文件作为该驱动专属增量执行；
 * **每个 driver 最多命中一个同基名文件**；
 * 3. 幂等：DDL 使用 `IF NOT EXISTS` / `IF EXISTS`；数据回填用 `WHERE ... IS NULL` 保护；
 * 同时用「迁移版本表」保证每个文件只执行一次 —— 这是 `ALTER TABLE ... ADD COLUMN`
 * 在 SQLite 上保持幂等的唯一正确手段（SQLite 不支持 `ADD COLUMN IF NOT EXISTS`）；
 * 4. 迁移失败 → 调用方必须启动失败（容器启动失败并回滚到上一版本镜像）。
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256 } from '../lib/crypto.js';
import { nowIso } from '../lib/ids.js';
import type { Database, DriverName } from './driver/types.js';

/** 迁移脚本目录（相对本文件；构建后按入口分别为 `dist/migrations` 或 `dist/db/migrations`）。 */
export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

/** 迁移版本表。 */
const VERSION_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  checksum   TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

/** 迁移状态。 */
export interface MigrationStatus {
  /** 已应用的迁移文件（版本号列表）。 */
  applied: string[];
  /** 当前 driver 期望的迁移文件（版本号列表）。 */
  expected: string[];
  /** 尚未应用的迁移文件。 */
  pending: string[];
  /** 是否「迁移已完成」。 */
  ready: boolean;
}

/**
 * 按 driver 选出实际要执行的迁移文件（迁移脚本的双库同源约定 的分叉约定）。
 *
 * @param files 目录下的全部 `.sql` 文件名（任意顺序）。
 * @param driver 目标驱动。
 * @returns 选中的文件名列表（按文件名升序）。
 */
export function selectMigrationFiles(files: readonly string[], driver: DriverName): string[] {
  const byBase = new Map<string, string>();

  for (const file of [...files].sort()) {
    if (!file.endsWith('.sql')) continue;
    const base = file.replace(/\.(pg|sqlite)\.sql$/, '.sql');
    const isOverride = /\.(pg|sqlite)\.sql$/.test(file);
    if (isOverride) {
      const tag = file.endsWith('.pg.sql') ? 'postgres' : 'sqlite';
      if (tag !== driver) continue;
      byBase.set(base, file);
      continue;
    }
    if (!byBase.has(base)) byBase.set(base, file);
  }

  return [...byBase.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, file]) => file);
}

/** 读取目录下的 `.sql` 文件名。 */
export async function listMigrationFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries.filter((entry) => entry.endsWith('.sql'));
}

/** 确保迁移版本表存在。 */
export async function ensureVersionTable(db: Database): Promise<void> {
  await db.exec(VERSION_TABLE);
}

/**
 * 执行全部迁移。
 *
 * @param db 数据库句柄。
 * @param dir 迁移目录。
 * @returns 本次实际执行的迁移文件名列表。
 */
export async function runMigrations(db: Database, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  await ensureVersionTable(db);

  const files = await listMigrationFiles(dir);
  const selected = selectMigrationFiles(files, db.driver);

  const { rows } = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(rows.map((row) => row.version));

  const applied: string[] = [];
  for (const file of selected) {
    if (done.has(file)) continue;
    const sql = await readFile(join(dir, file), 'utf8');
    await db.migrate(sql);
    await db.exec('INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)', [
      file,
      sha256(sql),
      nowIso(),
    ]);
    applied.push(file);
  }
  return applied;
}

/**
 * 查询迁移状态（供 `/readyz` 使用）。
 *
 * @param db 数据库句柄。
 * @param dir 迁移目录。
 * @returns 迁移状态。
 */
export async function getMigrationStatus(db: Database, dir: string = MIGRATIONS_DIR): Promise<MigrationStatus> {
  const files = await listMigrationFiles(dir);
  const expected = selectMigrationFiles(files, db.driver);

  let applied: string[] = [];
  try {
    const { rows } = await db.query<{ version: string }>('SELECT version FROM schema_migrations');
    applied = rows.map((row) => row.version);
  } catch {
    applied = [];
  }

  const done = new Set(applied);
  const pending = expected.filter((file) => !done.has(file));
  return { applied, expected, pending, ready: pending.length === 0 };
}

/** 迁移目录是否存在（预留：供 CLI 做前置检查，当前 CLI 未调用）。 */
export function migrationsDirExists(dir: string = MIGRATIONS_DIR): boolean {
  return existsSync(dir);
}
