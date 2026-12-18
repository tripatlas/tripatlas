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
import { SyncLibraryRepository } from '../src/modules/syncLibrary/repository.js';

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

  it('并发事务通过库行锁串行分配 library_seq，不产生重复序号或死锁', async () => {
    db = createDatabase(PG_URL, { max: 6 });
    await runMigrations(db);
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const userId = `pg-user-${suffix}`;
    const libraryId = `pg-lib-${suffix}`;
    const now = '2026-12-18T00:00:00.000Z';
    await db.exec(
      `INSERT INTO users (id, email, password_hash, display_name, created_at, updated_at)
       VALUES (?, ?, 'scrypt$dummy', 'PG 并发', ?, ?)`,
      [userId, `${userId}@example.com`, now, now],
    );
    await db.exec(
      `INSERT INTO plan_libraries
         (id, account_user_id, epoch, library_seq, purge_watermark, protocol_version, merge_rules_version, created_at, updated_at)
       VALUES (?, ?, 1, 0, 0, 1, 1, ?, ?)`,
      [libraryId, userId, now, now],
    );
    try {
      const allocated = await Promise.all(
        Array.from({ length: 5 }, () =>
          db!.transaction(async (tx) => {
            const repo = new SyncLibraryRepository(tx);
            await repo.lockLibrary(libraryId);
            // 持锁后短暂等待，放大并发交错窗口。
            await new Promise((resolve) => setTimeout(resolve, 10));
            return (await repo.allocateLibrarySeq(libraryId, now)).librarySeq;
          }),
        ),
      );
      expect([...allocated].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
      const finalRow = await db.query<{ library_seq: number }>(
        'SELECT library_seq FROM plan_libraries WHERE id = ?',
        [libraryId],
      );
      expect(Number(finalRow.rows[0]?.library_seq)).toBe(5);
    } finally {
      await db.exec('DELETE FROM plan_libraries WHERE id = ?', [libraryId]);
      await db.exec('DELETE FROM users WHERE id = ?', [userId]);
    }
  });
});
