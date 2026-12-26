import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { SyncTransportError } from '@tripatlas/core';
import {
  authorOp,
  createMergeState,
  exportSnapshot,
  hashCanonicalValue,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
} from '@tripatlas/sync';

import {
  createSqliteBoundCommandRunner,
  createSqliteMaintenanceCoordinator,
  createSyncCoordinator,
  LOCAL_MIGRATIONS,
  migrate,
  readSyncRuntimeState,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import type { SqliteDriver, SqlValue } from '../src/driver.js';
import { FakeSyncServerTransport } from './support/syncDoubles.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LIBRARY_ID = 'lib-err-1';
const EPOCH = 1;
const GEN = 2;
const NOW = '2026-01-01T00:00:00.000Z';

interface Harness {
  driver: SqliteDriver;
  transport: FakeSyncServerTransport;
  run(): Promise<{
    outcome: string;
    failure: { code: string; retryAfterAt: string | null } | null;
    changeReason?: string;
    cursorLibrarySeq?: number;
  }>;
  insertPlan(id: string): Promise<void>;
  count(sql: string, params?: readonly SqlValue[]): Promise<number>;
  bind(): Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-errmatrix-'));
  tempDirs.push(dir);
  const driver = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(driver);
  await driver.open();
  await migrate(driver, LOCAL_MIGRATIONS);
  const transport = new FakeSyncServerTransport();
  const boundCommands = createSqliteBoundCommandRunner(driver, { now: () => NOW });
  const maintenance = createSqliteMaintenanceCoordinator(driver, { now: () => NOW });
  const coordinator = createSyncCoordinator({
    driver, maintenance, transport, boundCommands,
    clock: { nowIso: () => NOW }, random: () => 0.5, clientVersion: '0.2.0',
  });
  return {
    driver,
    transport,
    run: () => coordinator.runSyncPass(),
    async insertPlan(id: string) {
      await driver.execute(
        `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json, member_roles_json, owner_user_id, revision, created_at, updated_at)
         VALUES (?, ?, '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
        [id, id, NOW, NOW],
      );
    },
    async count(sql, params = []) {
      const rows = await driver.query<Record<string, unknown>>(sql, params);
      return Number(rows[0]?.['total'] ?? 0);
    },
    async bind() {
      await driver.execute(
        `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation, replica_id, bound_at, updated_at, read_only)
         VALUES (1, 'bound', ?, 'acct-1', 'inst-1', ?, ?, 'replica-local', ?, ?, 0)`,
        [LIBRARY_ID, EPOCH, GEN, NOW, NOW],
      );
    },
  };
}

function okProtocol(): { status: number; json: unknown } {
  return { status: 200, json: { instance_id: 'i', protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION, minClientVersion: '0.2.0' } };
}

describe('错误码 → 状态/恢复路径矩阵', () => {
  it('401 → needs_relogin，保留发件箱', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: '未登录或登录态已过期', details: {} } },
    }));
    const result = await h.run();
    expect(result.outcome).toBe('needs_relogin');
    expect((await readSyncRuntimeState(h.driver)).state).toBe('needs_relogin');
  });

  it('403 DEVICE_REVOKED → needs_relogin', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({
      status: 403,
      json: { error: { code: 'DEVICE_REVOKED', message: '设备凭证已撤销', details: {} } },
    }));
    const result = await h.run();
    expect(result.outcome).toBe('needs_relogin');
    expect(result.failure?.code).toBe('DEVICE_REVOKED');
  });

  it('403 ACCOUNT_BANNED → blocked', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({ status: 403, json: { code: 'ACCOUNT_BANNED' } }));
    const result = await h.run();
    expect(result.outcome).toBe('blocked');
    expect((await readSyncRuntimeState(h.driver)).state).toBe('blocked');
  });

  it('普通 403 → backoff', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({ status: 403, json: { code: 'FORBIDDEN' } }));
    const result = await h.run();
    expect(result.outcome).toBe('backoff');
  });

  it('429 尊重 Retry-After（错误详情 retry_after_ms 与响应头秒数）', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({
      status: 429,
      headers: { 'Retry-After': '3' },
      json: {
        error: {
          code: 'RATE_LIMITED',
          message: '同步请求过于频繁',
          details: { reason: 'rate_limited', scope: 'device', retry_after_ms: 7_000 },
        },
      },
    }));
    const result = await h.run();
    expect(result.outcome).toBe('backoff');
    const runtime = await readSyncRuntimeState(h.driver);
    expect(runtime.state).toBe('backoff');
    expect(new Date(runtime.retryAfterAt ?? NOW).getTime() - new Date(NOW).getTime()).toBe(7_000);

    const h2 = await createHarness();
    await h2.bind();
    h2.transport.onGet('/api/sync/v1/protocol', () => ({
      status: 429,
      headers: { 'retry-after': '3' },
      json: { error: { code: 'RATE_LIMITED', message: '同步请求过于频繁', details: {} } },
    }));
    const result2 = await h2.run();
    expect(result2.outcome).toBe('backoff');
    const runtime2 = await readSyncRuntimeState(h2.driver);
    expect(new Date(runtime2.retryAfterAt ?? NOW).getTime() - new Date(NOW).getTime()).toBe(3_000);
  });

  it('5xx → backoff', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({ status: 503, json: { code: 'SERVER_ERROR' } }));
    const result = await h.run();
    expect(result.outcome).toBe('backoff');
  });

  it('网络不可用 → backoff', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => {
      throw new SyncTransportError('network down', { code: 'NETWORK_UNAVAILABLE' });
    });
    const result = await h.run();
    expect(result.outcome).toBe('backoff');
  });

  it('413 → blocked', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', () => ({ status: 413, json: { code: 'SYNC_QUOTA_EXCEEDED' } }));
    const result = await h.run();
    expect(result.outcome).toBe('blocked');
  });

  it('410 LIBRARY_PURGED → unbound，业务数据保留', async () => {
    const h = await createHarness();
    await h.bind();
    await h.insertPlan('plan-keep');
    h.transport.onGet('/api/sync/v1/protocol', () => ({ status: 410, json: { code: 'LIBRARY_PURGED' } }));
    const result = await h.run();
    expect(result.outcome).toBe('unbound');
    // 业务数据保留，同步元数据清空、绑定置 unbound。
    expect(await h.count("SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-keep'")).toBe(1);
    const binding = await h.driver.query<Record<string, unknown>>('SELECT state, binding_generation FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('unbound');
    expect(Number(binding[0]?.['binding_generation'])).toBe(GEN + 1);
  });

  it('409 CONFLICT(library_not_bound) → 按 LIBRARY_PURGED 置 unbound 并保留业务数据', async () => {
    const h = await createHarness();
    await h.bind();
    await h.insertPlan('plan-keep');
    h.transport.onGet('/api/sync/v1/protocol', okProtocol);
    h.transport.onGet('/api/sync/v1/pull', () => ({
      status: 409,
      json: { error: { code: 'CONFLICT', message: '账号尚未建立同步计划库', details: { reason: 'library_not_bound' } } },
    }));
    const result = await h.run();
    expect(result.outcome).toBe('unbound');
    expect(await h.count("SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-keep'")).toBe(1);
    const binding = await h.driver.query<Record<string, unknown>>('SELECT state FROM sync_binding WHERE id = 1');
    expect(binding[0]?.['state']).toBe('unbound');
  });

  it('409 CURSOR_AHEAD 且本地领先 → repairing，保留发件箱', async () => {
    const h = await createHarness();
    await h.bind();
    await h.insertPlan('plan-local'); // 不在快照中 → 本地领先
    h.transport.onGet('/api/sync/v1/protocol', okProtocol);
    h.transport.onGet('/api/sync/v1/pull', () => ({
      status: 409,
      json: { error: { code: 'CURSOR_AHEAD', message: '拉取游标超前于服务端计划库', details: {} } },
    }));
    const cursorAheadSnapshot = exportSnapshot(createMergeState({ libraryId: LIBRARY_ID }));
    h.transport.onGet('/api/sync/v1/snapshot', () => ({
      status: 200,
      json: {
        library_id: LIBRARY_ID,
        epoch: EPOCH,
        library_seq: 4,
        purge_watermark: 0,
        protocol_version: SYNC_PROTOCOL_VERSION,
        merge_rules_version: SYNC_MERGE_RULES_VERSION,
        snapshot_id: 's1',
        state_hash: hashCanonicalValue(cursorAheadSnapshot),
        snapshot: cursorAheadSnapshot,
      },
    }));

    // 插入一条待发，验证 repairing 不丢发件箱。
    const op = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION, mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIBRARY_ID, planId: 'plan-local', replicaId: 'rep-1', replicaSeq: 1,
      actorMemberId: 'mem-owner', writes: [{ register: 'plan/title', value: 'T' }],
      knowledge: createMergeState({ libraryId: LIBRARY_ID }).knowledge, maxLamport: 0,
    });
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES (?, ?, 'plan-local', ?, ?, ?, ?, 'quarantined', NULL, NULL, ?)`,
      [op.opId, LIBRARY_ID, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), NOW],
    );

    const result = await h.run();
    expect(result.outcome).toBe('repairing');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_outbox')).toBe(1);
  });

  it('409 SNAPSHOT_REQUIRED → 拉取快照引导并记录 bootstrap', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/protocol', okProtocol);
    h.transport.onGet('/api/sync/v1/pull', () => ({
      status: 409,
      json: {
        error: {
          code: 'SNAPSHOT_REQUIRED',
          message: '同步日志已压缩',
          details: { reason: 'checkpoint_compacted', snapshot_seq: 4, library_seq: 4, epoch: EPOCH },
        },
      },
    }));
    const snapshotRequiredSnapshot = exportSnapshot(createMergeState({ libraryId: LIBRARY_ID }));
    h.transport.onGet('/api/sync/v1/snapshot', () => ({
      status: 200,
      json: {
        library_id: LIBRARY_ID,
        epoch: EPOCH,
        library_seq: 4,
        purge_watermark: 0,
        protocol_version: SYNC_PROTOCOL_VERSION,
        merge_rules_version: SYNC_MERGE_RULES_VERSION,
        snapshot_id: 'snap-1',
        compacted_until: 4,
        state_hash: hashCanonicalValue(snapshotRequiredSnapshot),
        snapshot: snapshotRequiredSnapshot,
      },
    }));

    const result = await h.run();
    expect(result.outcome).toBe('idle');
    expect(result.changeReason).toBe('bootstrap');
    expect(result.cursorLibrarySeq).toBe(4);
    expect(h.transport.requests.some((request) => request.path === '/api/sync/v1/snapshot')).toBe(true);
  });
});
