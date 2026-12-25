/**
 * 迁移执行器：双库同源约定与失败回滚。
 *
 * 规则：
 * 1. 文件命名 `NNN_name.sql`，按**文件名**升序执行；当前通用结构基线为 `001_init.sql`；
 * 2. **同一套 `.sql` 在 SQLite 与 PostgreSQL 上执行** —— 方言差异通过
 * `NNN_name.pg.sql` / `NNN_name.sqlite.sql` 表达：
 * - 存在同基名的通用文件时，driver 专属文件**覆盖**通用文件；
 * - 没有同基名通用文件时，driver 专属文件作为该驱动专属增量执行；
 * **每个 driver 最多命中一个同基名文件**；
 * 3. 结构基线使用 `IF NOT EXISTS` 保证幂等；
 * 4. **每个迁移文件在单个事务内原子执行**：DDL + 版本记录一起提交或一起回滚；
 * - PostgreSQL：事务内先取 `pg_advisory_xact_lock`，多实例并发迁移时串行化，
 *   拿到锁后重查版本表，已应用的迁移直接跳过；
 * - SQLite：使用驱动的表重建模式（事务外暂关外键、提交前 `foreign_key_check`），
 *   并在 `BEGIN IMMEDIATE` 下重查版本表；
 * 5. **校验已应用迁移的校验和**：文件内容被改动 → 校验和失配 → 拒绝启动并记录维护状态；
 * 6. **失败显式落状态**：迁移失败回滚当前文件事务，同时把失败版本/原因写入
 * `schema_migration_state`，`/readyz` 据此返回未就绪；下次成功执行后清除。
 * 7. 迁移失败 → 调用方必须启动失败（容器启动失败并回滚到上一版本镜像）。
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256 } from '../lib/crypto.js';
import { nowIso } from '../lib/ids.js';
import { splitSqlStatements } from './driver/split.js';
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

/** 迁移维护状态表（单行，id 固定为 1）。 */
const STATE_TABLE = `
CREATE TABLE IF NOT EXISTS schema_migration_state (
  id         INTEGER PRIMARY KEY,
  status     TEXT NOT NULL,
  version    TEXT,
  error      TEXT,
  updated_at TEXT NOT NULL
)`;

/**
 * 合并迁移兼容映射：历史数据库按拆分文件名记录过 003~006 已应用，
 * 随后这些文件合并为 `003_schema_extensions.sql`。当旧拆分版本全部已应用时，
 * 视为合并文件已应用并补记版本行，避免重复执行 ALTER TABLE / CREATE TABLE 失败。
 */
const LEGACY_MERGED_MIGRATIONS: Readonly<Record<string, readonly string[]>> = {
  '003_schema_extensions.sql': [
    '003_platform_ai_geocode.sql',
    '004_registration_access.sql',
    '005_private_drafts.sql',
    '006_archive_metadata.sql',
  ],
};

/** Postgres 事务级 advisory lock 的 (namespace, key)，避开其他锁的命名空间。 */
const PG_MIGRATION_LOCK_NAMESPACE = 20261217;
const PG_MIGRATION_LOCK_KEY = 3576524;

/** 迁移失败时的显式状态（供 `/readyz` 与运维排障读取）。 */
export interface MigrationFailureState {
  version: string | null;
  message: string;
  failedAt: string;
}

/** 迁移状态。 */
export interface MigrationStatus {
  /** 已应用的迁移文件（版本号列表）。 */
  applied: string[];
  /** 当前 driver 期望的迁移文件（版本号列表）。 */
  expected: string[];
  /** 尚未应用的迁移文件。 */
  pending: string[];
  /** 是否「迁移已完成且可信」：无待应用、无校验和失配、无失败状态。 */
  ready: boolean;
  /** 已应用文件与当前文件内容校验和不一致的版本列表。 */
  checksumMismatches: string[];
  /** 最近一次迁移失败留下的维护状态；无失败时为 null。 */
  failure: MigrationFailureState | null;
}

/** 迁移错误码。 */
export type MigrationErrorCode = 'CHECKSUM_MISMATCH' | 'MIGRATION_FAILED';

/** 迁移错误：携带稳定的错误码与出错版本，便于日志/测试断言。 */
export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  readonly version: string | null;

  constructor(code: MigrationErrorCode, version: string | null, message: string, cause?: unknown) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    this.version = version;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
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

/** 确保迁移维护状态表存在。 */
export async function ensureStateTable(db: Database): Promise<void> {
  await db.exec(STATE_TABLE);
}

/** 判断一条切分后的语句是否包含可执行 SQL（剔除纯注释片段）。 */
function hasExecutableSql(statement: string): boolean {
  const stripped = statement
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/[\s;]+/g, '');
  return stripped.length > 0;
}

/** 记录迁移失败状态（尽力而为，不覆盖原始迁移错误）。 */
async function recordFailureState(db: Database, version: string | null, message: string): Promise<void> {
  try {
    await ensureStateTable(db);
    await db.exec(
      `INSERT INTO schema_migration_state (id, status, version, error, updated_at)
       VALUES (1, 'failed', ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, version = excluded.version, error = excluded.error, updated_at = excluded.updated_at`,
      [version, message.slice(0, 2000), nowIso()],
    );
  } catch {
    /* 状态写入失败不能覆盖原始迁移失败原因 */
  }
}

/** 记录迁移正常状态（清除失败态）。 */
async function recordOkState(db: Database): Promise<void> {
  await ensureStateTable(db);
  await db.exec(
    `INSERT INTO schema_migration_state (id, status, version, error, updated_at)
     VALUES (1, 'ok', NULL, NULL, ?)
     ON CONFLICT (id) DO UPDATE SET status = excluded.status, version = NULL, error = NULL, updated_at = excluded.updated_at`,
    [nowIso()],
  );
}

/** 读取最近一次迁移失败状态。表不存在或状态正常时返回 null。 */
async function readFailureState(db: Database): Promise<MigrationFailureState | null> {
  try {
    const { rows } = await db.query<{ status: string; version: string | null; error: string | null; updated_at: string }>(
      'SELECT status, version, error, updated_at FROM schema_migration_state WHERE id = 1',
    );
    const row = rows[0];
    if (!row || row.status === 'ok') return null;
    return {
      version: row.version ?? null,
      message: row.error ?? '未知迁移错误',
      failedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

/** 校验已应用迁移的校验和；返回所有失配版本。 */
async function findChecksumMismatches(
  db: Database,
  dir: string,
  selected: readonly string[],
  appliedChecksums: Map<string, string>,
): Promise<string[]> {
  const mismatches: string[] = [];
  for (const file of selected) {
    const recorded = appliedChecksums.get(file);
    if (recorded === undefined) continue;
    const sql = await readFile(join(dir, file), 'utf8');
    if (sha256(sql) !== recorded) mismatches.push(file);
  }
  return mismatches;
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
  await ensureStateTable(db);

  const files = await listMigrationFiles(dir);
  const selected = selectMigrationFiles(files, db.driver);

  try {
    // 校验已应用迁移的内容校验和（在开启任何迁移事务之前）。
    const appliedRows = await db.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    const appliedChecksums = new Map(appliedRows.rows.map((row) => [row.version, row.checksum]));
    const mismatches = await findChecksumMismatches(db, dir, selected, appliedChecksums);
    if (mismatches.length > 0) {
      throw new MigrationError(
        'CHECKSUM_MISMATCH',
        mismatches[0] ?? null,
        `已应用迁移文件的校验和与当前文件不一致：${mismatches.join(', ')}`,
      );
    }

    const applied: string[] = [];
    for (const file of selected) {
      // 文件 IO 在事务外完成：SQLite 写事务内不得做文件/网络 IO。
      const sql = await readFile(join(dir, file), 'utf8');
      const checksum = sha256(sql);
      const statements = splitSqlStatements(sql).filter(hasExecutableSql);

      let appliedInThisRun = false;
      try {
        await db.transaction(
          async (tx) => {
            if (db.driver === 'postgres') {
              await tx.query('SELECT pg_advisory_xact_lock(?, ?)', [PG_MIGRATION_LOCK_NAMESPACE, PG_MIGRATION_LOCK_KEY]);
            }
            // 拿到锁（或 BEGIN IMMEDIATE）后重查版本表：另一个 migrator 可能已完成该文件。
            const existing = await tx.query<{ checksum: string }>(
              'SELECT checksum FROM schema_migrations WHERE version = ?',
              [file],
            );
            const recorded = existing.rows[0];
            if (recorded) {
              if (recorded.checksum !== checksum) {
                throw new MigrationError(
                  'CHECKSUM_MISMATCH',
                  file,
                  `已应用迁移文件的校验和与当前文件不一致：${file}`,
                );
              }
              return;
            }
            const legacyParts = LEGACY_MERGED_MIGRATIONS[file];
            if (legacyParts && legacyParts.every((legacy) => appliedChecksums.has(legacy))) {
              // 合并前拆分迁移已全部应用：仅补记合并后的版本号与校验和，不重复执行 SQL。
              await tx.exec('INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)', [
                file,
                checksum,
                nowIso(),
              ]);
              appliedInThisRun = true;
              return;
            }
            for (const statement of statements) {
              await tx.exec(statement);
            }
            await tx.exec('INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)', [
              file,
              checksum,
              nowIso(),
            ]);
            appliedInThisRun = true;
          },
          { sqliteTableRebuild: db.driver === 'sqlite' },
        );
      } catch (error) {
        if (error instanceof MigrationError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new MigrationError('MIGRATION_FAILED', file, `迁移 ${file} 执行失败：${detail}`, error);
      }
      if (appliedInThisRun) applied.push(file);
    }

    // 全部成功：清除失败维护状态。
    await recordOkState(db);
    return applied;
  } catch (error) {
    const code = error instanceof MigrationError ? error.code : 'MIGRATION_FAILED';
    const version = error instanceof MigrationError ? error.version : null;
    const message = error instanceof Error ? error.message : String(error);
    await recordFailureState(db, version, message);
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(code, version, message, error);
  }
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
  const appliedChecksums = new Map<string, string>();
  try {
    const { rows } = await db.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations',
    );
    applied = rows.map((row) => row.version);
    for (const row of rows) appliedChecksums.set(row.version, row.checksum);
  } catch {
    applied = [];
  }

  const done = new Set(applied);
  const pending = expected.filter((file) => !done.has(file));
  const checksumMismatches = await findChecksumMismatches(db, dir, expected, appliedChecksums);
  const failure = await readFailureState(db);
  return {
    applied,
    expected,
    pending,
    ready: pending.length === 0 && checksumMismatches.length === 0 && failure === null,
    checksumMismatches,
    failure,
  };
}

/** 迁移目录是否存在（预留：供 CLI 做前置检查，当前 CLI 未调用）。 */
export function migrationsDirExists(dir: string = MIGRATIONS_DIR): boolean {
  return existsSync(dir);
}

/**
 * 解析当前运行形态下的迁移目录。
 *
 * esbuild 打包后，不同入口的 `import.meta.url` 所在目录不同：
 * - `dist/index.js` → `dist/migrations`（MIGRATIONS_DIR 直接存在）；
 * - `dist/db/migrate-cli.js` → `dist/db/migrations`；
 * - `dist/backup/cli.js` / `dist/instance/recover-cli.js` → `dist/backup/migrations`
 *   不存在，需要回退到同级的 `dist/migrations`。
 */
export function resolveMigrationsDir(): string {
  const candidates = [
    MIGRATIONS_DIR,
    fileURLToPath(new URL('../migrations/', import.meta.url)),
    fileURLToPath(new URL('../../migrations/', import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return MIGRATIONS_DIR;
}

/** 供测试/迁移脚本复用的内部工具导出（避免测试重复实现切分过滤）。 */
export function migrationStatements(sql: string): string[] {
  return splitSqlStatements(sql).filter(hasExecutableSql);
}
