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

function minimalTrip(title: string) {
  return {
    contract_version: '2.0', renderer_version: '1.5', title,
    meta: {
      travelers: 1, origin: '上海', destinations: ['杭州'], date_from: '2026-05-01',
      date_to: '2026-05-02', days: 2, nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] }, stays: [], reminders: [],
    days: [
      { day_no: 1, date: '2026-05-01', title: '第一天', place_keys: [], slots: { morning: '西湖', afternoon: '灵隐', evening: '休息' } },
    ],
    places: [], place_infos: {}, ratings: {}, meals: {}, segments: [], transit_details: {}, budget_items: [],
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

describe('local unified data model migration (v2)', () => {
  it('migrates v1 data to pointer/split-member/version-metadata/attachment schema', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-mig-'));
    tempDirs.push(dir);
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(driver);
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS.filter((item) => item.version === 1));

    const createdAt = '2026-01-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, date_from, date_to, travelers,
        budget_min, budget_max, preferences_json, accommodation_standard, member_roles_json,
        notes, owner_user_id, revision, deleted_at, created_at, updated_at)
       VALUES ('p1', '旧计划', '上海', '["杭州"]', NULL, NULL, 1, NULL, NULL, '{}', NULL, '[]',
        NULL, 'local-owner', 2, NULL, ?, ?)`,
      [createdAt, createdAt],
    );
    await driver.execute(
      `INSERT INTO plan_members (plan_id, member_id, user_id, display_name, role, avatar_url,
        contact_type, contact_value, joined_at, seq, status)
       VALUES ('p1', 'm1', 'local-owner', '我', 'owner', NULL, 'none', NULL, ?, 1, 'active')`,
      [createdAt],
    );
    await driver.execute(
      `INSERT INTO plan_members (plan_id, member_id, user_id, display_name, role, avatar_url,
        contact_type, contact_value, joined_at, seq, status)
       VALUES ('p1', 'm2', 'account-xyz', '好友', 'participant', NULL, 'phone', '13800000000', ?, 2, 'active')`,
      [createdAt],
    );
    const versionColumns = `(id, plan_id, version_no, data_json, phases_json, fingerprint,
      contract_version, renderer_version, source, import_level, import_report_json, is_active,
      created_by, note, title, day_count, created_at)`;
    await driver.execute(
      `INSERT INTO itinerary_versions ${versionColumns}
       VALUES ('v1', 'p1', 1, '{}', '[]', 'sha256:old1', '2.0', '1.5', 'manual', NULL, NULL, 1, 'local-owner', NULL, '旧版', 1, ?)`,
      [createdAt],
    );
    await driver.execute(
      `INSERT INTO itinerary_versions ${versionColumns}
       VALUES ('v2', 'p1', 2, '{}', '[]', 'sha256:old2', '2.0', '1.5', 'manual', '', NULL, 1, 'local-owner', NULL, '新版', 1, ?)`,
      [createdAt],
    );
    await driver.execute(
      `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, created_at)
       VALUES ('a1', 'p1', NULL, 'old.png', 'image/png', 12, ?)`,
      [createdAt],
    );

    await migrate(driver, LOCAL_MIGRATIONS);

    const planRows = await driver.query<Record<string, unknown>>('SELECT * FROM plans WHERE id = ?', ['p1']);
    expect(planRows[0]?.['active_version_id']).toBe('v2');

    const memberColumns = (await driver.query<{ name: string }>('PRAGMA table_info(plan_members)')).map((row) => row.name);
    expect(memberColumns).not.toContain('user_id');
    expect(memberColumns).not.toContain('contact_type');
    const accounts = await driver.query<Record<string, unknown>>(
      'SELECT * FROM plan_member_accounts WHERE plan_id = ? ORDER BY member_id',
      ['p1'],
    );
    expect(accounts.map((row) => [row['member_id'], row['user_id'], row['contact_type'], row['contact_value']])).toEqual([
      ['m1', 'local-owner', 'none', null],
      ['m2', 'account-xyz', 'phone', '13800000000'],
    ]);

    const versions = await driver.query<Record<string, unknown>>(
      'SELECT * FROM itinerary_versions WHERE plan_id = ? ORDER BY id',
      ['p1'],
    );
    expect(versions).toHaveLength(2);
    for (const version of versions) {
      expect(version['is_active']).toBeUndefined();
      expect(version['import_level']).toBe('L0');
      expect(version['display_order']).toBe(version['version_no']);
      expect(version['derived_from_version_id']).toBeNull();
      expect(version['deleted_at']).toBeNull();
    }

    // 解除 (plan_id, version_no) 唯一约束：允许同 version_no 的派生/展示版本并存。
    await driver.execute(
      `INSERT INTO itinerary_versions (id, plan_id, version_no, display_order, data_json, phases_json,
        fingerprint, contract_version, renderer_version, source, import_level, import_report_json,
        derived_from_version_id, created_by, note, title, day_count, deleted_at, created_at)
       VALUES ('v3', 'p1', 2, 2, '{}', '[]', 'sha256:new', '2.0', '1.5', 'manual', 'L1', NULL,
        'v2', 'local-owner', NULL, '派生的同号版本', 1, NULL, ?)`,
      [createdAt],
    );
    const duplicateNo = await driver.query<{ total: number }>(
      'SELECT COUNT(*) AS total FROM itinerary_versions WHERE plan_id = ? AND version_no = 2',
      ['p1'],
    );
    expect(Number(duplicateNo[0]?.total)).toBe(2);

    const attachmentColumns = (await driver.query<{ name: string }>('PRAGMA table_info(attachments)')).map((row) => row.name);
    expect(attachmentColumns).toEqual(expect.arrayContaining(['sha256', 'deleted_at']));
    const attachmentRows = await driver.query<Record<string, unknown>>('SELECT * FROM attachments WHERE id = ?', ['a1']);
    expect(attachmentRows[0]?.['sha256']).toBeNull();
    expect(attachmentRows[0]?.['deleted_at']).toBeNull();
  });

  it('rolls back the whole v2 migration and rejects invalid legacy import_level values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-mig-bad-'));
    tempDirs.push(dir);
    const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
    drivers.push(driver);
    await driver.open();
    await migrate(driver, LOCAL_MIGRATIONS.filter((item) => item.version === 1));
    const createdAt = '2026-01-01T00:00:00.000Z';
    await driver.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
        member_roles_json, owner_user_id, revision, created_at, updated_at)
       VALUES ('p1', '坏数据', '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
      [createdAt, createdAt],
    );
    await driver.execute(
      `INSERT INTO itinerary_versions (id, plan_id, version_no, data_json, phases_json, fingerprint,
        contract_version, renderer_version, source, import_level, is_active, created_by, title,
        day_count, created_at)
       VALUES ('v-bad', 'p1', 1, '{}', '[]', 'sha256:bad', '2.0', '1.5', 'manual', 'L9', 1,
        'local-owner', '坏版本', 0, ?)`,
      [createdAt],
    );

    await expect(migrate(driver, LOCAL_MIGRATIONS)).rejects.toThrow();
    const version = await driver.query<{ user_version: number }>('PRAGMA user_version');
    expect(version[0]?.user_version).toBe(1);
    const planColumns = (await driver.query<{ name: string }>('PRAGMA table_info(plans)')).map((row) => row.name);
    expect(planColumns).not.toContain('active_version_id');
    const versionColumns = (await driver.query<{ name: string }>('PRAGMA table_info(itinerary_versions)')).map((row) => row.name);
    expect(versionColumns).toContain('is_active');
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

  it('imports legacy v1 backups (old columns) and strips account links', async () => {
    const { app, store } = await openApp();
    const createdAt = '2026-01-01T00:00:00.000Z';
    const legacySnapshot = {
      format: 'tripatlas-local-backup',
      formatVersion: 1,
      exportedAt: createdAt,
      workspace: { id: 'local', name: '我的旅行空间', createdAt, mode: 'local' },
      tables: {
        plans: [{
          id: 'p-old', title: '旧备份计划', origin: '上海', destinations_json: '["杭州"]',
          date_from: null, date_to: null, travelers: 1, budget_min: null, budget_max: null,
          preferences_json: '{}', accommodation_standard: null, member_roles_json: '[]', notes: null,
          owner_user_id: 'real-account-id', revision: 1, deleted_at: null,
          created_at: createdAt, updated_at: createdAt,
        }],
        plan_members: [
          {
            plan_id: 'p-old', member_id: 'm-old', user_id: 'real-account-id', display_name: '我',
            role: 'owner', avatar_url: null, contact_type: 'email', contact_value: 'me@example.com',
            joined_at: createdAt, seq: 1, status: 'active',
          },
        ],
        itinerary_versions: [{
          id: 'v-old-1', plan_id: 'p-old', version_no: 1, data_json: JSON.stringify(minimalTrip('旧备份版本')),
          phases_json: '[]', fingerprint: 'sha256:legacy', contract_version: '2.0', renderer_version: '1.5',
          source: 'manual', import_level: null, import_report_json: null, is_active: 1,
          created_by: 'local-owner', note: null, title: '旧备份版本', day_count: 1, created_at: createdAt,
        }],
        attachments: [],
        meta: [],
      },
    };
    const parsed = JSON.parse(JSON.stringify(legacySnapshot)) as {
      tables: Record<string, unknown[]>;
    };
    parsed.tables['attachments'] = [
      {
        id: 'att-old', plan_id: 'p-old', expense_id: null, file_name: 'old.png', mime_type: 'image/png',
        byte_size: 3, created_at: createdAt,
      },
    ];
    const snapshotWithFile = parsed as unknown as Record<string, unknown>;
    snapshotWithFile['files'] = { 'att-old': encodeBase64(new TextEncoder().encode('abc')) };

    const restored = await app.data.restoreBackup(JSON.stringify(snapshotWithFile));
    expect(restored.restored).toBe(true);

    const planRows = await store.plans.list(true);
    expect(planRows[0]?.owner_user_id).toBe('local-owner');
    const members = await store.members.listByPlan('p-old');
    expect(members[0]?.userId).toBeUndefined();
    expect(members[0]?.contactType).toBe('none');
    expect(members[0]?.contactValue).toBeUndefined();
    const active = await app.itinerary.getActive('p-old');
    expect(active?.id).toBe('v-old-1');
    expect(active?.isActive).toBe(true);
    expect(active?.displayOrder).toBe(1);
    expect(active?.importLevel).toBe('L0');
    const attachments = await store.attachments.listByPlan('p-old');
    expect(attachments[0]?.sha256).toBe(createHash('sha256').update(Buffer.from('abc')).digest('hex'));
    expect(restored.missingAttachments).toBe(0);
    expect(await app.attachments.read('att-old')).toMatchObject({ attachment: { id: 'att-old' } });

    // 新格式备份包含拆分后的表，且恢复同样剥离账号链接。
    const exported = JSON.parse((await app.data.exportBackup()).json) as {
      tables: Record<string, Array<Record<string, unknown>>>;
    };
    expect(exported.tables['plan_member_accounts']).toHaveLength(1);
    expect(exported.tables['plan_members']?.[0]).not.toHaveProperty('user_id');
    expect(exported.tables['itinerary_versions']?.[0]).toHaveProperty('display_order');
    expect(exported.tables['itinerary_versions']?.[0]).not.toHaveProperty('is_active');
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
    ];
    const existingTables = (
      await driver.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    ).map((row) => row.name);
    for (const table of syncTables) expect(existingTables).toContain(table);

    const now = '2026-01-01T00:00:00.000Z';
    const seedSyncState = async () => {
      await driver.execute(
        `INSERT OR REPLACE INTO sync_binding (id, state, library_id, account_id, epoch, binding_generation, replica_id, updated_at)
         VALUES (1, 'bound', 'library-secret-id', 'account-secret-id', 2, 1, 'replica-1', ?)`,
        [now],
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
