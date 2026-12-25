/**
 * 事务管线与迁移执行器加固测试：
 * - 事务体内重入根 `db.transaction` 走 SAVEPOINT（SQLite 不能死锁 / PG 不能另取连接）；
 * - 嵌套事务回滚只回滚内层，外层抛错整体回滚；
 * - SQLite 表重建流程：外键检查兜底、失败回滚、结束后恢复 foreign_keys；
 * - 每个迁移文件原子提交/回滚；失败落维护状态；修复后重跑清除状态；
 * - 已应用迁移校验和失配拒绝启动；并发迁移只执行一次；
 * - Postgres 序列化失败/死锁错误识别（可选真实 PG 集成测试由 TEST_DATABASE_URL 开启）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../src/db/connection.js';
import { getMigrationStatus, runMigrations } from '../src/db/migrate.js';
import { isRetryablePostgresTransactionError } from '../src/db/driver/postgres.js';

const PG_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeMigration(dir: string, name: string, sql: string): void {
  writeFileSync(join(dir, name), sql, 'utf8');
}

describe('事务管线 · SQLite', () => {
  const dir = makeTempDir('tripatlas-tx-sqlite-');
  const db = createDatabase(`file:${join(dir, 'trip.db')}`);

  afterAll(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('初始化测试表', async () => {
    await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value INTEGER NOT NULL)');
  });

  it('嵌套根句柄事务走 SAVEPOINT，不会死锁，内层回滚不影响外层', async () => {
    const work = db.transaction(async (tx) => {
      await tx.exec('INSERT INTO items (id, value) VALUES (?, ?)', ['outer', 1]);
      await expect(
        db.transaction(async (inner) => {
          await inner.exec('INSERT INTO items (id, value) VALUES (?, ?)', ['inner-rollback', 2]);
          throw new Error('inner boom');
        }),
      ).rejects.toThrow('inner boom');
      // 通过事务句柄再嵌套一层：正常提交
      await tx.transaction(async (nested) => {
        await nested.exec('INSERT INTO items (id, value) VALUES (?, ?)', ['inner-commit', 3]);
      });
      // 事务体内调用根句柄 query/exec 仍属于同一事务
      await db.exec('INSERT INTO items (id, value) VALUES (?, ?)', ['via-root', 4]);
    });

    const guarded = Promise.race([
      work,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('嵌套事务死锁超时')), 2000)),
    ]);
    await guarded;

    const rows = await db.query<{ id: string }>('SELECT id FROM items ORDER BY id');
    expect(rows.rows.map((row) => row.id)).toEqual(['inner-commit', 'outer', 'via-root']);
  });

  it('外层抛错整体回滚（包括已提交的内层 SAVEPOINT）', async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.exec('INSERT INTO items (id, value) VALUES (?, ?)', ['full-rollback', 1]);
        await tx.transaction(async (nested) => {
          await nested.exec('INSERT INTO items (id, value) VALUES (?, ?)', ['full-rollback-nested', 2]);
        });
        throw new Error('outer boom');
      }),
    ).rejects.toThrow('outer boom');

    const rows = await db.query<{ id: string }>("SELECT id FROM items WHERE id LIKE 'full-rollback%'");
    expect(rows.rows).toEqual([]);
  });

  it('SQLite 表重建模式：正常重建保留外键并恢复 foreign_keys=ON', async () => {
    await db.exec('CREATE TABLE rebuild_parent (id TEXT PRIMARY KEY)');
    await db.exec(
      'CREATE TABLE rebuild_child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES rebuild_parent(id))',
    );
    await db.exec("INSERT INTO rebuild_parent (id) VALUES ('p1')");
    await db.exec("INSERT INTO rebuild_child (id, parent_id) VALUES ('c1', 'p1')");

    await db.transaction(
      async (tx) => {
        await tx.exec('CREATE TABLE rebuild_child_new (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES rebuild_parent(id), note TEXT)');
        await tx.exec('INSERT INTO rebuild_child_new (id, parent_id, note) SELECT id, parent_id, NULL FROM rebuild_child');
        await tx.exec('DROP TABLE rebuild_child');
        await tx.exec('ALTER TABLE rebuild_child_new RENAME TO rebuild_child');
      },
      { sqliteTableRebuild: true },
    );

    const fk = await db.query<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(Number(fk.rows[0]?.foreign_keys)).toBe(1);
    const cols = await db.query<{ name: string }>('PRAGMA table_info(rebuild_child)');
    expect(cols.rows.map((row) => row.name)).toEqual(['id', 'parent_id', 'note']);
    const rows = await db.query<{ id: string; note: string | null }>('SELECT id, note FROM rebuild_child');
    expect(rows.rows).toEqual([{ id: 'c1', note: null }]);

    // 外键约束确实重新生效
    await expect(
      db.exec("INSERT INTO rebuild_child (id, parent_id, note) VALUES ('bad', 'missing', NULL)"),
    ).rejects.toThrow();
  });

  it('SQLite 表重建模式：外键校验失败时整体回滚并恢复外键开关', async () => {
    await expect(
      db.transaction(
        async (tx) => {
          await tx.exec('CREATE TABLE rebuild_child_new (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES rebuild_parent(id), note TEXT, fresh TEXT)');
          await tx.exec("INSERT INTO rebuild_child_new (id, parent_id, note, fresh) VALUES ('orphan', 'missing-parent', NULL, NULL)");
          await tx.exec('DROP TABLE rebuild_child');
          await tx.exec('ALTER TABLE rebuild_child_new RENAME TO rebuild_child');
        },
        { sqliteTableRebuild: true },
      ),
    ).rejects.toThrow(/外键校验失败/);

    const fk = await db.query<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(Number(fk.rows[0]?.foreign_keys)).toBe(1);
    // 回滚到上一次提交后的结构（note 列是上一用例成功重建加的；本用例的 fresh 列与 orphan 行必须消失）
    const cols = await db.query<{ name: string }>('PRAGMA table_info(rebuild_child)');
    expect(cols.rows.map((row) => row.name)).toEqual(['id', 'parent_id', 'note']);
    const rows = await db.query<{ id: string }>('SELECT id FROM rebuild_child');
    expect(rows.rows).toEqual([{ id: 'c1' }]);
    const orphanTable = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rebuild_child_new'",
    );
    expect(orphanTable.rows).toEqual([]);
  });
});

describe('迁移执行器加固 · SQLite', () => {
  it('失败文件整体回滚并写入维护状态，修复后重跑清除状态', async () => {
    const dir = makeTempDir('tripatlas-mig-fail-');
    const migDir = join(dir, 'migrations');
    mkdirSync(migDir);
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      writeMigration(migDir, '001_base.sql', 'CREATE TABLE base_items (id TEXT PRIMARY KEY, name TEXT NOT NULL);');
      writeMigration(
        migDir,
        '002_broken.sql',
        'CREATE TABLE second_items (id TEXT PRIMARY KEY);\nINSERT INTO missing_table (id) VALUES (\'x\');',
      );

      await expect(runMigrations(db, migDir)).rejects.toMatchObject({
        code: 'MIGRATION_FAILED',
        version: '002_broken.sql',
      });

      // 002 的 CREATE TABLE 与版本行一起回滚
      const applied = await db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
      expect(applied.rows.map((row) => row.version)).toEqual(['001_base.sql']);
      const second = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'second_items'",
      );
      expect(second.rows).toEqual([]);

      const failedStatus = await getMigrationStatus(db, migDir);
      expect(failedStatus.ready).toBe(false);
      expect(failedStatus.pending).toEqual(['002_broken.sql']);
      expect(failedStatus.failure?.version).toBe('002_broken.sql');
      expect(failedStatus.failure?.message).toContain('002_broken.sql');

      // 修复 002 后重跑：只应用 002，并清除失败状态
      writeMigration(migDir, '002_broken.sql', 'CREATE TABLE second_items (id TEXT PRIMARY KEY);\n');
      const appliedNow = await runMigrations(db, migDir);
      expect(appliedNow).toEqual(['002_broken.sql']);

      const okStatus = await getMigrationStatus(db, migDir);
      expect(okStatus.ready).toBe(true);
      expect(okStatus.failure).toBeNull();
      expect(okStatus.pending).toEqual([]);
      expect(await runMigrations(db, migDir)).toEqual([]);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('历史拆分迁移已应用时，合并后的 003_schema_extensions.sql 不再重复执行', async () => {
    const dir = makeTempDir('tripatlas-mig-legacy-');
    const migDir = join(dir, 'migrations');
    mkdirSync(migDir);
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      writeMigration(migDir, '001_base.sql', 'CREATE TABLE legacy_items (id TEXT PRIMARY KEY);');
      writeMigration(migDir, '003_platform_ai_geocode.sql', 'ALTER TABLE legacy_items ADD COLUMN geocode INTEGER NOT NULL DEFAULT 0;');
      writeMigration(migDir, '004_registration_access.sql', 'CREATE TABLE legacy_access (id TEXT PRIMARY KEY);');
      writeMigration(migDir, '005_private_drafts.sql', 'CREATE TABLE legacy_drafts (id TEXT PRIMARY KEY);');
      writeMigration(migDir, '006_archive_metadata.sql', 'ALTER TABLE legacy_items ADD COLUMN archive_kind TEXT;');
      expect(await runMigrations(db, migDir)).toEqual([
        '001_base.sql',
        '003_platform_ai_geocode.sql',
        '004_registration_access.sql',
        '005_private_drafts.sql',
        '006_archive_metadata.sql',
      ]);

      // 升级到合并后的迁移集：旧拆分文件被移除，内容合并进 003_schema_extensions.sql（SQL 不可重入）。
      rmSync(join(migDir, '003_platform_ai_geocode.sql'));
      rmSync(join(migDir, '004_registration_access.sql'));
      rmSync(join(migDir, '005_private_drafts.sql'));
      rmSync(join(migDir, '006_archive_metadata.sql'));
      writeMigration(
        migDir,
        '003_schema_extensions.sql',
        'ALTER TABLE legacy_items ADD COLUMN geocode INTEGER NOT NULL DEFAULT 0;\n' +
          'CREATE TABLE legacy_access (id TEXT PRIMARY KEY);\n' +
          'CREATE TABLE legacy_drafts (id TEXT PRIMARY KEY);\n' +
          'ALTER TABLE legacy_items ADD COLUMN archive_kind TEXT;',
      );

      expect(await runMigrations(db, migDir)).toEqual(['003_schema_extensions.sql']);
      expect(await runMigrations(db, migDir)).toEqual([]);
      const status = await getMigrationStatus(db, migDir);
      expect(status.ready).toBe(true);
      expect(status.pending).toEqual([]);
      const columns = await db.query<{ name: string }>('PRAGMA table_info(legacy_items)');
      expect(columns.rows.map((row) => row.name)).toContain('geocode');
      expect(columns.rows.map((row) => row.name)).toContain('archive_kind');
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('已应用迁移校验和失配时拒绝启动、阻止后续迁移并标记未就绪', async () => {
    const dir = makeTempDir('tripatlas-mig-checksum-');
    const migDir = join(dir, 'migrations');
    mkdirSync(migDir);
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      writeMigration(migDir, '001_base.sql', 'CREATE TABLE checksum_items (id TEXT PRIMARY KEY);\n');
      expect(await runMigrations(db, migDir)).toEqual(['001_base.sql']);

      // 篡改已应用迁移内容，并新增一个待应用迁移
      writeMigration(migDir, '001_base.sql', 'CREATE TABLE checksum_items (id TEXT PRIMARY KEY, extra TEXT);\n');
      writeMigration(migDir, '002_next.sql', 'CREATE TABLE next_items (id TEXT PRIMARY KEY);\n');

      const status = await getMigrationStatus(db, migDir);
      expect(status.ready).toBe(false);
      expect(status.checksumMismatches).toEqual(['001_base.sql']);
      expect(status.pending).toEqual(['002_next.sql']);

      await expect(runMigrations(db, migDir)).rejects.toMatchObject({
        code: 'CHECKSUM_MISMATCH',
        version: '001_base.sql',
      });

      // 校验和失配发生在执行任何待应用迁移之前
      const next = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'next_items'",
      );
      expect(next.rows).toEqual([]);

      const failed = await getMigrationStatus(db, migDir);
      expect(failed.ready).toBe(false);
      expect(failed.failure?.version).toBe('001_base.sql');
      expect(failed.failure?.message).toContain('校验和');
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SQLite 表重建迁移可经迁移执行器完成，并保持外键有效', async () => {
    const dir = makeTempDir('tripatlas-mig-rebuild-');
    const migDir = join(dir, 'migrations');
    mkdirSync(migDir);
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      writeMigration(
        migDir,
        '001_base.sql',
        `CREATE TABLE owners (id TEXT PRIMARY KEY);
CREATE TABLE pets (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id));
INSERT INTO owners (id) VALUES ('o1');
INSERT INTO pets (id, owner_id) VALUES ('pet1', 'o1');`,
      );
      writeMigration(
        migDir,
        '002_rebuild_pets.sql',
        `CREATE TABLE pets_new (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), nickname TEXT);
INSERT INTO pets_new (id, owner_id, nickname) SELECT id, owner_id, NULL FROM pets;
DROP TABLE pets;
ALTER TABLE pets_new RENAME TO pets;`,
      );

      const applied = await runMigrations(db, migDir);
      expect(applied).toEqual(['001_base.sql', '002_rebuild_pets.sql']);
      const cols = await db.query<{ name: string }>('PRAGMA table_info(pets)');
      expect(cols.rows.map((row) => row.name)).toEqual(['id', 'owner_id', 'nickname']);
      const fk = await db.query<{ foreign_keys: number }>('PRAGMA foreign_keys');
      expect(Number(fk.rows[0]?.foreign_keys)).toBe(1);
      await expect(
        db.exec("INSERT INTO pets (id, owner_id) VALUES ('bad', 'missing-owner')"),
      ).rejects.toThrow();
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('并发调用 runMigrations 时每个文件只执行一次', async () => {
    const dir = makeTempDir('tripatlas-mig-concurrent-');
    const migDir = join(dir, 'migrations');
    mkdirSync(migDir);
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      writeMigration(
        migDir,
        '001_once.sql',
        "CREATE TABLE once_items (id TEXT PRIMARY KEY);\nINSERT INTO once_items (id) VALUES ('only-once');",
      );
      const [a, b] = await Promise.all([runMigrations(db, migDir), runMigrations(db, migDir)]);
      expect([...a, ...b]).toEqual(['001_once.sql']);
      const rows = await db.query<{ id: string }>('SELECT id FROM once_items');
      expect(rows.rows).toEqual([{ id: 'only-once' }]);
      const status = await getMigrationStatus(db, migDir);
      expect(status.ready).toBe(true);
      expect(status.failure).toBeNull();
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Postgres 事务重试错误识别', () => {
  it('仅 40001（序列化失败）与 40P01（死锁）可重试', () => {
    expect(isRetryablePostgresTransactionError({ code: '40001' })).toBe(true);
    expect(isRetryablePostgresTransactionError({ code: '40P01' })).toBe(true);
    expect(isRetryablePostgresTransactionError({ code: '23505' })).toBe(false);
    expect(isRetryablePostgresTransactionError(new Error('boom'))).toBe(false);
    expect(isRetryablePostgresTransactionError(null)).toBe(false);
  });
});

describe.skipIf(!PG_URL)('事务管线 · PostgreSQL 集成', () => {
  let db: ReturnType<typeof createDatabase> | undefined;

  afterAll(async () => {
    await db?.close();
  });

  it('嵌套根句柄事务走 SAVEPOINT、外层抛错整体回滚、表已存在可清理', async () => {
    const activeDb = createDatabase(PG_URL);
    db = activeDb;
    await activeDb.exec('DROP TABLE IF EXISTS pg_tx_test');
    await activeDb.exec('CREATE TABLE pg_tx_test (id TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    try {
      await activeDb.transaction(async (tx) => {
        await tx.exec('INSERT INTO pg_tx_test (id, value) VALUES (?, ?)', ['outer', 1]);
        await expect(
          activeDb.transaction(async (inner) => {
            await inner.exec('INSERT INTO pg_tx_test (id, value) VALUES (?, ?)', ['inner', 2]);
            throw new Error('inner boom');
          }),
        ).rejects.toThrow('inner boom');
        await tx.transaction(async (nested) => {
          await nested.exec('INSERT INTO pg_tx_test (id, value) VALUES (?, ?)', ['nested', 3]);
        });
      });
      const rows = await activeDb.query<{ id: string }>('SELECT id FROM pg_tx_test ORDER BY id');
      expect(rows.rows.map((row) => row.id)).toEqual(['nested', 'outer']);

      await expect(
        activeDb.transaction(async (tx) => {
          await tx.exec('INSERT INTO pg_tx_test (id, value) VALUES (?, ?)', ['rollback', 4]);
          throw new Error('outer boom');
        }),
      ).rejects.toThrow('outer boom');
      const afterRollback = await activeDb.query<{ id: string }>('SELECT id FROM pg_tx_test ORDER BY id');
      expect(afterRollback.rows.map((row) => row.id)).toEqual(['nested', 'outer']);
    } finally {
      await activeDb.exec('DROP TABLE IF EXISTS pg_tx_test');
    }
  });

  it('序列化冲突（40001）由驱动自动重试，两个并发事务都成功', async () => {
    const activeDb = createDatabase(PG_URL, { max: 4 });
    db = activeDb;
    await activeDb.exec('DROP TABLE IF EXISTS pg_serial_test');
    await activeDb.exec('CREATE TABLE pg_serial_test (id TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    await activeDb.exec("INSERT INTO pg_serial_test (id, value) VALUES ('counter', 0)");
    try {
      const bump = () =>
        activeDb.transaction(
          async (tx) => {
            const { rows } = await tx.query<{ value: number }>("SELECT value FROM pg_serial_test WHERE id = 'counter'");
            const current = Number(rows[0]?.value ?? 0);
            await new Promise((resolve) => setTimeout(resolve, 25));
            await tx.exec("UPDATE pg_serial_test SET value = ? WHERE id = 'counter'", [current + 1]);
          },
          { isolation: 'serializable' },
        );
      await Promise.all([bump(), bump()]);
      const final = await activeDb.query<{ value: number }>("SELECT value FROM pg_serial_test WHERE id = 'counter'");
      expect(Number(final.rows[0]?.value)).toBe(2);
    } finally {
      await activeDb.close();
      db = undefined;
    }
  });
});
