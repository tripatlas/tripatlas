import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import {
  applyOp,
  authorOp,
  createMergeState,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type SyncOp,
} from '@tripatlas/sync';

import {
  createSqliteBoundCommandRunner,
  createSqliteMaintenanceCoordinator,
  createSyncCoordinator,
  LOCAL_MIGRATIONS,
  migrate,
  readSyncRuntimeState,
  type BoundCommandRunner,
  type MaintenanceCoordinator,
  type SyncCoordinator,
} from '../src/index.js';
import { createNodeSqliteDriver } from '../src/nodeDriver.js';
import type { SqliteDriver, SqliteExecutor, SqlValue } from '../src/driver.js';
import { FakeSyncServerTransport } from './support/syncDoubles.js';

const tempDirs: string[] = [];
const drivers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

const LIBRARY_ID = 'lib-coord-1';
const EPOCH = 1;
const GEN = 5;
const NOW = '2026-01-01T00:00:00.000Z';
const ACTOR = 'mem-owner';

interface Tracker {
  depth: number;
  violations: string[];
}

function wrapDriver(inner: SqliteDriver, tracker: Tracker): SqliteDriver {
  return {
    kind: inner.kind,
    open: () => inner.open(),
    close: () => inner.close(),
    version: () => inner.version(),
    query: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly SqlValue[]) =>
      inner.query<T>(sql, params),
    execute: (sql: string, params?: readonly SqlValue[]) => inner.execute(sql, params),
    async transaction<T>(work: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
      tracker.depth += 1;
      try {
        return await inner.transaction(work);
      } finally {
        tracker.depth -= 1;
      }
    },
  };
}

function makeOp(input: { planId: string; register: string; value: unknown; replicaId: string; seq: number }): SyncOp {
  const state = createMergeState({ libraryId: LIBRARY_ID });
  const op = authorOp({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    libraryId: LIBRARY_ID,
    planId: input.planId,
    replicaId: input.replicaId,
    replicaSeq: input.seq,
    actorMemberId: ACTOR,
    writes: [{ register: input.register, value: input.value }],
    knowledge: state.knowledge,
    maxLamport: 0,
  });
  applyOp(state, op);
  return op;
}

interface Harness {
  driver: SqliteDriver;
  boundCommands: BoundCommandRunner;
  maintenance: MaintenanceCoordinator;
  transport: FakeSyncServerTransport;
  coordinator: SyncCoordinator;
  tracker: Tracker;
  setNow(iso: string): void;
  bind(epoch?: number): Promise<void>;
  insertOutbox(op: SyncOp): Promise<void>;
  count(sql: string, params?: readonly SqlValue[]): Promise<number>;
}

async function createHarness(options: { clientVersion?: string } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-coord-'));
  tempDirs.push(dir);
  const real = createNodeSqliteDriver(join(dir, 'workspace.db'));
  drivers.push(real);
  await real.open();
  await migrate(real, LOCAL_MIGRATIONS);

  const tracker: Tracker = { depth: 0, violations: [] };
  const driver = wrapDriver(real, tracker);
  const transport = new FakeSyncServerTransport();
  let nowIso = NOW;
  const clock = { nowIso: () => nowIso };
  const boundCommands = createSqliteBoundCommandRunner(driver, { now: () => nowIso });
  const maintenance = createSqliteMaintenanceCoordinator(driver, { now: () => nowIso });
  const coordinator = createSyncCoordinator({
    driver,
    maintenance,
    transport,
    boundCommands,
    clock,
    random: () => 0.5,
    clientVersion: options.clientVersion ?? '0.2.0',
  });

  const guard = (): void => {
    if (tracker.depth !== 0) tracker.violations.push(`transport called at depth ${tracker.depth}`);
  };

  // 默认协议协商与空 pull。
  transport.onGet('/api/sync/v1/protocol', () => {
    guard();
    return {
      status: 200,
      json: {
        instance_id: 'inst-1',
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        minClientVersion: '0.2.0',
      },
    };
  });
  transport.onGet('/api/sync/v1/pull', (req) => {
    guard();
    const since = Number(req.query?.['since'] ?? 0);
    return { status: 200, json: { epoch: EPOCH, library_seq: since, ops: [], next_cursor: since, has_more: false } };
  });

  return {
    driver,
    boundCommands,
    maintenance,
    transport,
    coordinator,
    tracker,
    setNow(iso: string) {
      nowIso = iso;
    },
    async bind(epoch = EPOCH) {
      await driver.execute(
        `INSERT INTO sync_binding (id, state, library_id, account_id, instance_id, epoch, binding_generation,
           replica_id, bound_at, updated_at, read_only)
         VALUES (1, 'bound', ?, 'acct-1', 'inst-1', ?, ?, 'replica-local', ?, ?, 0)
         ON CONFLICT(id) DO UPDATE SET state = 'bound', library_id = excluded.library_id, epoch = excluded.epoch,
           binding_generation = excluded.binding_generation, replica_id = excluded.replica_id,
           bound_at = excluded.bound_at, updated_at = excluded.updated_at, read_only = 0`,
        [LIBRARY_ID, epoch, GEN, NOW, NOW],
      );
    },
    async insertOutbox(op: SyncOp) {
      await driver.execute(
        `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport, envelope_json, state, depends_on_json, quarantine_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
        [op.opId, LIBRARY_ID, op.planId, op.replicaId, op.replicaSeq, op.lamport, JSON.stringify(op), NOW],
      );
    },
    async count(sql: string, params: readonly SqlValue[] = []) {
      const rows = await driver.query<Row>(sql, params);
      return Number(rows[0]?.['total'] ?? 0);
    },
  };
}

describe('syncCoordinator 单飞与事务边界', () => {
  it('并发两次 runSyncPass 只发一批网络请求，且 transport 调用时无打开事务', async () => {
    const h = await createHarness();
    await h.bind();
    const op = makeOp({ planId: 'plan-sync', register: 'plan/title', value: '远端标题', replicaId: 'rep-1', seq: 1 });
    h.transport.onGet('/api/sync/v1/pull', () => {
      if (h.tracker.depth !== 0) h.tracker.violations.push(`pull at depth ${h.tracker.depth}`);
      return {
        status: 200,
        json: { epoch: EPOCH, library_seq: 1, ops: [{ library_seq: 1, op }], next_cursor: 1, has_more: false },
      };
    });

    const [a, b] = await Promise.all([h.coordinator.runSyncPass(), h.coordinator.runSyncPass()]);
    expect(a).toBe(b);
    expect(a.outcome).toBe('pulled');
    expect(a.pulledOps).toBe(1);
    expect(a.changedPlanIds).toContain('plan-sync');
    expect(h.transport.count('GET', '/api/sync/v1/protocol')).toBe(1);
    expect(h.tracker.violations).toEqual([]);
  });
});

describe('syncCoordinator ack 五态', () => {
  it('accepted/duplicate/rejected_retryable/rejected_permanent/blocked 分别落库', async () => {
    const h = await createHarness();
    await h.bind();
    const ops = [
      makeOp({ planId: 'plan-a', register: 'plan/title', value: 'A', replicaId: 'rep-1', seq: 1 }),
      makeOp({ planId: 'plan-a', register: 'plan/origin', value: '上海', replicaId: 'rep-2', seq: 1 }),
      makeOp({ planId: 'plan-a', register: 'plan/notes', value: 'N', replicaId: 'rep-3', seq: 1 }),
      makeOp({ planId: 'plan-a', register: 'plan/destinations', value: ['杭州'], replicaId: 'rep-4', seq: 1 }),
      makeOp({ planId: 'plan-a', register: 'plan/travelers', value: 2, replicaId: 'rep-5', seq: 1 }),
    ];
    for (const op of ops) await h.insertOutbox(op);

    h.transport.onPost('/api/sync/v1/push', () => {
      if (h.tracker.depth !== 0) h.tracker.violations.push(`push at depth ${h.tracker.depth}`);
      return {
        status: 200,
        json: {
          epoch: EPOCH,
          library_seq: 2,
          results: [
            { op_id: ops[0]!.opId, status: 'accepted', library_seq: 1 },
            { op_id: ops[1]!.opId, status: 'duplicate', library_seq: 2 },
            { op_id: ops[2]!.opId, status: 'rejected_retryable', code: 'RATE_LIMITED' },
            { op_id: ops[3]!.opId, status: 'rejected_permanent', code: 'INVALID_REGISTER_VALUE' },
            { op_id: ops[4]!.opId, status: 'blocked', code: 'ACCOUNT_BANNED' },
          ],
        },
      };
    });

    const result = await h.coordinator.runSyncPass();
    expect(result.pushedOps).toBe(5);
    expect(result.acceptedAcks).toBe(2);

    const rows = await h.driver.query<Row>('SELECT op_id, state FROM sync_outbox');
    const state = new Map(rows.map((row) => [String(row['op_id']), row['state']]));
    expect(state.has(ops[0]!.opId)).toBe(false); // accepted → 删除
    expect(state.has(ops[1]!.opId)).toBe(false); // duplicate → 删除
    expect(state.get(ops[2]!.opId)).toBe('pending'); // retryable → 保留
    expect(state.get(ops[3]!.opId)).toBe('quarantined');
    expect(state.get(ops[4]!.opId)).toBe('quarantined');

    const receipts = await h.driver.query<Row>('SELECT op_id, status FROM sync_ack_receipts');
    const byId = new Map(receipts.map((row) => [String(row['op_id']), row['status']]));
    expect(byId.get(ops[0]!.opId)).toBe('accepted');
    expect(byId.get(ops[1]!.opId)).toBe('duplicate');
    expect(byId.has(ops[2]!.opId)).toBe(false); // retryable 不写终态回执
    expect(byId.get(ops[3]!.opId)).toBe('rejected_permanent');
    expect(byId.get(ops[4]!.opId)).toBe('blocked');

    expect(await h.count('SELECT library_seq AS total FROM sync_cursor WHERE id = 1')).toBe(0);
    expect(h.tracker.violations).toEqual([]);
  });
});

describe('syncCoordinator 损坏发件箱信封', () => {
  it('隔离损坏信封并继续推送其余有效操作', async () => {
    const h = await createHarness();
    await h.bind();
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op-corrupt', ?, 'plan-a', 'rep-bad', 0, 1, '{broken', 'pending', NULL, NULL, ?)`,
      [LIBRARY_ID, NOW],
    );
    const valid = makeOp({ planId: 'plan-a', register: 'plan/title', value: '有效操作', replicaId: 'rep-1', seq: 1 });
    await h.insertOutbox(valid);
    let pushedOpIds: string[] = [];
    h.transport.onPost('/api/sync/v1/push', (req) => {
      const body = req.json as { ops?: Array<{ opId: string }> };
      pushedOpIds = (body.ops ?? []).map((op) => op.opId);
      return {
        status: 200,
        json: {
          epoch: EPOCH,
          library_seq: 1,
          results: [{ op_id: valid.opId, status: 'accepted', library_seq: 1 }],
        },
      };
    });

    const result = await h.coordinator.runSyncPass();
    expect(pushedOpIds).toEqual([valid.opId]);
    expect(result.pushedOps).toBe(1);
    expect(result.acceptedAcks).toBe(1);
    const rows = await h.driver.query<Row>(
      'SELECT op_id, state, quarantine_code, depends_on_json FROM sync_outbox ORDER BY op_id',
    );
    expect(rows).toEqual([
      {
        op_id: 'op-corrupt',
        state: 'quarantined',
        quarantine_code: 'INVALID_ENVELOPE',
        depends_on_json: '[]',
      },
    ]);
  });

  it('仅有损坏信封时隔离后仍拉取并正常结束', async () => {
    const h = await createHarness();
    await h.bind();
    await h.driver.execute(
      `INSERT INTO sync_outbox (op_id, library_id, plan_id, replica_id, replica_seq, lamport,
         envelope_json, state, depends_on_json, quarantine_code, created_at)
       VALUES ('op-corrupt-only', ?, 'plan-a', 'rep-bad', 1, 1, '{broken', 'pending', NULL, NULL, ?)`,
      [LIBRARY_ID, NOW],
    );
    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('idle');
    expect(h.transport.count('POST', '/api/sync/v1/push')).toBe(0);
    expect(h.transport.count('GET', '/api/sync/v1/pull')).toBeGreaterThan(0);
    const rows = await h.driver.query<Row>(
      'SELECT state, quarantine_code FROM sync_outbox WHERE op_id = ?',
      ['op-corrupt-only'],
    );
    expect(rows).toEqual([{ state: 'quarantined', quarantine_code: 'INVALID_ENVELOPE' }]);
  });
});

describe('syncCoordinator 维护闸门与守卫', () => {
  it('runExclusive(backup) 能 abort 在途同步：outcome=cancelled 且无数据写入', async () => {
    const h = await createHarness();
    await h.bind();
    const op = makeOp({ planId: 'plan-a', register: 'plan/title', value: 'A', replicaId: 'rep-1', seq: 1 });
    await h.insertOutbox(op);

    h.transport.onPost('/api/sync/v1/push', (req) => {
      return new Promise((_resolve, reject) => {
        const signal = req.signal;
        const fail = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    });

    const passPromise = h.coordinator.runSyncPass();
    // 等到 push 请求已发出。
    for (let i = 0; i < 50 && h.transport.requests.every((r) => r.path !== '/api/sync/v1/push'); i += 1) {
      await Promise.resolve();
    }
    await h.maintenance.runExclusive('backup', async () => undefined);
    const result = await passPromise;

    expect(result.outcome).toBe('cancelled');
    // 数据表零写入。
    expect(await h.count("SELECT COUNT(*) AS total FROM sync_outbox WHERE state = 'pending'")).toBe(1);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_ack_receipts')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
  });

  it('维护进行中触发同步 → paused，且不进入 backoff', async () => {
    const h = await createHarness();
    await h.bind();
    let inside = false;
    await h.maintenance.runExclusive('clear', async () => {
      inside = true;
      const result = await h.coordinator.runSyncPass();
      expect(result.outcome).toBe('paused');
    });
    expect(inside).toBe(true);
    const runtime = await readSyncRuntimeState(h.driver);
    expect(runtime.state).not.toBe('backoff');
  });

  it('落地前 assertBindingGeneration 不匹配 → cancelled 零数据写入', async () => {
    const h = await createHarness();
    await h.bind();
    const op = makeOp({ planId: 'plan-a', register: 'plan/title', value: 'A', replicaId: 'rep-1', seq: 1 });
    h.transport.onGet('/api/sync/v1/pull', async () => {
      // 模拟外部解绑/重绑：代次变化。
      await h.driver.execute('UPDATE sync_binding SET binding_generation = binding_generation + 1 WHERE id = 1');
      return { status: 200, json: { epoch: EPOCH, library_seq: 1, ops: [{ library_seq: 1, op }], next_cursor: 1, has_more: false } };
    });
    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('cancelled');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM plans')).toBe(0);
  });

  it('落地事务内 state=unbound → 回滚，无数据写入', async () => {
    const h = await createHarness();
    await h.bind();
    const op = makeOp({ planId: 'plan-a', register: 'plan/title', value: 'A', replicaId: 'rep-1', seq: 1 });
    h.transport.onGet('/api/sync/v1/pull', async () => {
      // 迟到解绑：state=unbound 但代次不变。
      await h.driver.execute("UPDATE sync_binding SET state = 'unbound' WHERE id = 1");
      return { status: 200, json: { epoch: EPOCH, library_seq: 1, ops: [{ library_seq: 1, op }], next_cursor: 1, has_more: false } };
    });
    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('cancelled');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_cursor')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
    expect(await h.count('SELECT COUNT(*) AS total FROM plans')).toBe(0);
  });
});

describe('syncCoordinator 退避', () => {
  it('连续 5xx 的 retry_after_at 单调增长并封顶；成功一次后重置 attempt', async () => {
    const h = await createHarness();
    await h.bind();
    let mode: 'fail' | 'ok' = 'fail';
    h.transport.onGet('/api/sync/v1/protocol', () => {
      if (mode === 'fail') return { status: 500, json: { code: 'INTERNAL_ERROR' } };
      return {
        status: 200,
        json: {
          instance_id: 'inst-1',
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
          minClientVersion: '0.2.0',
        },
      };
    });

    const retryAts: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      h.setNow(NOW); // 固定时钟：retry_after_at = now + delay
      const result = await h.coordinator.runSyncPass();
      expect(result.outcome).toBe('backoff');
      const runtime = await readSyncRuntimeState(h.driver);
      expect(runtime.attemptCount).toBe(i + 1);
      retryAts.push(new Date(runtime.retryAfterAt ?? NOW).getTime() - new Date(NOW).getTime());
    }
    // 单调增长（严格），最终封顶 300s。
    for (let i = 1; i < retryAts.length; i += 1) {
      expect(retryAts[i]!).toBeGreaterThan(retryAts[i - 1]!);
    }
    expect(retryAts[retryAts.length - 1]).toBe(300_000);

    // 成功一次 → attempt 重置为 0、state=idle。
    mode = 'ok';
    const ok = await h.coordinator.runSyncPass();
    expect(ok.outcome).toBe('idle');
    const runtime = await readSyncRuntimeState(h.driver);
    expect(runtime.attemptCount).toBe(0);
    expect(runtime.state).toBe('idle');
  });
});

describe('syncCoordinator 游标与协议协商', () => {
  it('空可见操作页（不可见条目推进 next_cursor）持久化游标并按 has_more 继续翻页', async () => {
    const h = await createHarness();
    await h.bind();
    const state = createMergeState({ libraryId: LIBRARY_ID });
    const op = makeOp({ planId: 'plan-invisible', register: 'plan/title', value: '第二页', replicaId: 'rep-1', seq: 1 });
    h.transport.onGet('/api/sync/v1/pull', (req) => {
      const since = Number(req.query?.['since'] ?? 0);
      if (since === 0) {
        return {
          status: 200,
          json: { epoch: EPOCH, library_seq: 10, ops: [], next_cursor: 5, has_more: true },
        };
      }
      expect(since).toBe(5);
      return {
        status: 200,
        json: { epoch: EPOCH, library_seq: 10, ops: [{ library_seq: 6, plan_id: 'plan-invisible', op }], next_cursor: 6, has_more: false },
      };
    });
    void state;
    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('pulled');
    expect(result.pulledOps).toBe(1);
    expect(result.cursorLibrarySeq).toBe(6);
    const cursor = await h.driver.query<Row>('SELECT epoch, library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(cursor[0]?.['library_seq'])).toBe(6);
    expect(Number(cursor[0]?.['epoch'])).toBe(EPOCH);
  });

  it('仅空页且 has_more=false 时也把 next_cursor 持久化', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/pull', () => ({
      status: 200,
      json: { epoch: EPOCH, library_seq: 9, ops: [], next_cursor: 9, has_more: false },
    }));
    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('idle');
    expect(result.cursorLibrarySeq).toBe(9);
    const cursor = await h.driver.query<Row>('SELECT library_seq FROM sync_cursor WHERE id = 1');
    expect(Number(cursor[0]?.['library_seq'])).toBe(9);
  });

  it('响应带 camelCase 协议字段但最低客户端版本高于当前客户端 → blocked', async () => {
    const h = await createHarness({ clientVersion: '0.1.0' });
    await h.bind();
    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('blocked');
    expect(result.failure?.code).toBe('CLIENT_VERSION_TOO_OLD');
    const runtime = await readSyncRuntimeState(h.driver);
    expect(runtime.state).toBe('blocked');
    expect(h.transport.count('GET', '/api/sync/v1/protocol')).toBe(1);
    expect(h.transport.count('GET', '/api/sync/v1/pull')).toBe(0);
  });

  it('协议协商请求携带 protocol_version / merge_rules_version / client_version', async () => {
    const h = await createHarness();
    await h.bind();
    await h.coordinator.runSyncPass();
    const protocolReq = h.transport.requests.find((r) => r.path === '/api/sync/v1/protocol');
    expect(protocolReq?.query).toEqual({
      protocol_version: String(SYNC_PROTOCOL_VERSION),
      merge_rules_version: String(SYNC_MERGE_RULES_VERSION),
      client_version: '0.2.0',
    });
  });
});

describe('syncCoordinator PLAN_PURGED 与畸形快照', () => {
  async function seedPlan(h: Awaited<ReturnType<typeof createHarness>>, planId: string, op: SyncOp): Promise<void> {
    const state = createMergeState({ libraryId: LIBRARY_ID });
    applyOp(state, op);
    await h.driver.execute(
      'INSERT INTO sync_merge_state (id, library_id, state_json, updated_at) VALUES (1, ?, ?, ?)',
      [LIBRARY_ID, JSON.stringify(state), NOW],
    );
    await h.driver.execute(
      `INSERT INTO plans (id, title, origin, destinations_json, travelers, preferences_json,
         member_roles_json, owner_user_id, revision, created_at, updated_at)
       VALUES (?, '测试计划', '', '[]', 1, '{}', '[]', 'local-owner', 0, ?, ?)`,
      [planId, NOW, NOW],
    );
  }

  it('推送结果 PLAN_PURGED 清理业务行、基线候选与发件箱并保留隔离回执', async () => {
    const h = await createHarness();
    await h.bind();
    const op = makeOp({ planId: 'plan-purge', register: 'plan/title', value: '将被清除', replicaId: 'rep-1', seq: 1 });
    await seedPlan(h, 'plan-purge', op);
    h.insertOutbox(op);
    h.transport.onPost('/api/sync/v1/push', () => ({
      status: 200,
      json: {
        library_seq: 2,
        epoch: EPOCH,
        results: [{ op_id: op.opId, plan_id: 'plan-purge', status: 'rejected_permanent', code: 'PLAN_PURGED', library_seq: 1 }],
      },
    }));

    const result = await h.coordinator.runSyncPass();
    expect(result.changedPlanIds).toContain('plan-purge');
    expect(await h.count("SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-purge'")).toBe(0);
    const rows = await h.driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
    const baseline = JSON.parse(String(rows[0]?.['state_json'])) as {
      purgedPlanIds: string[];
      plans: Record<string, unknown>;
    };
    expect(baseline.purgedPlanIds).toContain('plan-purge');
    expect(baseline.plans['plan-purge']).toBeUndefined();
    const outbox = await h.driver.query<Row>('SELECT state, quarantine_code FROM sync_outbox WHERE op_id = ?', [op.opId]);
    expect(outbox[0]?.['state']).toBe('quarantined');
    expect(outbox[0]?.['quarantine_code']).toBe('PLAN_PURGED');
    const runtime = await readSyncRuntimeState(h.driver);
    expect(runtime.state).toBe('idle');
  });

  it('410 PLAN_PURGED 按失败详情 plan_id 清理该计划作用域与基线', async () => {
    const h = await createHarness();
    await h.bind();
    const op = makeOp({ planId: 'plan-purge', register: 'plan/title', value: '将被清除', replicaId: 'rep-1', seq: 1 });
    await seedPlan(h, 'plan-purge', op);
    h.transport.onGet('/api/sync/v1/protocol', () => ({
      status: 410,
      json: { error: { code: 'PLAN_PURGED', message: '计划已彻底删除', details: { plan_id: 'plan-purge' } } },
    }));

    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('idle');
    expect(result.changedPlanIds).toEqual(['plan-purge']);
    expect(result.changeReason).toBe('purge');
    expect(result.failure?.code).toBe('PLAN_PURGED');
    expect(await h.count("SELECT COUNT(*) AS total FROM plans WHERE id = 'plan-purge'")).toBe(0);
    const rows = await h.driver.query<Row>('SELECT state_json FROM sync_merge_state WHERE id = 1');
    const baseline = JSON.parse(String(rows[0]?.['state_json'])) as {
      purgedPlanIds: string[];
      plans: Record<string, unknown>;
    };
    expect(baseline.purgedPlanIds).toContain('plan-purge');
    expect(baseline.plans['plan-purge']).toBeUndefined();
    const runtime = await readSyncRuntimeState(h.driver);
    expect(runtime.state).toBe('idle');
    expect(runtime.lastErrorCode).toBe('PLAN_PURGED');
  });

  it('修复路径收到畸形快照包装层时进入退避而非抛裸异常', async () => {
    const h = await createHarness();
    await h.bind();
    h.transport.onGet('/api/sync/v1/pull', () => ({
      status: 409,
      json: { error: { code: 'CURSOR_AHEAD', message: '游标超前', details: {} } },
    }));
    h.transport.onGet('/api/sync/v1/snapshot', () => ({
      status: 200,
      json: {
        library_id: LIBRARY_ID,
        epoch: EPOCH,
        library_seq: 1,
        purge_watermark: -1,
        protocol_version: SYNC_PROTOCOL_VERSION,
        merge_rules_version: SYNC_MERGE_RULES_VERSION,
        snapshot: {
          libraryId: LIBRARY_ID,
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
          knowledge: { frontier: {}, sparse: [] },
          maxLamport: 0,
          plans: {},
          purgedPlanIds: [],
        },
      },
    }));

    const result = await h.coordinator.runSyncPass();
    expect(result.outcome).toBe('backoff');
    expect(result.failure?.code).toBe('SERVER_ERROR');
    expect(await h.count('SELECT COUNT(*) AS total FROM sync_merge_state')).toBe(0);
  });
});
