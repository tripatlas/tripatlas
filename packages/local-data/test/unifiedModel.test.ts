import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  createCapabilityProfile,
  createWorkspaceApp,
  encodeBase64,
  type AiTransport,
  type SecretStore,
} from '@tripatlas/core';

import { createMemoryAttachmentFileStore, LOCAL_MIGRATIONS, migrate } from '../src/index.js';
import { createSqliteBackupPort, createSqliteWorkspaceStore } from '../src/workspaceStore.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import { minimalTrip } from './support/tripV1.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); },
    async remove(key) { values.delete(key); },
  };
}

async function openApp() {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-unified-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const store = createSqliteWorkspaceStore(driver);
  const files = createMemoryAttachmentFileStore();
  let seq = 0;
  const clock = { nowIso: () => new Date(2026, 0, 1, 0, 0, seq).toISOString() };
  const ids = { newId: () => `u-${(seq += 1)}` };
  const transport: AiTransport = {
    async send() { return { status: 200, bodyText: '{}' }; },
  };
  const app = createWorkspaceApp({
    store,
    clock,
    ids,
    secrets: memorySecrets(),
    transport,
    backup: createSqliteBackupPort(driver, clock.nowIso, files),
    files,
  });
  return { dir, driver, store, app, files, capabilities: createCapabilityProfile('local') };
}

describe('local schema baseline', () => {
  it('creates the current schema from released baseline migrations without legacy columns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-baseline-'));
    tempDirs.push(dir);
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(driver);
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS);
    const version = await driver.query<{ user_version: number }>('PRAGMA user_version');
    expect(version[0]?.user_version).toBe(6);
    await migrate(driver, LOCAL_MIGRATIONS);

    const planColumns = (await driver.query<{ name: string }>('PRAGMA table_info(plans)')).map((row) => row.name);
    expect(planColumns).toContain('active_version_id');
    expect(planColumns).toContain('origin_coords_json');
    const memberColumns = (await driver.query<{ name: string }>('PRAGMA table_info(plan_members)')).map((row) => row.name);
    expect(memberColumns).not.toContain('user_id');
    expect(memberColumns).not.toContain('contact_type');
    const versionColumns = (await driver.query<{ name: string }>('PRAGMA table_info(itinerary_versions)')).map((row) => row.name);
    expect(versionColumns).not.toContain('is_active');
    expect(versionColumns).toEqual(
      expect.arrayContaining([
        'kind',
        'version_no',
        'display_order',
        'derived_from_version_id',
        'deleted_at',
        'archive_kind',
        'archive_name',
        'archive_trigger',
      ]),
    );
    const attachmentColumns = (await driver.query<{ name: string }>('PRAGMA table_info(attachments)')).map((row) => row.name);
    expect(attachmentColumns).toEqual(expect.arrayContaining(['sha256', 'deleted_at']));
    const draftColumns = (await driver.query<{ name: string }>('PRAGMA table_info(drafts)')).map((row) => row.name);
    expect(draftColumns).toEqual(expect.arrayContaining(['updated_at', 'reply', 'expires_at', 'author_account_id']));
    const syncTables = (await driver.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map((row) => row.name);
    expect(syncTables).toEqual(
      expect.arrayContaining([
        'sync_binding',
        'sync_runtime_state',
        'sync_shared_copies',
        'sync_private_drafts',
        'sync_private_draft_cursor',
        'attachment_restore_journal',
        'workspace_reset_cleanup',
      ]),
    );

    const createdAt = '2026-01-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
        member_roles_json, owner_user_id, revision, created_at, updated_at)
       VALUES ('p1', '基线计划', '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
      [createdAt, createdAt],
    );
    const insertVersion = (id: string, versionNo: number): Promise<unknown> =>
      driver.execute(
        `INSERT INTO itinerary_versions (id, plan_id, version_no, display_order, data_json, phases_json,
          fingerprint, contract_version, renderer_version, source, import_level, created_by, title,
          day_count, created_at)
         VALUES (?, 'p1', ?, ?, '{}', '[]', 'sha256:x', '2.0', '1.5', 'manual', 'L1', 'local-owner', '版本', 0, ?)`,
        [id, versionNo, versionNo, createdAt],
      );
    await insertVersion('v1', 1);
    await insertVersion('v2', 2);
    const count = await driver.query<{ total: number }>('SELECT COUNT(*) AS total FROM itinerary_versions');
    expect(Number(count[0]?.total)).toBe(2);
  });

  it('v4 迁移为无编号基线的旧快照补基线，或把孤立快照改为编号版本', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-v4-repair-'));
    tempDirs.push(dir);
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(driver);
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS.filter((item) => item.version <= 3));
    const createdAt = '2026-01-01T00:00:00.000Z';
    for (const planId of ['p1', 'p2']) {
      await driver.execute(
        `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
          member_roles_json, owner_user_id, revision, created_at, updated_at)
         VALUES (?, '计划', '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
        [planId, createdAt, createdAt],
      );
    }
    const insert = (id: string, planId: string, kind: 'version' | 'snapshot', versionNo: number | null, derived: string | null) =>
      driver.execute(
        `INSERT INTO itinerary_versions (id, plan_id, kind, version_no, display_order, data_json, phases_json,
          fingerprint, contract_version, renderer_version, source, import_level, derived_from_version_id,
          created_by, title, day_count, created_at)
         VALUES (?, ?, ?, ?, ?, '{}', '[]', 'sha256:x', '2.0', '1.5', 'manual', 'L1', ?, 'local-owner', '版本', 0, ?)`,
        [id, planId, kind, versionNo, versionNo ?? 0, derived, createdAt],
      );
    await insert('p1-v1', 'p1', 'version', 1, null);
    await insert('p1-bad', 'p1', 'snapshot', null, null);
    await insert('p2-bad-a', 'p2', 'snapshot', null, null);
    await insert('p2-bad-b', 'p2', 'snapshot', null, null);

    await migrate(driver, LOCAL_MIGRATIONS);

    const repaired = await driver.query<{
      id: string;
      kind: string;
      version_no: number | null;
      display_order: number;
      derived_from_version_id: string | null;
    }>('SELECT id, kind, version_no, display_order, derived_from_version_id FROM itinerary_versions ORDER BY id');
    const byId = new Map(repaired.map((row) => [row.id, row]));
    expect(byId.get('p1-bad')).toMatchObject({
      kind: 'snapshot',
      version_no: null,
      derived_from_version_id: 'p1-v1',
    });
    // 计划没有任何编号版本时，第一行孤立快照改为编号版本，其余快照归一到该编号基线。
    expect(byId.get('p2-bad-a')).toMatchObject({
      kind: 'version',
      version_no: 1,
      derived_from_version_id: null,
    });
    expect(byId.get('p2-bad-b')).toMatchObject({
      kind: 'snapshot',
      version_no: null,
      derived_from_version_id: 'p2-bad-a',
    });
  });

  it('rejects local databases whose user_version is newer than supported migrations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-newer-'));
    tempDirs.push(dir);
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(driver);
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS);
    const latest = Math.max(...LOCAL_MIGRATIONS.map((item) => item.version));
    await driver.execute(`PRAGMA user_version = ${latest + 5}`);
    await driver.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
         member_roles_json, owner_user_id, revision, created_at, updated_at)
       VALUES ('p-newer', '新版数据', '', '[]', 1, '{}', '[]', 'local-owner', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    await expect(migrate(driver, LOCAL_MIGRATIONS)).rejects.toThrow(
      `本地数据库版本 ${latest + 5} 高于当前应用支持的最高版本 ${latest}`,
    );
    const version = await driver.query<{ user_version: number }>('PRAGMA user_version');
    expect(version[0]?.user_version).toBe(latest + 5);
    const rows = await driver.query<{ id: string }>("SELECT id FROM plans WHERE id = 'p-newer'");
    expect(rows).toEqual([{ id: 'p-newer' }]);
  });

  it('uses plans.active_version_id as the single active pointer and tombstones deleted versions', async () => {
    const { app, driver } = await openApp();
    const plan = await app.plans.create({
      title: '指针测试', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    const ownerMember = (await app.members.list(plan.id))[0]!;
    const v1 = await app.itinerary.saveVersion(plan.id, { trip: minimalTrip('第一版') });
    const v2 = await app.itinerary.saveVersion(plan.id, { trip: minimalTrip('第二版') });
    expect(v1.versionNo).toBe(1);
    expect(v1.createdBy).toBe(ownerMember.id);
    expect(v2.createdBy).toBe(ownerMember.id);
    expect(v2.versionNo).toBe(2);
    expect(v2.isActive).toBe(true);

    const planRows = await driver.query<Record<string, unknown>>('SELECT active_version_id FROM plans WHERE id = ?', [plan.id]);
    expect(planRows[0]?.['active_version_id']).toBe(v2.id);
    const versionColumns = (await driver.query<{ name: string }>('PRAGMA table_info(itinerary_versions)')).map((row) => row.name);
    expect(versionColumns).not.toContain('is_active');

    const listed = await app.itinerary.listVersions(plan.id);
    expect(listed.filter((version) => version.isActive).map((version) => version.id)).toEqual([v2.id]);
    expect((await app.itinerary.getActive(plan.id))?.id).toBe(v2.id);

    // 删除非生效版本是墓碑，而不是物理删除；默认查询不可见。
    await app.itinerary.deleteVersion(plan.id, v1.id);
    const tombstone = await driver.query<Record<string, unknown>>(
      'SELECT deleted_at FROM itinerary_versions WHERE id = ?',
      [v1.id],
    );
    expect(typeof tombstone[0]?.['deleted_at']).toBe('string');
    expect((await app.itinerary.listVersions(plan.id)).map((version) => version.id)).toEqual([v2.id]);
    await expect(app.itinerary.getVersion(plan.id, v1.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // version_no 仍递增不复用：墓碑保留在 maxVersionNo 统计中。
    const v3 = await app.itinerary.saveVersion(plan.id, { trip: minimalTrip('第三版') });
    expect(v3.versionNo).toBe(3);
  });

  it('hashes local attachments and marks removed attachments as tombstones hidden from queries', async () => {
    const { app, driver, store } = await openApp();
    const plan = await app.plans.create({
      title: '附件哈希', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const bytes = new TextEncoder().encode('receipt-content');
    const meta = await app.attachments.add({
      planId: plan.id, fileName: '票据.png', mimeType: 'image/png', bytes,
    });
    const expectedHash = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
    expect(meta.sha256).toBe(expectedHash);
    const rows = await driver.query<Record<string, unknown>>('SELECT sha256 FROM attachments WHERE id = ?', [meta.id]);
    expect(rows[0]?.['sha256']).toBe(expectedHash);

    await app.attachments.remove(meta.id);
    const afterRemove = await driver.query<Record<string, unknown>>(
      'SELECT deleted_at FROM attachments WHERE id = ?',
      [meta.id],
    );
    expect(typeof afterRemove[0]?.['deleted_at']).toBe('string');
    expect(await store.attachments.listByPlan(plan.id)).toEqual([]);
    expect(await store.attachments.findById(meta.id)).toBeUndefined();
  });

  it('rejects legacy v1 backups and strips account links from current backups', async () => {
    const { app, store } = await openApp();
    const plan = await app.plans.create({
      title: '备份计划', origin: '上海', destinations: ['杭州'], travelers: 1, preferences: {},
    });
    await app.itinerary.saveVersion(plan.id, { trip: minimalTrip('版本一') });
    const backup = JSON.parse((await app.data.exportBackup()).json) as {
      formatVersion: number;
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    expect(backup.formatVersion).toBe(2);
    expect(backup.tables['plan_member_accounts']).toHaveLength(1);
    expect(backup.tables['plan_members']?.[0]).not.toHaveProperty('user_id');
    expect(backup.tables['itinerary_versions']?.[0]).not.toHaveProperty('is_active');

    const legacy = { ...backup, formatVersion: 1 };
    await expect(app.data.restoreBackup(JSON.stringify(legacy))).rejects.toMatchObject({ code: 'VALIDATION' });

    backup.tables['plans']![0]!['owner_user_id'] = 'real-account-id';
    backup.tables['plan_member_accounts']![0]!['user_id'] = 'real-account-id';
    backup.tables['plan_member_accounts']![0]!['contact_type'] = 'email';
    backup.tables['plan_member_accounts']![0]!['contact_value'] = 'me@example.com';
    const restored = await app.data.restoreBackup(JSON.stringify(backup));
    expect(restored.restored).toBe(true);

    const planRows = await store.plans.list(true);
    expect(planRows.find((item) => item.id === plan.id)?.owner_user_id).toBe('local-owner');
    const members = await store.members.listByPlan(plan.id);
    expect(members[0]?.userId).toBeUndefined();
    expect(members[0]?.contactType).toBe('none');
    expect(members[0]?.contactValue).toBeUndefined();
  });

  it('stores sync metadata in the same DB, excludes it from backups, strips account IDs and clears sync state on reset', async () => {
    const { app, driver } = await openApp();
    const plan = await app.plans.create({
      title: '同步表计划', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    await driver.execute(
      "UPDATE plan_member_accounts SET user_id = 'real-account-id', contact_type = 'email', contact_value = 'me@example.com' WHERE plan_id = ?",
      [plan.id],
    );
    await driver.execute("UPDATE plans SET owner_user_id = 'real-account-id' WHERE id = ?", [plan.id]);

    const syncTables = [
      'sync_binding',
      'sync_member_links',
      'sync_maintenance',
      'sync_replica',
      'sync_cursor',
      'sync_outbox',
      'sync_applied_ops',
      'sync_ack_receipts',
      'sync_conflicts',
      'sync_blob_cache',
      'sync_snapshot_meta',
      'sync_merge_state',
      'sync_private_drafts',
      'sync_private_draft_cursor',
    ];
    const existingTables = (
      await driver.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((row) => row.name);
    for (const table of syncTables) expect(existingTables).toContain(table);

    const now = '2026-01-01T00:00:00.000Z';
    const [ownerMember] = await app.members.list(plan.id);
    const seedSyncState = async () => {
      await driver.execute(
        `INSERT OR REPLACE INTO sync_binding (id, state, library_id, account_id, epoch, binding_generation, replica_id, updated_at)
         VALUES (1, 'bound', 'library-secret-id', 'account-secret-id', 2, 1, 'replica-1', ?)`,
        [now],
      );
      await driver.execute(
        'INSERT OR REPLACE INTO sync_member_links (plan_id, member_id, account_id) VALUES (?, ?, ?)',
        [plan.id, ownerMember!.id, 'account-secret-id'],
      );
      await driver.execute(
        `INSERT OR REPLACE INTO sync_cursor (id, library_id, epoch, library_seq, updated_at)
         VALUES (1, 'library-secret-id', 2, 42, ?)`,
        [now],
      );
      await driver.execute(
        `INSERT OR REPLACE INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, envelope_json, created_at)
         VALUES ('op-1', 'library-secret-id', ?, 'replica-1', 1, '{}', ?)`,
        [plan.id, now],
      );
    };
    const syncCount = async (table: string): Promise<number> => {
      const rows = await driver.query<{ total: number }>(`SELECT COUNT(*) AS total FROM ${table}`);
      return Number(rows[0]?.total ?? 0);
    };
    await seedSyncState();
    await driver.execute(
      `INSERT INTO drafts (id, plan_id, base_version_id, version_no, payload_json, issues_json, ai_reply, reply,
         source_channel, status, created_at, updated_at, expires_at, adopted_version_id, author_account_id)
       VALUES ('draft_private_backup', ?, NULL, 0, '{}', NULL, NULL, '保留', 'manual', 'pending', ?, ?, ?, NULL, 'account-secret-id')`,
      [plan.id, now, now, now],
    );

    // 导出：同步表不出现；业务表中的真实账号 ID 被剥离为占位 / 空值。
    const backup = JSON.parse((await app.data.exportBackup()).json) as {
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    for (const table of syncTables) expect(backup.tables[table]).toBeUndefined();
    expect(JSON.stringify(backup)).not.toContain('library-secret-id');
    expect(JSON.stringify(backup)).not.toContain('account-secret-id');
    expect(backup.tables['plans']?.[0]?.['owner_user_id']).toBe('local-owner');
    expect(backup.tables['plan_member_accounts']?.[0]).toMatchObject({
      user_id: null,
      contact_type: 'none',
      contact_value: null,
    });
    // 私有草稿会随备份保留正文与时间戳，但作者账号归属不进备份（恢复后草稿回到无归属状态）。
    expect(backup.tables['drafts']?.[0]).toMatchObject({ id: 'draft_private_backup', reply: '保留' });
    expect(backup.tables['drafts']?.[0]).not.toHaveProperty('author_account_id');

    const expectResetSyncTables = async (expectedGeneration: number): Promise<void> => {
      const bindingRows = await driver.query<Record<string, unknown>>(
        'SELECT state, library_id, account_id, binding_generation FROM sync_binding WHERE id = 1',
      );
      expect(bindingRows[0]).toEqual({
        state: 'unbound',
        library_id: null,
        account_id: null,
        binding_generation: expectedGeneration,
      });
      for (const table of syncTables.filter((name) => name !== 'sync_binding')) {
        expect(await syncCount(table)).toBe(0);
      }
    };

    // 恢复备份：业务数据恢复，同步表清空并重建未绑定行，绑定代次单调递增。
    await app.data.restoreBackup(JSON.stringify(backup));
    await expectResetSyncTables(2);
    const restoredAccount = await driver.query<Record<string, unknown>>(
      'SELECT user_id, contact_type, contact_value FROM plan_member_accounts WHERE plan_id = ?',
      [plan.id],
    );
    expect(restoredAccount[0]).toEqual({ user_id: null, contact_type: 'none', contact_value: null });
    const restoredDraft = await driver.query<Record<string, unknown>>(
      'SELECT id, reply, author_account_id FROM drafts WHERE id = ?',
      ['draft_private_backup'],
    );
    expect(restoredDraft[0]).toEqual({ id: 'draft_private_backup', reply: '保留', author_account_id: null });

    // 两条清空入口都统一清理同步表，并保留递增代次的未绑定行。
    await seedSyncState();
    await app.workspace.deleteAllData();
    await expectResetSyncTables(2);

    await seedSyncState();
    await app.data.clearAllData();
    await expectResetSyncTables(2);
  });

  it('v2 backup records metadata-only (undownloaded/missing) attachments in missingFiles without failing', async () => {
    const { app, files } = await openApp();
    const plan = await app.plans.create({
      title: '按需附件备份', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const bytes = new TextEncoder().encode('on-demand-attachment');
    const meta = await app.attachments.add({
      planId: plan.id, fileName: '按需.png', mimeType: 'image/png', bytes,
    });
    // 模拟“元数据已同步、内容尚未下载 / 缺失”。
    await files.delete(meta.id);

    const backup = await app.data.exportBackup();
    const parsed = JSON.parse(backup.json) as {
      formatVersion: number;
      files: Record<string, string>;
      missingFiles: string[];
      tables: { attachments: Array<Record<string, unknown>> };
    };
    expect(parsed.formatVersion).toBe(2);
    expect(parsed.files[meta.id]).toBeUndefined();
    expect(parsed.missingFiles).toEqual([meta.id]);
    expect(parsed.tables.attachments).toHaveLength(1);

    await app.workspace.deleteAllData();
    const restored = await app.data.restoreBackup(backup.json);
    expect(restored.restored).toBe(true);
    expect(restored.attachments).toBe(1);
    expect(restored.missingAttachments).toBe(1);
    expect(await app.attachments.listByPlan(plan.id)).toHaveLength(1);
    expect(await files.listIds()).toEqual([]);
    await expect(app.attachments.read(meta.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('v2 import validates attachment hash and rejects tampered content without touching current data', async () => {
    const { app, files, store } = await openApp();
    const plan = await app.plans.create({
      title: '哈希校验备份', origin: '', destinations: [], travelers: 1, preferences: {},
    });
    const bytes = new TextEncoder().encode('original-attachment-bytes');
    const meta = await app.attachments.add({
      planId: plan.id, fileName: '原图.png', mimeType: 'image/png', bytes,
    });
    const backup = await app.data.exportBackup();
    const parsed = JSON.parse(backup.json) as {
      files: Record<string, string>;
      missingFiles: string[];
    };

    const tampered = structuredClone(parsed);
    tampered.files[meta.id] = encodeBase64(new TextEncoder().encode('tampered-attachment-bytes'));
    await expect(app.data.restoreBackup(JSON.stringify(tampered))).rejects.toThrow('哈希不一致');
    expect((await app.attachments.read(meta.id)).bytes).toEqual(bytes);
    expect(await files.listIds()).toEqual([meta.id]);

    // v2 missingFiles 与 files 同时包含同一附件 → 拒绝（语义矛盾）。
    const contradictory = structuredClone(parsed);
    contradictory.missingFiles = [meta.id];
    await expect(app.data.restoreBackup(JSON.stringify(contradictory))).rejects.toThrow('同时标记');
    expect((await store.attachments.listByPlan(plan.id)).map((item) => item.id)).toEqual([meta.id]);
  });
});
