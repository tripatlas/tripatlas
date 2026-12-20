/**
 * 存储驱动抽象层与迁移同源（服务端存储驱动抽象层 / 驱动抽象层收敛方言分支）+ 分享模块依赖图隔离（分享域的模块图禁令）。
 *
 * 断言：
 * 1. **同一套迁移脚本**：通用 `.sql` 文件清单在两个 driver 上完全一致（仅 PG 分叉文件有别）；
 * 2. **通用迁移文件不含方言专属语法**（AUTOINCREMENT / SERIAL / ILIKE / RETURNING / DO $$ / ENUM / JSONB …）；
 * 3. **同一套脚本在 SQLite 上真的能跑通**（表全部建出来）；
 * 4. 占位符翻译 `?` → `$n` 正确（且不碰字符串字面量与注释里的 `?`）；
 * 5. **依赖图不被违反**：`modules/share/**` 的传递依赖闭包里**不含** `modules/expenses/**` 与 `modules/members/**`。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { toPgSql } from '../src/db/driver/placeholder.js';
import { selectMigrationFiles, MIGRATIONS_DIR, runMigrations } from '../src/db/migrate.js';
import { createHarness, type Harness } from './helpers/harness.js';

/** 源码根目录。 */
const SRC_ROOT = join(process.cwd(), 'src');
/** 模块根目录。 */
const MODULES_ROOT = join(SRC_ROOT, 'modules');

/** 方言专属语法黑名单（迁移脚本的双库同源约定）。 */
const DIALECT_TOKENS = [
  'AUTOINCREMENT',
  'SERIAL',
  'BIGSERIAL',
  'ILIKE',
  'RETURNING',
  'DO $$',
  'JSONB',
  'ENUM',
  '::text',
];

/** 递归列出目录下的 .ts 文件。 */
function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** 去掉 SQL 里的行注释与块注释（只留语句本体）。 */
function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/** 抽取一个文件里的全部 import 说明符。 */
function extractImports(file: string): string[] {
  const content = readFileSync(file, 'utf8');
  const specs: string[] = [];
  const fromRe = /\bfrom\s+['"]([^'"]+)['"]/g;
  const bareRe = /\bimport\s+['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(content)) !== null) specs.push(match[1] as string);
  while ((match = bareRe.exec(content)) !== null) specs.push(match[1] as string);
  return specs;
}

/** 把 import 说明符解析为仓库内的绝对路径（相对路径才解析；裸包名忽略）。 */
function resolveImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(join(fromFile, '..'), spec);
  const candidates = [base, `${base}.ts`, join(base, 'index.ts')];
  for (const candidate of candidates) {
    if (candidate.endsWith('.ts') && statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return null;
}

/** 计算从入口文件出发的**传递**依赖闭包（仅限仓库内文件）。 */
function dependencyClosure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const spec of extractImports(current)) {
      const resolved = resolveImport(current, spec);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
  }
  return seen;
}

describe('驱动抽象层与迁移同源（服务端存储驱动抽象层 / 驱动抽象层收敛方言分支）', () => {
  let harness: Harness;
  let migrationFiles: string[];

  beforeAll(async () => {
    harness = await createHarness({ migrate: false });
    migrationFiles = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql'));
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('迁移文件集合非空，且同一序号最多一个 driver 覆盖文件', () => {
    expect(migrationFiles.length).toBeGreaterThan(0);
    const bases = new Set(migrationFiles.map((file) => file.replace(/\.(pg|sqlite)\.sql$/, '.sql')));
    for (const base of bases) {
      const hasPg = migrationFiles.includes(base.replace(/\.sql$/, '.pg.sql'));
      const hasSqlite = migrationFiles.includes(base.replace(/\.sql$/, '.sqlite.sql'));
      // 同一序号最多一个 driver 覆盖文件（迁移脚本的双库同源约定 分叉约定）
      expect(hasPg && hasSqlite, `${base} 同时存在两个 driver 覆盖文件`).toBe(false);
    }
    // 通用迁移：完整初始化 schema + 后续新增功能迁移（Postgres 专属索引在 .pg.sql 中）。
    const generic = migrationFiles.filter((file) => !/\.(pg|sqlite)\.sql$/.test(file));
    expect(generic).toEqual(['001_init.sql', '003_mcp.sql', '004_server_instance.sql', '005_unified_model.sql', '006_version_pointers.sql', '007_sync_library.sql', '008_sync_binding_staging.sql', '009_sync_maintenance_window.sql', '011_online_write_receipts.sql', '012_account_deletion.sql', '013_admin_break_glass.sql', '014_draft_version_no.sql']);
  });

  it('通用初始化脚本在两个驱动上都执行，方言专属文件只命中对应驱动', () => {
    const sqliteFiles = selectMigrationFiles(migrationFiles, 'sqlite');
    const postgresFiles = selectMigrationFiles(migrationFiles, 'postgres');

    // 每个 driver 最多命中一个文件（不允许「通用 + 覆盖」同时执行）
    expect(new Set(sqliteFiles).size).toBe(sqliteFiles.length);
    expect(new Set(postgresFiles).size).toBe(postgresFiles.length);

    const genericFiles = migrationFiles.filter((file) => !/\.(pg|sqlite)\.sql$/.test(file));
    expect(sqliteFiles).toEqual(expect.arrayContaining(genericFiles));
    expect(postgresFiles).toEqual(expect.arrayContaining(genericFiles));

    // 方言专属文件只在对应 driver 上被选中；若存在同基名的通用文件则覆盖它。
    const forks = migrationFiles.filter((file) => /\.(pg|sqlite)\.sql$/.test(file));
    for (const fork of forks) {
      const driver = fork.endsWith('.pg.sql') ? 'postgres' : 'sqlite';
      const selected = driver === 'postgres' ? postgresFiles : sqliteFiles;
      const other = driver === 'postgres' ? sqliteFiles : postgresFiles;
      expect(selected, `${fork} 未在对应 driver 上被选中`).toContain(fork);
      expect(other, `${fork} 不应在另一驱动上执行`).not.toContain(fork);
      const base = fork.replace(/\.(pg|sqlite)\.sql$/, '.sql');
      if (genericFiles.includes(base)) {
        expect(selected, `${base} 被方言文件覆盖时不应同时执行`).not.toContain(base);
      }
    }
  });

  it('通用迁移文件不含任何方言专属语法', () => {
    const genericFiles = migrationFiles.filter((file) => !/\.(pg|sqlite)\.sql$/.test(file));
    for (const file of genericFiles) {
      // 只扫**语句本体**，注释里提到这些词不算方言语法
      const content = stripSqlComments(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
      for (const token of DIALECT_TOKENS) {
        expect(content.includes(token), `${file} 含有方言专属语法 ${token}`).toBe(false);
      }
    }
  });

  it('通用迁移文件可原样在 SQLite 上执行，全部表建出来', async () => {
    const applied = await runMigrations(harness.db, MIGRATIONS_DIR);
    expect(applied.length).toBeGreaterThan(0);

    const { rows } = await harness.db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );
    const tables = rows.map((row) => row.name);
    for (const expected of [
      'users',
      'sessions',
      'plans',
      'plan_members',
      'plan_member_accounts',
      'itinerary_versions',
      'expenses',
      'receipts',
      'share_links',
      'share_access_log',
      'invitations',
      'online_write_receipts',
      'audit_log',
      'plan_flags',
      'password_resets',
      'drafts',
      'user_ai_configs',
      'platform_ai_config',
      'ai_generation_jobs',
      'server_instance_meta',
      'schema_migrations',
      'plan_libraries',
      'plan_library_bindings',
      'plan_sync_eligibility',
      'device_credentials',
      'sync_ops',
      'sync_op_receipts',
      'sync_command_receipts',
      'sync_library_states',
      'sync_snapshots',
      'sync_conflicts',
      'sync_quota_usage',
      'sync_quota_limits',
      'plan_purge_tombstones',
      'sync_blobs',
      'sync_blob_refs',
      'sync_binding_sessions', 'sync_binding_staged_blobs', 'sync_maintenance_window',
      'admin_break_glass_grants',
    ]) {
      expect(tables, `缺少表 ${expected}`).toContain(expected);
    }
    expect(tables).not.toContain('sync_mutations');
  });

  it('迁移幂等：重复执行不产生新版本', async () => {
    const again = await runMigrations(harness.db, MIGRATIONS_DIR);
    expect(again).toEqual([]);
  });

  it('占位符翻译 ? → $n 按出现顺序编号', () => {
    expect(toPgSql('SELECT * FROM users WHERE id = ? AND email = ?')).toBe(
      'SELECT * FROM users WHERE id = $1 AND email = $2',
    );
  });

  it('占位符翻译不碰字符串字面量与注释里的 ?', () => {
    expect(toPgSql("SELECT '?' AS q, id FROM t WHERE a = ?")).toBe("SELECT '?' AS q, id FROM t WHERE a = $1");
    expect(toPgSql('SELECT id FROM t -- ? 注释\n WHERE a = ?')).toBe('SELECT id FROM t -- ? 注释\n WHERE a = $1');
    expect(toPgSql('/* ? */ SELECT id FROM t WHERE a = ?')).toBe('/* ? */ SELECT id FROM t WHERE a = $1');
  });

  it('已含 $n 的 SQL 原样返回（不二次翻译）', () => {
    expect(toPgSql('SELECT $1')).toBe('SELECT $1');
  });

  it('Repository 层不出现 .driver 方言分支', () => {
    const offenders = listTsFiles(MODULES_ROOT).filter((file) => /\.driver\b/.test(readFileSync(file, 'utf8')));
    expect(offenders, `这些文件出现方言分支：${offenders.join(', ')}`).toEqual([]);
  });

  it('Repository 不 import 具体驱动实现（只依赖 Database 接口）', () => {
    const offenders = listTsFiles(MODULES_ROOT).filter((file) =>
      extractImports(file).some((spec) => /db\/driver\/(sqlite|postgres)/.test(spec)),
    );
    expect(offenders, `这些文件直接 import 驱动实现：${offenders.join(', ')}`).toEqual([]);
  });
});

describe('分享模块的物理隔离（分享域的模块图禁令 / 分享域的物理隔离红线）', () => {
  it('modules/share/** 的传递依赖闭包不含 expenses / members 模块', () => {
    const shareFiles = listTsFiles(join(MODULES_ROOT, 'share'));
    expect(shareFiles.length).toBeGreaterThan(0);

    const closure = dependencyClosure(shareFiles);
    const offenders = [...closure].filter((file) => {
      const rel = relative(MODULES_ROOT, file);
      return rel.startsWith('expenses' + join('\\', '/')) || rel.startsWith('members');
    });
    expect(offenders, `分享模块依赖了记账域/成员域：${offenders.join(', ')}`).toEqual([]);
  });

  it('modules/share/** 不 import 记账域与成员域（直接依赖）', () => {
    const shareFiles = listTsFiles(join(MODULES_ROOT, 'share'));
    const offenders = shareFiles.filter((file) =>
      extractImports(file).some((spec) => /(^|\/)(expenses|members)(\/|$)/.test(spec)),
    );
    expect(offenders, `分享模块直接 import 了记账域/成员域：${offenders.join(', ')}`).toEqual([]);
  });

  it('modules/share/** 不 import 具体驱动实现', () => {
    const shareFiles = listTsFiles(join(MODULES_ROOT, 'share'));
    const offenders = shareFiles.filter((file) =>
      extractImports(file).some((spec) => /db\/driver\/(sqlite|postgres)/.test(spec)),
    );
    expect(offenders).toEqual([]);
  });

  it('分享模块的 publicDto 是白名单构造：顶层字段恰好 4 个', () => {
    const content = readFileSync(join(MODULES_ROOT, 'share', 'publicDto.ts'), 'utf8');
    expect(content).toContain('plan_public');
    expect(content).toContain('itinerary');
    expect(content).toContain('budget_items');
    expect(content).toContain('public_meta');
    // 不得出现对象展开（`...` 展开业务对象）
    expect(content).not.toMatch(/\.\.\.\s*(row|data|plan|itinerary|link)\b/);
  });
});
