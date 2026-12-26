/**
 * 双驱动迁移等价：SQLite 与 PostgreSQL 执行同一套迁移后，
 * 关键表列集合与主键约束应一致。PostgreSQL 用例由 TEST_DATABASE_URL 开启。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../src/db/connection.js';
import type { Database } from '../src/db/driver/types.js';
import { MIGRATIONS_DIR, runMigrations } from '../src/db/migrate.js';

const PG_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

const TABLES = [
  'users',
  'sessions',
  'plans',
  'plan_members',
  'plan_member_accounts',
  'itinerary_versions',
  'expenses',
  'receipts',
  'share_links',
  'invitations',
  'audit_log',
  'drafts',
  'online_write_receipts',
  'server_instance_meta',
  'schema_migrations',
  'schema_migration_state',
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
  'sync_blob_uploads',
  'sync_blob_refs',
  'sync_binding_sessions', 'sync_binding_staged_blobs',
  'admin_break_glass_grants',
  'platform_registration_policy',
  'platform_mail_config',
  'email_verification_codes',
  'platform_invite_links',
  'platform_invite_registrations',
];

describe.skipIf(!PG_URL)('双驱动迁移等价（SQLite vs PostgreSQL）', () => {
  const sqliteDir = mkdtempSync(join(tmpdir(), 'tripatlas-equiv-'));
  let sqlite: Database;
  let postgres: Database;

  beforeAll(() => {
    sqlite = createDatabase(`file:${join(sqliteDir, 'trip.db')}`);
    postgres = createDatabase(PG_URL, { max: 2 });
  });

  afterAll(async () => {
    await sqlite?.close().catch(() => undefined);
    await postgres?.close().catch(() => undefined);
    rmSync(sqliteDir, { recursive: true, force: true });
  });

  it('关键表的列集合与主键一致', async () => {
    await runMigrations(sqlite, MIGRATIONS_DIR);
    await runMigrations(postgres, MIGRATIONS_DIR);

    for (const table of TABLES) {
      const sqliteColumns = await sqlite.query<{ name: string; pk: number }>(
        `PRAGMA table_info("${table}")`,
      );
      const sqliteNames = sqliteColumns.rows.map((row) => row.name).sort();
      const sqlitePk = sqliteColumns.rows
        .filter((row) => Number(row.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((row) => row.name);

      const pgColumns = await postgres.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ?
          ORDER BY ordinal_position`,
        [table],
      );
      const pgNames = pgColumns.rows.map((row) => row.column_name).sort();
      expect(sqliteNames, `${table} 列集合不一致`).toEqual(pgNames);

      const pgPk = await postgres.query<{ column_name: string }>(
        `SELECT kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON kcu.constraint_schema = tc.constraint_schema
            AND kcu.constraint_name = tc.constraint_name
            AND kcu.table_name = tc.table_name
          WHERE tc.table_schema = current_schema()
            AND tc.table_name = ?
            AND tc.constraint_type = 'PRIMARY KEY'
          ORDER BY kcu.ordinal_position`,
        [table],
      );
      expect(sqlitePk, `${table} 主键列不一致`).toEqual(pgPk.rows.map((row) => row.column_name));
    }
  });
});
