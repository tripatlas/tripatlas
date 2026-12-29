import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@tripatlas/core/contract';
import type { SyncChangeEvent, SyncPort } from '@tripatlas/core';
import { SYNC_MERGE_RULES_VERSION, SYNC_PROTOCOL_VERSION, applyOp, authorOp, createMergeState, exportSnapshot, hashCanonicalValue, type SyncOp } from '@tripatlas/sync';

import {
  createDefaultBoundCommands,
  createMemoryAttachmentFileStore,
  createSqliteOperatorBindingProvider,
  createSqliteWorkspaceReset,
  createSqliteWorkspaceStore,
  createSyncCoordinator,
  createSyncPort,
  exportLocalRegisters,
  LocalRegisterExportError,
  LOCAL_MIGRATIONS,
  migrate,
  SyncPortError,
} from '../src/index.js';
import { createSqliteMaintenanceCoordinator } from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import type { DeviceBindingRegistryPort, SqliteDriver, SqliteWorkspaceReset, SqlValue } from '../src/index.js';
import { FakeSyncServerTransport, InMemorySyncCredentialStore } from './support/syncDoubles.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

const NOW = '2026-01-01T00:00:00.000Z';
const INSTANCE = 'inst-1';
const SERVER = 'https://sync.test';

function protocolOk(): { status: number; json: unknown } {
  return {
    status: 200,
    json: {
      instance_id: INSTANCE,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      minClientVersion: '0.2.0',
    },
  };
}

function snapshotBody(
  libraryId = 'lib-1',
  epoch = 1,
  librarySeq = 0,
): { status: number; json: unknown } {
  const snapshot = exportSnapshot(createMergeState({ libraryId }));
  return {
    status: 200,
    json: {
      library_id: libraryId,
      epoch,
      library_seq: librarySeq,
      purge_watermark: 0,
      protocol_version: SYNC_PROTOCOL_VERSION,
      merge_rules_version: SYNC_MERGE_RULES_VERSION,
      state_hash: hashCanonicalValue(snapshot),
      snapshot,
    },
  };
}

async function seedPlan(driver: SqliteDriver, planId: string, opts: { withAttachment?: boolean } = {}): Promise<void> {
  await driver.execute(
    `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json, member_roles_json, owner_user_id, revision, created_at, updated_at)
     VALUES (?, '标题', '上海', '["杭州"]', 2, '{}', '[]', 'local-owner', 0, ?, ?)`,
    [planId, NOW, NOW],
  );
  await driver.execute(
    `INSERT INTO plan_members (plan_id, member_id, role, display_name, joined_at, seq, status)
     VALUES (?, 'm-owner', 'owner', '所有者', ?, 1, 'active')`,
    [planId, NOW],
  );
  if (opts.withAttachment) {
    await driver.execute(
      `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
       VALUES ('att-1', ?, NULL, 'a.txt', 'text/plain', 3, ?, ?, NULL)`,
      [planId, sha256Hex('abc'), NOW],
    );
  }
}

interface Harness {
  driver: SqliteDriver;
  transport: FakeSyncServerTransport;
  credentials: InMemorySyncCredentialStore;
  attachmentFiles: ReturnType<typeof createMemoryAttachmentFileStore>;
  maintenanceReasons: string[];
  port: SyncPort;
  workspaceReset?: SqliteWorkspaceReset;
  seed(planId: string, opts?: { withAttachment?: boolean }): Promise<void>;
  bindBound(planId: string): Promise<void>;
  count(sql: string, params?: readonly SqlValue[]): Promise<number>;
  registerLogin(accountId?: string): void;
}

async function createHarness(
  deviceBindingRegistry?: DeviceBindingRegistryPort,
  options: { spaceId?: string; workspaceReset?: boolean } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-syncport-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);

  const transport = new FakeSyncServerTransport();
  transport.onGet('/api/sync/v1/snapshot', () => snapshotBody());
  const credentials = new InMemorySyncCredentialStore();
  const attachmentFiles = createMemoryAttachmentFileStore();
  const store = createSqliteWorkspaceStore(driver);
  const clock = { nowIso: () => NOW };
  const boundCommands = createDefaultBoundCommands(driver, () => NOW);
  const realMaintenance = createSqliteMaintenanceCoordinator(driver, { now: () => NOW });
  const maintenanceReasons: string[] = [];
  const maintenance = {
    ...realMaintenance,
    runExclusive<T>(reason: string, fn: (state: Awaited<ReturnType<typeof realMaintenance.getState>>) => Promise<T>): Promise<T> {
      maintenanceReasons.push(reason);
      return realMaintenance.runExclusive(reason, fn);
    },
  };
  const coordinator = createSyncCoordinator({
    driver, maintenance, transport, boundCommands, clock, random: () => 0.5, clientVersion: '0.2.0',
  });
  const spaceId = options.spaceId ?? (deviceBindingRegistry ? 'space_current' : undefined);
  const workspaceReset = options.workspaceReset ? createSqliteWorkspaceReset({
    driver, files: attachmentFiles, credentials, clock, instanceId: INSTANCE, ...(spaceId ? { spaceId } : {}),
  }) : undefined;
  const port = createSyncPort({
    driver, coordinator, boundCommands, transport, credentials, maintenance, clock,
    attachmentFiles, store, operatorBinding: createSqliteOperatorBindingProvider(driver),
    instanceId: INSTANCE, clientVersion: '0.2.0', random: () => 0.5,
    ...(deviceBindingRegistry ? { deviceBindingRegistry } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(workspaceReset ? { workspaceReset } : {}),
  });

  return {
    driver,
    transport,
    credentials,
    attachmentFiles,
    maintenanceReasons,
    port,
    ...(workspaceReset ? { workspaceReset } : {}),
    async seed(planId, opts) {
      await seedPlan(driver, planId, opts);
      if (opts?.withAttachment) await attachmentFiles.put('att-1', new TextEncoder().encode('abc'));
    },
    async bindBound(planId) {
      await driver.execute(
        `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation, replica_id, bound_at, updated_at, read_only)
         VALUES (1, 'bound', 'lib-1', 'acct-1', ?, 1, 2, 'replica-local', ?, ?, 0)`,
        [INSTANCE, NOW, NOW],
      );
      void planId;
    },
    async count(sql, params = []) {
      const rows = await driver.query<Row>(sql, params);
      return Number(rows[0]?.['total'] ?? 0);
    },
    registerLogin() {
      transport.onPost('/api/auth/login', () => ({ status: 200, json: { token: 'sess-token', user: { id: 'acct-1', displayName: 'A', email: 'a@b.c' } } }));
      transport.onPost('/api/auth/device-credentials', () => ({ status: 200, json: { credential: { id: 'dev-1', label: '本机' }, token: 'dev-token' } }));
    },
  };
}

describe('localRegisterExport', () => {
  it('含匿名成员/回收站/多版本/账单/附件的空间通过 validateRegisterValue，两次导出哈希一致', async () => {
    const h = await createHarness();
    await seedPlan(h.driver, 'plan-full', { withAttachment: true });
    await h.driver.execute(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, joined_at, seq, status)
       VALUES ('plan-full', 'm-anon', 'participant', '匿名成员', ?, 2, 'active')`,
      [NOW],
    );
    await h.driver.execute(
      `INSERT INTO itinerary_versions (id, plan_id, version_no, display_order, data_json, phases_json, fingerprint, contract_version, renderer_version, source, import_level, title, day_count, deleted_at, created_at)
       VALUES ('v1', 'plan-full', 1, 1, '{}', '[]', ?, '2.0', '1.5', 'manual', 'L0', 'v1', 1, NULL, ?)`,
      [`sha256:${sha256Hex('v1')}`, NOW],
    );
    await h.driver.execute(
      `INSERT INTO itinerary_versions (id, plan_id, version_no, display_order, data_json, phases_json, fingerprint, contract_version, renderer_version, source, import_level, title, day_count, deleted_at, created_at)
       VALUES ('v2', 'plan-full', 2, 2, '{}', '[]', ?, '2.0', '1.5', 'manual', 'L0', 'v2', 1, ?, ?)`,
      [`sha256:${sha256Hex('v2')}`, NOW, NOW],
    );
    await h.driver.execute(
      `INSERT INTO expenses (id, plan_id, occurred_on, category, payment_method, payer_id, amount, amount_cny, currency, unit_basis, unit_price, quantity, split_mode, participants_json, shares_json, receipts_json, created_at, updated_at)
       VALUES ('e1','plan-full','2026-01-01','餐饮','微信','m-owner',1000,1000,'CNY','per_group',1000,'1','equal','["m-owner"]','{}','[]',?,?)`,
      [NOW, NOW],
    );
    // 回收站计划（含 owner，仅软删除）。
    await seedPlan(h.driver, 'plan-trash');
    await h.driver.execute('UPDATE plans SET deleted_at = ? WHERE id = ?', [NOW, 'plan-trash']);

    const first = await exportLocalRegisters(h.driver);
    const second = await exportLocalRegisters(h.driver);
    expect(first.planIds).toEqual(expect.arrayContaining(['plan-full', 'plan-trash']));
    expect(first.registersByPlan['plan-full']!.length).toBeGreaterThan(0);
    expect(first.manifestHash).toBe(second.manifestHash);
    expect(first.blobRefs).toHaveLength(1);
  });

  it('导出保留行程快照的 kind 与 derivedFromVersionId', async () => {
    const h = await createHarness();
    await seedPlan(h.driver, 'plan-snap');
    await h.driver.execute(
      `INSERT INTO itinerary_versions (id, plan_id, kind, version_no, display_order, data_json, phases_json,
         fingerprint, contract_version, renderer_version, source, import_level, title, day_count, deleted_at, created_at)
       VALUES ('ver-base', 'plan-snap', 'version', 1, 1, '{}', '[]', ?, '2.0', '1.5', 'manual', 'L0', '基线', 1, NULL, ?)`,
      [`sha256:${sha256Hex('ver-base')}`, NOW],
    );
    await h.driver.execute(
      `INSERT INTO itinerary_versions (id, plan_id, kind, version_no, display_order, data_json, phases_json,
         fingerprint, contract_version, renderer_version, source, import_level, title, day_count, deleted_at, created_at,
         derived_from_version_id, archive_kind, archive_name, archive_trigger)
       VALUES ('snap-1', 'plan-snap', 'snapshot', NULL, 0, '{}', '[]', ?, '2.0', '1.5', 'manual', 'L0', '快照', 1, NULL, ?,
         'ver-base', 'named', '存档', 'draft_apply')`,
      [`sha256:${sha256Hex('snap-1')}`, NOW],
    );

    const exported = await exportLocalRegisters(h.driver);
    const base = exported.localPlans['plan-snap']?.['itineraryVersion/ver-base/content'] as Record<string, unknown>;
    const snapshot = exported.localPlans['plan-snap']?.['itineraryVersion/snap-1/content'] as Record<string, unknown>;
    expect(base['kind']).toBe('version');
    expect(base).not.toHaveProperty('derivedFromVersionId');
    expect(snapshot).toMatchObject({
      kind: 'snapshot',
      derivedFromVersionId: 'ver-base',
      archiveKind: 'named',
      archiveName: '存档',
      archiveTrigger: 'draft_apply',
    });
  });

  it('owner 缺失与多 owner 返回明确错误码', async () => {
    const h = await createHarness();
    // 无 owner。
    await h.driver.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json, member_roles_json, owner_user_id, revision, created_at, updated_at)
       VALUES ('p-no-owner','t','', '[]',1,'{}','[]','local-owner',0,?,?)`,
      [NOW, NOW],
    );
    await h.driver.execute(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, joined_at, seq, status) VALUES ('p-no-owner','m1','participant','x',?,1,'active')`,
      [NOW],
    );
    await expect(exportLocalRegisters(h.driver)).rejects.toMatchObject({ code: 'MISSING_LOCAL_OWNER' });

    // 多 owner。
    await h.driver.execute("UPDATE plan_members SET role = 'owner' WHERE plan_id = 'p-no-owner' AND member_id = 'm1'");
    await h.driver.execute(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, joined_at, seq, status) VALUES ('p-no-owner','m2','owner','y',?,2,'active')`,
      [NOW],
    );
    await expect(exportLocalRegisters(h.driver)).rejects.toBeInstanceOf(LocalRegisterExportError);
    await expect(exportLocalRegisters(h.driver)).rejects.toMatchObject({ code: 'MULTIPLE_LOCAL_OWNERS' });
  });

  it('blobRefs 过滤已软删除附件，同一 sha256 优先活跃附件', async () => {
    const h = await createHarness();
    await seedPlan(h.driver, 'plan-1');
    const activeSha = sha256Hex('active');
    const deletedOnlySha = sha256Hex('deleted-only');
    const insertAttachment = async (
      id: string,
      sha: string,
      deletedAt: string | null,
    ): Promise<void> => {
      await h.driver.execute(
        `INSERT INTO attachments (id, plan_id, expense_id, file_name, mime_type, byte_size, sha256, created_at, deleted_at)
         VALUES (?, 'plan-1', NULL, 'a.txt', 'text/plain', 3, ?, ?, ?)`,
        [id, sha, NOW, deletedAt],
      );
    };
    // 墓碑 id 字典序更小：若未过滤墓碑会先选中已删除附件，导致首次绑定 BLOB_BYTES_MISSING。
    await insertAttachment('att-000-deleted', activeSha, NOW);
    await insertAttachment('att-zzz-active', activeSha, null);
    await insertAttachment('att-deleted-only', deletedOnlySha, NOW);

    const exported = await exportLocalRegisters(h.driver);
    expect(exported.blobRefs).toEqual([
      {
        sha256: activeSha,
        byteSize: 3,
        mimeType: 'text/plain',
        attachmentId: 'att-zzz-active',
        planId: 'plan-1',
      },
    ]);
  });

  it('小数指数写法转规范十进制字符串；本地 JSON 列损坏时明确报错而非静默降级', async () => {
    const h = await createHarness();
    await seedPlan(h.driver, 'plan-num');
    await h.driver.execute(
      `INSERT INTO expenses (id, plan_id, occurred_on, category, payment_method, payer_id, amount, amount_cny, currency, fx_rate, unit_basis, unit_price, quantity, split_mode, participants_json, shares_json, receipts_json, created_at, updated_at)
       VALUES ('e1','plan-num','2026-01-01','餐饮','微信','m-owner',1000,1000,'CNY',?, 'per_group',1000,?,'equal','["m-owner"]','{"m-owner":1000}','[]',?,?)`,
      [1e-7, 1e21, NOW, NOW],
    );
    const exported = await exportLocalRegisters(h.driver);
    const revision = exported.localPlans['plan-num']?.['expense/e1/revision'] as Record<string, unknown>;
    expect(revision['fxRate']).toBe('0.0000001');
    expect(revision['quantity']).toBe('1000000000000000000000');

    await h.driver.execute("UPDATE plans SET preferences_json = '{broken' WHERE id = 'plan-num'");
    await expect(exportLocalRegisters(h.driver)).rejects.toMatchObject({ code: 'INVALID_REGISTER_VALUE' });
  });
});

describe('SyncPort 绑定会话', () => {
  it('beginBind 产出 manifest_hash/stats/conflictsIntroduced/quota/确认文案，两次导出哈希一致', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({
      status: 200,
      json: {
        preview_token: 'pt1', preview_hash: 'ph1',
        stats: { localPlans: 1, remoteOnlyPlans: 0, localOnlyPlans: 1, sameIdPlans: 0, baselineOps: 2, equalRegisters: 0, localOnlyRegisters: 5, concurrentRegisters: 0 },
        conflicts_introduced: 0, quota: { max_storage_bytes: 10_000_000, max_blobs: 100 }, expires_at: NOW,
      },
    }));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();
    expect(preview.manifestHash.length).toBe(64);
    expect(preview.stats.localPlans).toBe(1);
    expect(preview.quota.maxStorageBytes).toBe(10_000_000);
    expect(preview.stagedBlobCount).toBe(1);
    expect(preview.confirmation.title.length).toBeGreaterThan(0);
    expect(preview.confirmation.points.length).toBeGreaterThan(0);

    const a = await exportLocalRegisters(h.driver);
    const b = await exportLocalRegisters(h.driver);
    expect(a.manifestHash).toBe(preview.manifestHash);
    expect(a.manifestHash).toBe(b.manifestHash);
  });

  it('confirmBind 成功：先暂存 blob 后 confirm，绑定态/代次/replica_id/runtime 正确', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({
      status: 200,
      json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW },
    }));
    h.transport.onPost('/api/sync/v1/bind/bs1/blobs', () => ({ status: 204 }));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({
      status: 200,
      json: { library_id: 'lib-1', epoch: 3, library_seq: 7, bound_plan_ids: ['plan-1'], baseline_ops: 2, conflicts: [], idempotent: false },
    }));
    h.transport.onGet('/api/sync/v1/snapshot', () => snapshotBody('lib-1', 3, 7));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();
    const result = await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash });
    expect(result.libraryId).toBe('lib-1');

    // 绑定态、代次 +1、replica_id 生成、runtime idle。
    const binding = await h.driver.query<Row>('SELECT state, binding_generation, replica_id, library_id, epoch FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('bound');
    expect(Number(binding[0]?.['binding_generation'])).toBe(1);
    expect(typeof binding[0]?.['replica_id']).toBe('string');
    expect(String(binding[0]?.['replica_id'])).toMatch(/^replica-inst-1-/);
    expect(Number(binding[0]?.['epoch'])).toBe(3);
    const runtime = await h.driver.query<Row>('SELECT state FROM sync_runtime_state WHERE id = 1');
    expect(runtime[0]?.['state']).toBe('idle');
    // 绑定后以服务端快照初始化权威基线与游标。
    const meta = await h.driver.query<Row>('SELECT epoch, library_seq, protocol_version, merge_rules_version FROM sync_snapshot_meta WHERE id = 1');
    expect(Number(meta[0]?.['epoch'])).toBe(3);
    expect(Number(meta[0]?.['library_seq'])).toBe(7);
    expect(Number(meta[0]?.['protocol_version'])).toBe(SYNC_PROTOCOL_VERSION);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(1);
    const cursor = await h.driver.query<Row>('SELECT epoch, library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(cursor[0]?.['epoch'])).toBe(3);
    expect(Number(cursor[0]?.['library_seq'])).toBe(7);
    expect(h.maintenanceReasons).toContain('bind');

    // 顺序：blob 暂存在 confirm 之前。
    const paths = h.transport.requests.map((r) => r.path);
    const blobIndex = paths.indexOf('/api/sync/v1/bind/bs1/blobs');
    const confirmIndex = paths.indexOf('/api/sync/v1/bind/confirm');
    expect(blobIndex).toBeGreaterThanOrEqual(0);
    expect(blobIndex).toBeLessThan(confirmIndex);
    // 发件箱零新增（基线操作在服务端日志，不入本地发件箱）。
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);
  });

  it('预览后本地修改计划时 confirmBind 返回 PREVIEW_STALE，不确认绑定且会话作废', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({
      status: 200,
      json: { library_id: 'lib-1', epoch: 3, library_seq: 7, bound_plan_ids: ['plan-1'], baseline_ops: 0, conflicts: [], idempotent: false },
    }));
    h.transport.onGet('/api/sync/v1/snapshot', () => snapshotBody('lib-1', 3, 7));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();

    await h.driver.execute("UPDATE plans SET title = '预览后修改' WHERE id = 'plan-1'");
    const fresh = await exportLocalRegisters(h.driver);
    expect(fresh.manifestHash).not.toBe(preview.manifestHash);

    const error = await h.port
      .confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('PREVIEW_STALE');
    expect((error as SyncPortError).details).toMatchObject({
      expectedManifestHash: preview.manifestHash,
      actualManifestHash: fresh.manifestHash,
    });
    expect(h.transport.requests.some((r) => r.path === '/api/sync/v1/bind/confirm')).toBe(false);
    expect(await h.count("SELECT COUNT(*) AS total FROM sync_binding WHERE state = 'bound'")).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    expect(await h.driver.query<Row>("SELECT title FROM plans WHERE id = 'plan-1'")).toEqual([{ title: '预览后修改' }]);

    // 旧会话已作废。
    await expect(
      h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash }),
    ).rejects.toMatchObject({ code: 'BIND_SESSION_NOT_FOUND' });

    // 重新预览使用最新清单哈希，确认后绑定成功并保留本地修改。
    const repreview = await h.port.beginBind();
    expect(repreview.manifestHash).toBe(fresh.manifestHash);
    const result = await h.port.confirmBind({ bindingSessionId: repreview.bindingSessionId, previewHash: repreview.previewHash });
    expect(result.libraryId).toBe('lib-1');
    expect((await h.port.readStatus()).binding).toBe('bound');
  });

  it('切换空间不能使用旧预览，原空间代次变化后也不能提交旧预览', async () => {
    const first = await createHarness(undefined, { spaceId: 'space_a' });
    const second = await createHarness(undefined, { spaceId: 'space_b' });
    for (const h of [first, second]) {
      h.transport.onGet('/api/sync/v1/protocol', protocolOk);
      await h.port.connect(SERVER);
    }
    first.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1' } }));
    first.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_hash: 'ph1' } }));
    const preview = await first.port.beginBind();
    const input = { bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash };

    await expect(second.port.confirmBind(input)).rejects.toMatchObject({ code: 'BIND_SESSION_NOT_FOUND' });
    expect(second.transport.count('POST', '/api/sync/v1/bind/confirm')).toBe(0);

    // 同样的业务清单不能让已跨代的确认通过。
    const store = createSqliteWorkspaceStore(first.driver);
    await store.clearAll();
    await expect(first.port.confirmBind(input)).rejects.toMatchObject({ code: 'PREVIEW_STALE' });
    await expect(first.port.confirmBind(input)).rejects.toMatchObject({ code: 'BIND_SESSION_NOT_FOUND' });
    expect(first.transport.count('POST', '/api/sync/v1/bind/confirm')).toBe(0);
    expect(await first.driver.query('SELECT state, binding_generation FROM sync_binding')).toEqual([
      { state: 'unbound', binding_generation: 1 },
    ]);
  });

  it('同账号已在其他本地空间绑定时，confirmBind 拒绝并保持当前空间未绑定', async () => {
    let claimCalls = 0;
    const registry: DeviceBindingRegistryPort = {
      async findConflict() {
        return {
          spaceId: 'space_other',
          instanceId: INSTANCE,
          accountId: 'acct-1',
          libraryId: 'lib-other',
          updatedAt: NOW,
        };
      },
      async claim() {
        claimCalls += 1;
      },
      async release() {},
    };
    const h = await createHarness(registry);
    await h.seed('plan-1');
    h.transport.onPost('/api/auth/login', () => ({ status: 200, json: { token: 'sess-token', user: { id: 'acct-1', displayName: 'A', email: 'a@b.c' } } }));
    h.transport.onPost('/api/auth/device-credentials', () => ({ status: 200, json: { credential: { id: 'dev-1', label: '本机' }, token: 'dev-token' } }));
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'password-123' });
    const preview = await h.port.beginBind();
    const error = await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('ACCOUNT_BOUND_IN_OTHER_SPACE');
    expect(claimCalls).toBe(0);
    expect((await h.port.readStatus()).binding).toBe('unbound');
  });

  it('claim 阶段冲突：不提交本地绑定/快照数据，清理残留会话', async () => {
    let claimCalls = 0;
    const registry: DeviceBindingRegistryPort = {
      async findConflict() {
        return null;
      },
      async claim() {
        claimCalls += 1;
        throw Object.assign(new Error('同一账号已有其他绑定空间'), { code: 'ACCOUNT_BOUND_IN_OTHER_SPACE' });
      },
      async release() {},
    };
    const h = await createHarness(registry);
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({
      status: 200,
      json: { library_id: 'lib-1', epoch: 3, library_seq: 7, bound_plan_ids: ['plan-1'], baseline_ops: 0, conflicts: [], idempotent: false },
    }));
    h.transport.onGet('/api/sync/v1/snapshot', () => snapshotBody('lib-1', 3, 7));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'password-123' });
    const preview = await h.port.beginBind();
    const error = await h.port
      .confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('ACCOUNT_BOUND_IN_OTHER_SPACE');
    expect(claimCalls).toBe(1);
    // 本地绑定与快照引导数据均未提交，原有计划未被覆盖。
    expect(await h.count("SELECT COUNT(*) AS total FROM sync_binding WHERE state = 'bound'")).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_snapshot_meta')).toBe(0);
    const plans = await h.driver.query<Row>("SELECT title FROM plans WHERE id = 'plan-1'");
    expect(plans).toEqual([{ title: '标题' }]);
    expect((await h.port.readStatus()).binding).toBe('unbound');
    // 残留会话已清理。
    await expect(
      h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash }),
    ).rejects.toMatchObject({ code: 'BIND_SESSION_NOT_FOUND' });
  });

  it('PREVIEW_STALE：旧会话作废、可重新预览、本地发件箱零新增', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({ status: 409, json: { code: 'PREVIEW_STALE' } }));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();

    const error = await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('PREVIEW_STALE');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);

    // 旧会话已作废。
    await expect(h.port.confirmBind({ bindingSessionId: 'bs1', previewHash: 'ph1' })).rejects.toMatchObject({ code: 'BIND_SESSION_NOT_FOUND' });
    // 可重新预览。
    const again = await h.port.beginBind();
    expect(again.bindingSessionId).toBe('bs1');
  });
});

describe('SyncPort 登录/设备/解绑/订阅', () => {
  it('离线读取空间状态包含其他计划的待发送操作，不消费队列', async () => {
    const h = await createHarness();
    await h.seed('current');
    await h.seed('other');
    await h.bindBound('current');
    for (const seq of [1, 2, 3]) {
      await h.driver.execute(
        `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, created_at)
         VALUES (?, 'lib-1', 'other', 'r1', ?, ?, '{}', 'pending', ?)`,
        [`op-${seq}`, seq, seq, NOW],
      );
    }
    expect((await h.port.readStatus()).pendingCount).toBe(3);
    expect(await h.count("SELECT COUNT(*) AS total FROM sync_outbox WHERE plan_id = 'current'")).toBe(0);
    expect(await h.count("SELECT COUNT(*) AS total FROM sync_outbox WHERE plan_id = 'other' AND state = 'pending'")).toBe(3);
  });

  it('signOut 只清凭证与会话，四张同步表不变；relogin 后 pass 恢复', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op1','lib-1','plan-1','r1',1,1,'{}','quarantined',NULL,NULL,?)`,
      [NOW],
    );
    await h.driver.execute("INSERT INTO sync_conflicts (conflict_id, plan_id, register, candidates_json, state, created_at, updated_at) VALUES ('cf1','plan-1','plan/title','[]','open',?,?)", [NOW, NOW]);

    const before = {
      binding: await h.count('SELECT COUNT(*) AS total FROM sync_binding'),
      cursor: await h.count('SELECT COUNT(*) AS total FROM sync_cursor'),
      outbox: await h.count('SELECT COUNT(*) AS total FROM sync_outbox'),
      conflicts: await h.count('SELECT COUNT(*) AS total FROM sync_conflicts'),
    };
    await h.port.signOut();
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_binding')).toBe(before.binding);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_cursor')).toBe(before.cursor);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(before.outbox);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_conflicts')).toBe(before.conflicts);

    await h.port.relogin({ email: 'a@b.c', password: 'p' });
    h.transport.onGet('/api/sync/v1/pull', () => ({ status: 200, json: { epoch: 1, library_seq: 0, ops: [], next_cursor: 0, has_more: false } }));
    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(['idle', 'pulled', 'pushed']).toContain(pass.outcome);
  });

  it('signOut 用设备凭证调用 device-logout 并注销会话，离线失败也清理本地凭证与绑定', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/auth/device-logout', () => ({ status: 204 }));
    h.transport.onPost('/api/auth/logout', () => ({ status: 204 }));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');

    await h.port.signOut();
    const deviceLogout = h.transport.requests.find((r) => r.path === '/api/auth/device-logout');
    expect(deviceLogout).toMatchObject({
      method: 'POST',
      auth: 'device',
      headers: { Authorization: 'Bearer dev-token' },
    });
    const sessionLogout = h.transport.requests.find((r) => r.path === '/api/auth/logout');
    expect(sessionLogout?.headers?.['Authorization']).toBe('Bearer sess-token');
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
    expect(await h.credentials.readSession({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_binding WHERE state = ?', ['bound'])).toBe(1);

    // 离线：撤销请求抛错不阻塞退出，本地仍完成清理。
    h.transport.onPost('/api/auth/device-credentials', () => ({
      status: 200,
      json: { credential: { id: 'dev-2', label: '本机' }, token: 'dev-token-2' },
    }));
    await h.port.relogin({ email: 'a@b.c', password: 'p' });
    h.transport.onPost('/api/auth/device-logout', () => {
      throw new Error('offline');
    });
    const view = await h.port.signOut();
    expect(view.phase).toBe('connected_signed_out');
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
  });

  it('listDevices 遇 401 用设备凭证续期会话并重试一次；无会话的扫码移交也能续期', async () => {
    const h = await createHarness();
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/auth/device-session', (req) => {
      expect(req.headers?.['Authorization']).toBe('Bearer dev-token');
      return { status: 200, json: { token: 'sess-renewed', user: { id: 'acct-1' } } };
    });
    h.transport.onGet('/api/me/device-credentials', (req) => {
      if (req.headers?.['Authorization'] === 'Bearer sess-renewed') {
        return { status: 200, json: { items: [{ id: 'dev-1', label: '本机', token_hint: 'ttd_…1' }] } };
      }
      return { status: 401, json: { error: { code: 'UNAUTHORIZED', message: '登录已过期' } } };
    });
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });

    const devices = await h.port.listDevices();
    expect(devices).toHaveLength(1);
    expect(await h.credentials.readSession({ instanceId: INSTANCE, accountId: 'acct-1' })).toMatchObject({
      sessionToken: 'sess-renewed',
    });
    const listCalls = h.transport.requests.filter((r) => r.path === '/api/me/device-credentials');
    expect(listCalls.map((r) => r.headers?.['Authorization'])).toEqual([
      'Bearer sess-token',
      'Bearer sess-renewed',
    ]);

    // 扫码移交只保存设备凭证、不保存会话：首次设备管理请求直接续期。
    const adopted = await createHarness();
    adopted.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await adopted.port.connect(SERVER);
    await adopted.port.adoptDeviceCredential({
      serverUrl: SERVER,
      deviceId: 'dev-9',
      token: 'adopt-token',
      account: { accountId: 'acct-1', displayName: 'A', email: 'a@b.c' },
    });
    adopted.transport.onPost('/api/auth/device-session', (req) => {
      expect(req.headers?.['Authorization']).toBe('Bearer adopt-token');
      return { status: 200, json: { token: 'adopt-session', user: { id: 'acct-1' } } };
    });
    adopted.transport.onGet('/api/me/device-credentials', (req) => {
      expect(req.headers?.['Authorization']).toBe('Bearer adopt-session');
      return { status: 200, json: { items: [] } };
    });
    await expect(adopted.port.listDevices()).resolves.toEqual([]);
    expect(h.transport.count('POST', '/api/auth/device-session')).toBe(1);
  });

  it('设备管理续期返回 DEVICE_REVOKED 时标记本机凭证失效并暂停同步', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onGet('/api/me/device-credentials', () => ({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: '登录已过期' } },
    }));
    h.transport.onPost('/api/auth/device-session', () => ({
      status: 403,
      json: { error: { code: 'DEVICE_REVOKED', message: '设备凭证已撤销' } },
    }));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');

    await expect(h.port.listDevices()).rejects.toMatchObject({
      code: 'INVALID_STATE',
      details: expect.objectContaining({ status: 403, code: 'DEVICE_REVOKED' }),
    });
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toMatchObject({
      state: 'revoked',
    });
    const connection = await h.port.readConnection();
    expect(connection.phase).toBe('connected_paused');
    expect(connection.requiresRelogin).toBe(true);
    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(pass.outcome).toBe('needs_relogin');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_binding WHERE state = ?', ['bound'])).toBe(1);
  });

  it('非默认空间登录：设备凭证与会话使用带 spaceId 的 scope 键，可被同 scope 读回', async () => {
    const h = await createHarness(undefined, { spaceId: 'space_b' });
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    const view = await h.port.signIn({ email: 'a@b.c', password: 'p' });
    expect(view.phase).toBe('connected_signed_in');
    const scoped = { instanceId: INSTANCE, accountId: 'acct-1', spaceId: 'space_b' };
    expect(await h.credentials.read(scoped)).toMatchObject({ state: 'active', deviceId: 'dev-1' });
    expect(await h.credentials.readSession(scoped)).toMatchObject({ sessionToken: 'sess-token' });
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
    expect(await h.credentials.readSession({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
  });

  it('removeLocalCopy 只清当前空间凭证，不影响同账号其他空间凭证', async () => {
    const h = await createHarness(undefined, { spaceId: 'space_b' });
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    const otherScope = { instanceId: INSTANCE, accountId: 'acct-1', spaceId: 'space_a' };
    await h.credentials.write({
      scope: otherScope, deviceId: 'dev-other', token: 'tok-other', label: '其他空间', issuedAt: NOW, state: 'active',
    });
    await h.credentials.writeSession({
      scope: otherScope, sessionToken: 'sess-other', accountId: 'acct-1', issuedAt: NOW,
    });
    await h.bindBound('plan-1');

    await h.port.removeLocalCopy({ confirmed: true });

    const currentScope = { instanceId: INSTANCE, accountId: 'acct-1', spaceId: 'space_b' };
    expect(await h.credentials.read(currentScope)).toBeNull();
    expect(await h.credentials.readSession(currentScope)).toBeNull();
    expect(await h.credentials.read(otherScope)).toMatchObject({ deviceId: 'dev-other', state: 'active' });
    expect(await h.credentials.readSession(otherScope)).toMatchObject({ sessionToken: 'sess-other' });
  });

  it('prepareSyncCredentialCleanup 撤销当前空间设备与会话并只清理当前空间凭证', async () => {
    const h = await createHarness(undefined, { spaceId: 'space_b' });
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/auth/device-logout', () => ({ status: 204 }));
    h.transport.onPost('/api/auth/logout', () => ({ status: 204 }));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    const otherScope = { instanceId: INSTANCE, accountId: 'acct-1', spaceId: 'space_a' };
    await h.credentials.write({
      scope: otherScope, deviceId: 'dev-other', token: 'tok-other', label: '其他空间', issuedAt: NOW, state: 'active',
    });
    await h.credentials.writeSession({
      scope: otherScope, sessionToken: 'sess-other', accountId: 'acct-1', issuedAt: NOW,
    });

    const cleanup = await h.port.prepareSyncCredentialCleanup();
    await cleanup();
    await cleanup();

    const deviceLogout = h.transport.requests.filter((r) => r.path === '/api/auth/device-logout');
    expect(deviceLogout).toHaveLength(1);
    expect(deviceLogout[0]).toMatchObject({
      method: 'POST',
      auth: 'device',
      headers: { Authorization: 'Bearer dev-token' },
    });
    const sessionLogout = h.transport.requests.filter((r) => r.path === '/api/auth/logout');
    expect(sessionLogout).toHaveLength(1);
    expect(sessionLogout[0]?.headers?.['Authorization']).toBe('Bearer sess-token');
    const currentScope = { instanceId: INSTANCE, accountId: 'acct-1', spaceId: 'space_b' };
    expect(await h.credentials.read(currentScope)).toBeNull();
    expect(await h.credentials.readSession(currentScope)).toBeNull();
    expect(await h.credentials.read(otherScope)).toMatchObject({ deviceId: 'dev-other', state: 'active' });
    expect(await h.credentials.readSession(otherScope)).toMatchObject({ sessionToken: 'sess-other' });
  });

  it('prepareSyncCredentialCleanup 撤销请求离线失败仍清理当前空间凭证', async () => {
    const h = await createHarness();
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/auth/device-logout', () => {
      throw new Error('offline');
    });
    h.transport.onPost('/api/auth/logout', () => {
      throw new Error('offline');
    });
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });

    const cleanup = await h.port.prepareSyncCredentialCleanup();
    await expect(cleanup()).resolves.toBeUndefined();
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
    expect(await h.credentials.readSession({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
  });

  it('prepareSyncCredentialCleanup 无同步凭证时返回可等待的空清理动作', async () => {
    const h = await createHarness();
    const cleanup = await h.port.prepareSyncCredentialCleanup();
    await expect(cleanup()).resolves.toBeUndefined();
    expect(h.transport.requests).toHaveLength(0);
  });

  it('持久清空捕获未绑定空间的旧登录；收尾未完成时阻止换发凭证与绑定', async () => {
    const h = await createHarness(undefined, { workspaceReset: true });
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/auth/device-logout', () => ({ status: 204 }));
    h.transport.onPost('/api/auth/logout', () => ({ status: 204 }));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    vi.spyOn(h.credentials, 'clearSyncCredentials').mockRejectedValueOnce(new Error('本地清理失败'));
    const reset = h.workspaceReset!;
    const pending = { code: 'WORKSPACE_COMMITTED_PENDING' };
    await expect(reset.clear()).rejects.toMatchObject(pending);
    await expect(h.port.signIn({ email: 'a@b.c', password: 'p' })).rejects.toMatchObject(pending);
    await expect(h.port.beginBind()).rejects.toMatchObject(pending);
    expect(h.transport.requests.filter((request) => request.path === '/api/auth/login')).toHaveLength(1);
    expect(h.transport.requests.find((request) => request.path === '/api/auth/device-logout')).toMatchObject({
      headers: { Authorization: 'Bearer dev-token' },
    });
    expect(h.transport.requests.find((request) => request.path === '/api/auth/logout')).toMatchObject({
      headers: { Authorization: 'Bearer sess-token' },
    });
    expect(await reset.resume()).toBe(true);
    expect(await h.port.readConnection()).toMatchObject({ phase: 'connected_signed_out', account: null });
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
  });

  it('本机被 revokeDevice 后下一次 pass → needs_relogin 且数据不丢', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onDelete('/api/me/device-credentials/dev-1', () => ({ status: 200 }));
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op1','lib-1','plan-1','r1',1,1,'{}','pending',NULL,NULL,?)`,
      [NOW],
    );
    await h.port.revokeDevice({ credentialId: 'dev-1' });
    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(pass.outcome).toBe('needs_relogin');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(1);
  });

  it('unbind online 清同步表/置 unbound 代次+1/业务保留/凭证清除；offline 返回未发送说明', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op1','lib-1','plan-1','r1',1,1,'{}','pending',NULL,NULL,?)`,
      [NOW],
    );

    await h.driver.execute("UPDATE plans SET owner_user_id='acct-1' WHERE id='plan-1'");
    await h.driver.execute(
      "INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value) SELECT plan_id, member_id, 'acct-1', 'none', NULL FROM plan_members WHERE plan_id='plan-1' LIMIT 1",
    );

    const offline = await h.port.unbind({ mode: 'offline_clear_pending' });
    expect(offline.mode).toBe('offline_clear_pending');
    expect(offline.clearedPendingOps).toBe(1);
    // 离线不清除。
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(1);

    const online = await h.port.unbind({ mode: 'online' });
    expect(online.mode).toBe('online');
    const binding = await h.driver.query<Row>('SELECT state, binding_generation FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('unbound');
    expect(Number(binding[0]?.['binding_generation'])).toBe(3);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);
    expect(await h.count("SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-1'")).toBe(1);
    const planAfter = await h.driver.query<Row>("SELECT owner_user_id FROM plans WHERE id = 'plan-1'");
    expect(planAfter[0]?.['owner_user_id']).toBe('local-owner');
    expect(
      await h.count(
        "SELECT COUNT(*) AS total FROM plan_member_accounts WHERE plan_id = 'plan-1' AND (user_id IS NOT NULL OR contact_type <> 'none' OR contact_value IS NOT NULL)",
      ),
    ).toBe(0);
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
  });

  it('解绑先取消并等在途同步释放维护登记，再撤销凭证、增加绑定代次', async () => {
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    }
    const h = await createHarness();
    await h.seed('plan-1');
    await h.bindBound('plan-1');
    const scope = { instanceId: INSTANCE, accountId: 'acct-1' };
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    h.transport.onPost('/api/auth/device-logout', () => ({ status: 204 }));
    const { promise: pullStarted, resolve: startPull } = deferred();
    const { promise: aborted, resolve: abortPull } = deferred();
    const { promise: finishPull, resolve: releasePull } = deferred();
    h.transport.onGet('/api/sync/v1/pull', async ({ signal }) => {
      if (!signal) throw new Error('拉取未接入同步取消信号');
      signal.addEventListener('abort', abortPull, { once: true });
      startPull();
      await finishPull;
      throw new DOMException('同步已取消', 'AbortError');
    });
    const sync = h.port.syncNow({ reason: 'manual' });

    try {
      await Promise.race([pullStarted, sync.then(({ outcome }) => { throw new Error(`同步未到达拉取阶段：${outcome}`); })]);
      const unbind = h.port.unbind({ mode: 'online' });
      try {
        await Promise.race([aborted, unbind.then(() => { throw new Error('解绑先于同步取消完成'); })]);
        expect(await h.driver.query('SELECT state, binding_generation FROM sync_binding')).toEqual([
          { state: 'bound', binding_generation: 2 },
        ]);
        expect(h.transport.count('POST', '/api/auth/device-logout')).toBe(0);
      } finally {
        releasePull();
        await unbind;
      }
    } finally {
      releasePull();
      await sync;
    }

    await expect(sync).resolves.toMatchObject({ outcome: 'cancelled', pulledOps: 0 });
    expect(await h.driver.query('SELECT state, binding_generation FROM sync_binding')).toEqual([
      { state: 'unbound', binding_generation: 3 },
    ]);
    expect(h.transport.count('POST', '/api/auth/device-logout')).toBe(1);
    expect(await h.credentials.read(scope)).toBeNull();
    expect(await h.count("SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-1'")).toBe(1);
  });

  it('subscribe 四类事件可达、退订后静默', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    h.transport.onGet('/api/sync/v1/snapshot', () => snapshotBody('lib-1', 1, 1));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({ status: 200, json: { library_id: 'lib-1', epoch: 1, library_seq: 1, bound_plan_ids: ['plan-1'], baseline_ops: 0, conflicts: [], idempotent: false } }));
    // pull 返回一条操作触发 data-changed。
    const remoteOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-1',
      planId: 'plan-1',
      replicaId: 'replica-remote',
      replicaSeq: 1,
      actorMemberId: 'm-owner',
      writes: [{ register: 'plan/title', value: '远端标题' }],
      knowledge: createMergeState({ libraryId: 'lib-1' }).knowledge,
      maxLamport: 0,
    });
    h.transport.onGet('/api/sync/v1/pull', () => ({
      status: 200,
      json: {
        epoch: 1,
        library_seq: 1,
        ops: [{ library_seq: 1, op: remoteOp }],
        next_cursor: 1,
        has_more: false,
      },
    }));

    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    const preview = await h.port.beginBind();

    const events: string[] = [];
    const unsubscribe = h.port.subscribe((event: SyncChangeEvent) => events.push(event.type));
    await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash });
    await h.port.syncNow({ reason: 'manual' });
    expect(events).toContain('binding');
    expect(events).toContain('status');
    expect(events).toContain('data-changed');
    expect(events).toContain('conflict');

    unsubscribe();
    const before = events.length;
    await h.port.syncNow({ reason: 'manual' });
    expect(events.length).toBe(before);
  });

  it('服务端拒绝已绑定库 bind → degraded:true 且保留发件箱', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    // 本地领先：plan-1 不在快照中。
    const snapshot = { libraryId: 'lib-1', protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION, knowledge: { frontier: {}, sparse: [] }, maxLamport: 0, plans: {}, purgedPlanIds: [] };
    h.transport.onGet('/api/sync/v1/snapshot', () => ({
      status: 200,
      json: {
        library_id: 'lib-1', epoch: 1, library_seq: 4, purge_watermark: 0,
        protocol_version: SYNC_PROTOCOL_VERSION, merge_rules_version: SYNC_MERGE_RULES_VERSION,
        state_hash: hashCanonicalValue(snapshot), snapshot,
      },
    }));
    h.transport.onGet('/api/sync/v1/pull', () => ({ status: 409, json: { code: 'CURSOR_AHEAD' } }));
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 409, json: { code: 'CONFLICT' } }));
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op1','lib-1','plan-1','r1',1,1,'{}','quarantined',NULL,NULL,?)`,
      [NOW],
    );

    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(pass.outcome).toBe('repairing');
    expect(pass.degraded).toBe(true);
    expect(pass.degradedReason).toBe('bind_rejected:CONFLICT');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(1);
  });
});

async function registerBindFlow(h: Harness, confirmResponder: () => { status: number; json?: unknown }): Promise<void> {
  h.transport.onGet('/api/sync/v1/protocol', protocolOk);
  h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
  h.transport.onPost('/api/sync/v1/bind/preview', () => ({
    status: 200,
    json: { preview_token: 'pt1', preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW },
  }));
  h.transport.onPost('/api/sync/v1/bind/bs1/blobs', () => ({ status: 204 }));
  h.transport.onGet('/api/sync/v1/snapshot', () => snapshotBody('lib-1', 1, 1));
  h.transport.onPost('/api/sync/v1/bind/confirm', confirmResponder);
}

describe('操作者成员、真实 blob、清空复用与设备契约', () => {
  it('resolveConflict 使用操作者上下文成员（plan-a → m1），信封 actorMemberId === m1', async () => {
    const h = await createHarness();
    await h.seed('plan-a');
    await h.bindBound('plan-a');
    // 操作者成员须存在于本地成员表；旧夹具只留有未映射的 m-owner。
    await h.driver.execute(
      "UPDATE plan_members SET member_id = 'm1', role = 'owner' WHERE plan_id = 'plan-a' AND member_id = 'm-owner'",
    );
    await h.driver.execute(
      "INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES ('plan-a','m1','acct-1')",
    );
    const insertPending = async (replicaId: string, value: string): Promise<string> => {
      const state = createMergeState({ libraryId: 'lib-1' });
      const op = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: 'lib-1', planId: 'plan-a', replicaId, replicaSeq: 1, actorMemberId: 'x',
        writes: [{ register: 'plan/title', value }], knowledge: state.knowledge, maxLamport: 0,
      });
      await h.driver.execute(
        `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
         VALUES (?, 'lib-1','plan-a',?,1,?,?,'pending',NULL,NULL,?)`,
        [op.opId, op.replicaId, op.lamport, JSON.stringify(op), NOW],
      );
      return op.opId;
    };
    const id1 = await insertPending('rep-a', 'A');
    const id2 = await insertPending('rep-b', 'B');
    const conflicts = await h.port.listConflicts();
    const conflict = conflicts.find((item) => item.planId === 'plan-a' && item.register === 'plan/title');
    expect(conflict).toBeDefined();

    const result = await h.port.resolveConflict({
      planId: 'plan-a', register: 'plan/title', conflictId: conflict!.conflictId,
      resolvedCandidateIds: [id1, id2], chosen: { candidateId: id1 },
    });
    const rows = await h.driver.query<Row>('SELECT envelope_json FROM sync_outbox WHERE op_id = ?', [result.opId]);
    const envelope = JSON.parse(String(rows[0]?.['envelope_json'])) as { actorMemberId?: string };
    expect(envelope.actorMemberId).toBe('m1');
  });

  it('listConflicts 与 resolveConflict 使用完整投影校验 lifecycle/附件冲突权限', async () => {
    const h = await createHarness();
    await h.seed('plan-auth');
    await h.bindBound('plan-auth');
    await h.driver.execute(
      `INSERT INTO plan_members (plan_id, member_id, role, display_name, joined_at, seq, status)
       VALUES ('plan-auth', 'm-part', 'participant', '参与者', ?, 2, 'active')`,
      [NOW],
    );
    await h.driver.execute(
      "INSERT INTO sync_member_links (plan_id, member_id, account_id) VALUES ('plan-auth','m-part','acct-1')",
    );

    const baseState = createMergeState({ libraryId: 'lib-1' });
    const baseOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-1',
      planId: 'plan-auth',
      replicaId: 'base-replica',
      replicaSeq: 1,
      actorMemberId: 'm-owner',
      writes: [
        { register: 'plan/title', value: '权限测试' },
        {
          register: 'expense/e1/revision',
          value: {
            occurredOn: '2026-05-01',
            phaseId: null,
            phaseAuto: true,
            category: '餐饮',
            paymentMethod: '微信',
            payerId: 'm-other',
            amountCents: 1000,
            amountCnyCents: 1000,
            currency: 'CNY',
            fxRate: null,
            unitBasis: 'per_group',
            unitPriceCents: null,
            quantity: null,
            splitMode: 'equal',
            participants: ['m-other'],
            shares: { 'm-other': 1000 },
            note: null,
            attachmentIds: ['att-1'],
            relatedExpenseId: null,
            budgetItemId: null,
            nodeKey: null,
            createdAt: NOW,
          },
        },
      ],
      knowledge: baseState.knowledge,
      maxLamport: baseState.maxLamport,
    });
    expect(applyOp(baseState, baseOp).status).toBe('applied');
    await h.driver.execute(
      'INSERT INTO sync_merge_state (id, library_id, state_json, updated_at) VALUES (1, ?, ?, ?)',
      ['lib-1', JSON.stringify(baseState), NOW],
    );

    const makePending = (replicaId: string, register: string, value: unknown): SyncOp =>
      authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: 'lib-1',
        planId: 'plan-auth',
        replicaId,
        replicaSeq: 1,
        actorMemberId: 'm-other',
        writes: [{ register, value }],
        knowledge: baseState.knowledge,
        maxLamport: baseState.maxLamport,
      });
    const pending = [
      makePending('life-a', 'expense/e1/lifecycle', { deleted: false, deletedAt: null }),
      makePending('life-b', 'expense/e1/lifecycle', { deleted: true, deletedAt: NOW }),
      makePending('att-a', 'attachment/att-1/meta', {
        fileName: 'a.txt', mimeType: 'text/plain', byteSize: 3, sha256: sha256Hex('abc'), createdAt: NOW,
      }),
      makePending('att-b', 'attachment/att-1/meta', {
        fileName: 'b.txt', mimeType: 'text/plain', byteSize: 3, sha256: sha256Hex('abc'), createdAt: NOW,
      }),
    ];
    for (const op of pending) {
      await h.driver.execute(
        `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
         VALUES (?, 'lib-1', 'plan-auth', ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
        [op.opId, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), NOW],
      );
    }

    const conflicts = await h.port.listConflicts();
    const lifecycle = conflicts.find((item) => item.register === 'expense/e1/lifecycle');
    const attachment = conflicts.find((item) => item.register === 'attachment/att-1/meta');
    expect(lifecycle).toBeDefined();
    expect(attachment).toBeDefined();
    expect(lifecycle).toMatchObject({ canResolve: false });
    expect(lifecycle?.resolutionHint).toContain('其他成员付款');
    expect(attachment).toMatchObject({ canResolve: false });
    expect(attachment?.resolutionHint).toContain('其他成员付款');

    for (const conflict of [lifecycle!, attachment!]) {
      await expect(
        h.port.resolveConflict({
          planId: 'plan-auth',
          register: conflict.register,
          conflictId: conflict.conflictId,
          resolvedCandidateIds: conflict.candidates.map((candidate) => candidate.opId),
          chosen: { candidateId: conflict.candidates[0]!.opId },
        }),
      ).rejects.toMatchObject({
        code: 'CONFLICT_NOT_RESOLVABLE',
        details: { planId: 'plan-auth', reason: 'expense_not_own' },
      });
    }
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(4);

    await h.driver.execute(
      "UPDATE plan_members SET role = 'owner' WHERE plan_id = 'plan-auth' AND member_id = 'm-part'",
    );
    const afterPromote = await h.port.listConflicts();
    expect(afterPromote.every((item) => item.canResolve)).toBe(true);
    const resolved = await h.port.resolveConflict({
      planId: 'plan-auth',
      register: lifecycle!.register,
      conflictId: lifecycle!.conflictId,
      resolvedCandidateIds: lifecycle!.candidates.map((candidate) => candidate.opId),
      chosen: { candidateId: lifecycle!.candidates[0]!.opId },
    });
    expect(resolved.opId).toBeTruthy();
    expect(resolved.planId).toBe('plan-auth');
  });

  it('confirmBind 上传真实字节，请求体字节与 sha256 与本地附件一致', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    await registerBindFlow(h, () => ({ status: 200, json: { library_id: 'lib-1', epoch: 1, library_seq: 1, bound_plan_ids: ['plan-1'] } }));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();
    await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash });

    const blobReq = h.transport.requests.find((r) => r.path === '/api/sync/v1/bind/bs1/blobs');
    expect(blobReq?.body).toBeTruthy();
    expect(new TextDecoder().decode(blobReq!.body!.bytes)).toBe('abc');
    expect(blobReq!.body!.sha256).toBe(sha256Hex('abc'));
    expect(blobReq!.body!.byteSize).toBe(3);
  });

  it('附件字节缺失 → BLOB_BYTES_MISSING 且不上传、不 confirm', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    await h.attachmentFiles.delete('att-1');
    await registerBindFlow(h, () => ({ status: 200, json: { library_id: 'lib-1', epoch: 1, library_seq: 1, bound_plan_ids: ['plan-1'] } }));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();
    const error = await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('BLOB_BYTES_MISSING');
    expect((error as SyncPortError).details['sha256']).toBe(sha256Hex('abc'));
    expect(h.transport.requests.some((r) => r.path === '/api/sync/v1/bind/bs1/blobs')).toBe(false);
    expect(h.transport.requests.some((r) => r.path === '/api/sync/v1/bind/confirm')).toBe(false);
  });

  it('附件字节与 sha256 不符 → BLOB_INTEGRITY_MISMATCH 且不上传', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    await h.attachmentFiles.put('att-1', new TextEncoder().encode('xyz'));
    await registerBindFlow(h, () => ({ status: 200, json: { library_id: 'lib-1', epoch: 1, library_seq: 1, bound_plan_ids: ['plan-1'] } }));
    await h.port.connect(SERVER);
    const preview = await h.port.beginBind();
    const error = await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('BLOB_INTEGRITY_MISMATCH');
    expect(h.transport.requests.some((r) => r.path === '/api/sync/v1/bind/bs1/blobs')).toBe(false);
  });

  it('removeLocalCopy 复用清空入口：业务/同步表清空、binding unbound 且代次递增、凭证清除', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op1','lib-1','plan-1','r1',1,1,'{}','pending',NULL,NULL,?)`,
      [NOW],
    );
    await h.driver.execute("INSERT INTO sync_conflicts (conflict_id, plan_id, register, candidates_json, state, created_at, updated_at) VALUES ('cf1','plan-1','plan/title','[]','open',?,?)", [NOW, NOW]);

    await h.port.removeLocalCopy({ confirmed: true });
    expect(await h.count('SELECT COUNT(*) AS total FROM plans')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_conflicts')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    const binding = await h.driver.query<Row>('SELECT state, binding_generation FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('unbound');
    expect(Number(binding[0]?.['binding_generation'])).toBe(3);
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toBeNull();
  });

  it('listDevices 按真实服务端形状 {items:[…token_hint…]} 解析；字段缺失降级为空列表', async () => {
    const h = await createHarness();
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    h.transport.onGet('/api/me/device-credentials', () => ({
      status: 200,
      json: {
        items: [
          { id: 'dev-1', label: '本机', token_hint: 'ttd_…abcd', created_at: NOW, last_used_at: null, revoked_at: null, revoked_reason: null, rotated_from_id: null },
          { id: 'dev-2', label: '旧机', token_hint: 'ttd_…efgh', created_at: NOW, last_used_at: NOW, revoked_at: NOW, revoked_reason: 'user_revoked', rotated_from_id: null },
        ],
      },
    }));
    const devices = await h.port.listDevices();
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({ credentialId: 'dev-1', tokenHint: 'ttd_…abcd', isThisDevice: true });
    expect(devices[1]).toMatchObject({ credentialId: 'dev-2', revokedAt: NOW, isThisDevice: false });

    // 字段缺失（无 items）→ 降级为空列表，不抛 TypeError。
    h.transport.onGet('/api/me/device-credentials', () => ({ status: 200, json: { unexpected: true } }));
    await expect(h.port.listDevices()).resolves.toEqual([]);

    // 设备管理请求携带会话令牌；真实错误体 {error:{code}} 正确映射。
    const listReq = h.transport.requests.find((r) => r.path === '/api/me/device-credentials');
    expect(listReq?.headers?.['Authorization']).toBe('Bearer sess-token');
    h.transport.onDelete('/api/me/device-credentials/dev-1', () => ({
      status: 403,
      json: { error: { code: 'FORBIDDEN', message: '无权限', details: {} } },
    }));
    await expect(h.port.revokeDevice({ credentialId: 'dev-1' })).rejects.toMatchObject({
      code: 'INVALID_STATE',
      details: expect.objectContaining({ status: 403, code: 'FORBIDDEN' }),
    });
  });
});

describe('与服务端 schema 对齐的报文断言', () => {
  it('protocol 读 camelCase；device-credentials {label}+Authorization；preview 带 preview_token/manifest_hash/local_plans；blob 带 x-preview-token；confirm 读 conflicts 数组；cancel 带 preview_token 且失败抛错', async () => {
    const h = await createHarness();
    await h.seed('plan-1', { withAttachment: true });
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 200, json: { binding_session_id: 'bs1', preview_token: 'pt1', expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_hash: 'ph1', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    h.transport.onPost('/api/sync/v1/bind/bs1/blobs', () => ({ status: 204 }));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({
      status: 200,
      json: { library_id: 'lib-1', epoch: 1, library_seq: 1, bound_plan_ids: ['plan-1'], baseline_ops: 0, conflicts: [{ conflict_id: 'c1' }, { conflict_id: 'c2' }], idempotent: false },
    }));
    const remoteOp = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: 'lib-1', planId: 'plan-1', replicaId: 'replica-remote', replicaSeq: 1, actorMemberId: 'm-owner',
      writes: [{ register: 'plan/title', value: '远端' }], knowledge: createMergeState({ libraryId: 'lib-1' }).knowledge, maxLamport: 0,
    });
    // pull 响应不含 library_id，仍应落地。
    h.transport.onGet('/api/sync/v1/pull', () => ({ status: 200, json: { epoch: 1, library_seq: 1, ops: [{ library_seq: 1, op: remoteOp }], next_cursor: 1, has_more: false } }));
    h.transport.onPost('/api/sync/v1/bind/cancel', () => ({ status: 200, json: {} }));

    // protocol 走 camelCase；连接成功且读到协议版本。
    const connection = await h.port.connect(SERVER);
    expect(connection.protocolVersion).toBe(SYNC_PROTOCOL_VERSION);
    expect(connection.mergeRulesVersion).toBe(SYNC_MERGE_RULES_VERSION);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });

    // device-credentials 请求体仅 {label}，会话令牌进 Authorization。
    const credReq = h.transport.requests.find((r) => r.path === '/api/auth/device-credentials');
    expect(credReq?.json).toEqual({ label: '本机' });
    expect(credReq?.headers?.['Authorization']).toBe('Bearer sess-token');

    const preview = await h.port.beginBind();
    // preview 必填 preview_token + manifest_hash + local_plans。
    const previewReq = h.transport.requests.find((r) => r.path === '/api/sync/v1/bind/preview');
    const previewBody = previewReq?.json as Record<string, unknown>;
    expect(previewBody['preview_token']).toBe('pt1');
    expect(previewBody['manifest_hash']).toBe(preview.manifestHash);
    expect(typeof previewBody['local_plans']).toBe('object');

    const result = await h.port.confirmBind({ bindingSessionId: preview.bindingSessionId, previewHash: preview.previewHash });
    // blob 上传带 x-preview-token。
    const blobReq = h.transport.requests.find((r) => r.path === '/api/sync/v1/bind/bs1/blobs');
    expect(blobReq?.headers?.['x-preview-token']).toBe('pt1');
    // confirm 冲突数取 conflicts 数组长度。
    expect(result.openConflictCount).toBe(2);

    // pull 无 library_id 仍能落地。
    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(pass.outcome).toBe('pulled');
    expect(pass.pulledOps).toBeGreaterThan(0);
    expect(pass.changedPlanIds).toContain('plan-1');

    // 取消带 preview_token；失败抛明确错误。
    const preview2 = await h.port.beginBind();
    await h.port.cancelBind({ bindingSessionId: preview2.bindingSessionId });
    const cancelReq = h.transport.requests.find((r) => r.path === '/api/sync/v1/bind/cancel');
    expect((cancelReq?.json as Record<string, unknown>)['preview_token']).toBe('pt1');

    const preview3 = await h.port.beginBind();
    h.transport.onPost('/api/sync/v1/bind/cancel', () => ({ status: 409, json: { code: 'CONFLICT' } }));
    await expect(h.port.cancelBind({ bindingSessionId: preview3.bindingSessionId })).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

describe('SyncPort 账号隔离、凭据暂停与 fork 修复', () => {
  it('已绑定账号 A 时登录账号 B 被阻断，不覆盖本机凭证与绑定', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    h.transport.onPost('/api/auth/login', () => ({
      status: 200,
      json: { token: 'sess-b', user: { id: 'acct-2', display_name: 'B', email: 'b@b.c' } },
    }));
    await h.port.connect(SERVER);
    await h.bindBound('plan-1');
    await h.driver.execute("UPDATE sync_binding SET account_id = 'acct-1' WHERE id = 1");
    const error = await h.port.signIn({ email: 'b@b.c', password: 'p' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SyncPortError);
    expect((error as SyncPortError).code).toBe('ACCOUNT_SWITCH_BLOCKED');
    expect(h.transport.requests.some((r) => r.path === '/api/auth/device-credentials')).toBe(false);
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-2' })).toBeNull();
    const binding = await h.driver.query<Row>('SELECT state, account_id FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('bound');
    expect(binding[0]?.['account_id']).toBe('acct-1');
  });

  it('signOut 后 syncNow 不发网络请求并返回 needs_relogin；relogin 后恢复', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    await h.port.signOut();
    const before = h.transport.requests.length;
    const paused = await h.port.syncNow({ reason: 'manual' });
    expect(paused.outcome).toBe('needs_relogin');
    expect(paused.failure?.code).toBe('SESSION_EXPIRED');
    expect(h.transport.requests.length).toBe(before);

    await h.port.relogin({ email: 'a@b.c', password: 'p' });
    h.transport.onGet('/api/sync/v1/pull', () => ({ status: 200, json: { epoch: 1, library_seq: 0, ops: [], next_cursor: 0, has_more: false } }));
    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(['idle', 'pushed', 'pulled']).toContain(pass.outcome);
    expect(await h.credentials.read({ instanceId: INSTANCE, accountId: 'acct-1' })).toMatchObject({ state: 'active' });
  });

  it('本地领先且服务端允许 fork：自动完成预览确认与快照引导，保留 replica_id 并继续同步', async () => {
    const h = await createHarness();
    await h.seed('plan-1');
    h.registerLogin();
    h.transport.onGet('/api/sync/v1/protocol', protocolOk);
    await h.port.connect(SERVER);
    await h.port.signIn({ email: 'a@b.c', password: 'p' });
    await h.bindBound('plan-1');
    let snapshotCalls = 0;
    h.transport.onGet('/api/sync/v1/snapshot', () => {
      snapshotCalls += 1;
      return snapshotBody('lib-1', 1, snapshotCalls === 1 ? 4 : 5);
    });
    let pullCalls = 0;
    h.transport.onGet('/api/sync/v1/pull', () => {
      pullCalls += 1;
      if (pullCalls === 1) return { status: 409, json: { code: 'CURSOR_AHEAD' } };
      return { status: 200, json: { epoch: 1, library_seq: 5, ops: [], next_cursor: 5, has_more: false } };
    });
    h.transport.onPost('/api/sync/v1/bind/begin', () => ({ status: 201, json: { binding_session_id: 'bs-fork', preview_token: 'pt-fork', library_id: 'lib-1', epoch: 1, library_seq: 4, expires_at: NOW, quota: { max_storage_bytes: 1, max_blobs: 1 } } }));
    h.transport.onPost('/api/sync/v1/bind/preview', () => ({ status: 200, json: { preview_hash: 'ph-fork', stats: {}, conflicts_introduced: 0, quota: { max_storage_bytes: 1, max_blobs: 1 }, expires_at: NOW } }));
    h.transport.onPost('/api/sync/v1/bind/confirm', () => ({ status: 200, json: { library_id: 'lib-1', epoch: 1, library_seq: 5, bound_plan_ids: ['plan-1'], baseline_ops: 1, conflicts: [], idempotent: false } }));

    const pass = await h.port.syncNow({ reason: 'manual' });
    expect(pass.degraded).toBeUndefined();
    expect(pass.outcome).toBe('idle');
    const binding = await h.driver.query<Row>('SELECT state, binding_generation, replica_id, epoch FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('bound');
    expect(Number(binding[0]?.['binding_generation'])).toBe(3);
    expect(binding[0]?.['replica_id']).toBe('replica-local');
    expect(Number(binding[0]?.['epoch'])).toBe(1);
    const cursor = await h.driver.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(cursor[0]?.['library_seq'])).toBe(5);
    expect(snapshotCalls).toBe(2);
    expect(pullCalls).toBe(2);
  });
});
