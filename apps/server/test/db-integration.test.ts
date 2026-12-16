/**
 * 数据库集成测试：
 * - SQLite（默认形态）：真实文件库执行全部迁移，验证幂等与可用性；
 * - PostgreSQL（可选）：设置 `TEST_DATABASE_URL=postgres://...` 后执行；
 *   未设置时整组跳过，不阻断默认 SQLite 测试。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../src/db/connection.js';
import { getMigrationStatus, runMigrations } from '../src/db/migrate.js';

const PG_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

describe('数据库集成 · SQLite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-sqlite-it-'));
  const db = createDatabase(`file:${join(dir, 'trip.db')}`);

  afterAll(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('执行全部迁移并保持幂等，业务表可查询', async () => {
    const applied = await runMigrations(db);
    expect(applied.length).toBeGreaterThan(0);
    expect(await runMigrations(db)).toEqual([]);

    const status = await getMigrationStatus(db);
    expect(status.ready).toBe(true);
    expect(status.pending).toEqual([]);

    const tables = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('users', 'plans', 'expenses', 'itinerary_versions')",
    );
    expect(tables.rows.map((row) => row.name).sort()).toEqual([
      'expenses',
      'itinerary_versions',
      'plans',
      'users',
    ]);
  });
});

describe.skipIf(!PG_URL)('数据库集成 · PostgreSQL', () => {
  let db: ReturnType<typeof createDatabase> | undefined;

  afterAll(async () => {
    await db?.close();
  });

  it('执行迁移并达到就绪状态，核心业务表存在', async () => {
    db = createDatabase(PG_URL);
    await runMigrations(db);
    expect(await runMigrations(db)).toEqual([]);
    const status = await getMigrationStatus(db);
    expect(status.ready).toBe(true);

    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('users', 'plans', 'expenses', 'itinerary_versions')",
    );
    expect(tables.rows.map((row) => row.table_name).sort()).toEqual([
      'expenses',
      'itinerary_versions',
      'plans',
      'users',
    ]);
  });
});
