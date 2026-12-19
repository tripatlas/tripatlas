/**
 * 同步规模基线：多设备副本批量写入并检查落库/拉取一致性；门限宽松以避免 CI 抖动。
 * PostgreSQL 规模基线与 SQLite 共用同一场景，设置 TEST_DATABASE_URL 后执行。
 */
import { describe, expect, it } from 'vitest';
import { authorOp, SYNC_MERGE_RULES_VERSION, SYNC_PROTOCOL_VERSION, type SyncOp } from '@tripatlas/sync';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const PG_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';
const OP_COUNT_PER_REPLICA = 20;
const REPLICAS = ['perf-r1', 'perf-r2', 'perf-r3'] as const;

function registers(ownerMemberId: string, title: string): Record<string, unknown> {
  return {
    'plan/title': title,
    'plan/origin': '上海',
    'plan/destinations': ['杭州'],
    'plan/dates': { from: null, to: null },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': null,
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName: '性能基线用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

async function setup(harness: Harness, suffix: string) {
  const owner = await registerUser(harness, `scale-${suffix}@example.com`);
  const plan = await createPlan(harness, owner.token, `规模基线计划-${suffix}`);
  const issued = await harness
    .request()
    .post('/api/auth/device-credentials')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ label: '规模基线设备' });
  expect(issued.status).toBe(201);
  const deviceToken = String(issued.body.token);
  const manifestHash = `scale-manifest-${suffix}`;
  const begin = await harness
    .request()
    .post('/api/sync/v1/bind/begin')
    .set('Authorization', `Bearer ${deviceToken}`)
    .send({ manifest_hash: manifestHash });
  expect(begin.status).toBe(201);
  const bindingSessionId = String(begin.body.binding_session_id);
  const previewToken = String(begin.body.preview_token);
  const preview = await harness
    .request()
    .post('/api/sync/v1/bind/preview')
    .set('Authorization', `Bearer ${deviceToken}`)
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      local_plans: { [plan.planId]: registers(plan.ownerMemberId, `规模基线计划-${suffix}`) },
    });
  expect(preview.status).toBe(200);
  const confirm = await harness
    .request()
    .post('/api/sync/v1/bind/confirm')
    .set('Authorization', `Bearer ${deviceToken}`)
    .send({
      binding_session_id: bindingSessionId,
      preview_token: previewToken,
      manifest_hash: manifestHash,
      preview_hash: preview.body.preview_hash,
    });
  expect(confirm.status).toBe(200);
  return {
    deviceToken,
    libraryId: String(confirm.body.library_id),
    librarySeq: Number(confirm.body.library_seq),
    planId: plan.planId,
    ownerMemberId: plan.ownerMemberId,
  };
}

async function runScale(harness: Harness, suffix: string): Promise<void> {
  const ctx = await setup(harness, suffix);
  const started = Date.now();
  const total = OP_COUNT_PER_REPLICA * REPLICAS.length;
  const allOps: SyncOp[] = [];
  for (const replica of REPLICAS) {
    for (let index = 1; index <= OP_COUNT_PER_REPLICA; index += 1) {
      allOps.push(
        authorOp({
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
          libraryId: ctx.libraryId,
          planId: ctx.planId,
          replicaId: replica,
          replicaSeq: index,
          actorMemberId: ctx.ownerMemberId,
          writes: [{ register: 'plan/notes', value: `${replica}-${index}` }],
          knowledge:
            index === 1
              ? { frontier: {}, sparse: [] }
              : { frontier: { [replica]: index - 1 }, sparse: [] },
          maxLamport: index - 1,
        }),
      );
    }
  }

  let accepted = 0;
  for (let offset = 0; offset < allOps.length; offset += 20) {
    const batch = allOps.slice(offset, offset + 20);
    const push = await harness
      .request()
      .post('/api/sync/v1/push')
      .set('Authorization', `Bearer ${ctx.deviceToken}`)
      .send({ ops: batch });
    expect(push.status).toBe(200);
    for (const item of push.body.results as Array<{ status: string }>) {
      expect(item.status).toBe('accepted');
      accepted += 1;
    }
  }
  expect(accepted).toBe(total);

  const pushAgain = await harness
    .request()
    .post('/api/sync/v1/push')
    .set('Authorization', `Bearer ${ctx.deviceToken}`)
    .send({ ops: allOps.slice(-20) });
  expect(pushAgain.status).toBe(200);
  expect((pushAgain.body.results as Array<{ status: string }>).every((item) => item.status === 'duplicate')).toBe(true);

  const snapshot = await harness
    .request()
    .get('/api/sync/v1/snapshot')
    .set('Authorization', `Bearer ${ctx.deviceToken}`);
  expect(snapshot.status).toBe(200);
  expect(Number(snapshot.body.library_seq)).toBe(ctx.librarySeq + total);
  expect((snapshot.body.conflicts as unknown[]).length).toBeGreaterThanOrEqual(1);
  expect((snapshot.body.conflicts as unknown[]).length).toBeLessThanOrEqual(REPLICAS.length);

  const pulled = await harness
    .request()
    .get(`/api/sync/v1/pull?since=${ctx.librarySeq}&limit=50`)
    .set('Authorization', `Bearer ${ctx.deviceToken}`);
  expect(pulled.status).toBe(200);
  expect(pulled.body.ops).toHaveLength(50);
  expect(pulled.body.has_more).toBe(true);
  const next = await harness
    .request()
    .get(`/api/sync/v1/pull?since=${Number(pulled.body.next_cursor)}&limit=50`)
    .set('Authorization', `Bearer ${ctx.deviceToken}`);
  expect(next.status).toBe(200);
  expect(next.body.ops).toHaveLength(total - 50);
  expect(next.body.has_more).toBe(false);

  const elapsed = Date.now() - started;
  // 宽松门限：只防止明显回归（如每条操作重复重算全库），不做硬性 SLA。
  expect(elapsed).toBeLessThan(20_000);
}

describe('同步规模基线（SQLite）', () => {
  it('三设备副本批量写入并完成拉取与冲突留存，耗时在基线门限内', async () => {
    const harness = await createHarness({ config: { syncCheckpointIntervalOps: 500 } });
    try {
      await runScale(harness, 'sqlite');
    } finally {
      await harness.cleanup();
    }
  });
});

describe.skipIf(!PG_URL)('同步规模基线（PostgreSQL）', () => {
  it('同一规模场景在 PostgreSQL 下完成并满足门限', async () => {
    const harness = await createHarness({
      config: { databaseUrl: PG_URL, syncCheckpointIntervalOps: 500 },
    });
    try {
      await runScale(harness, `pg-${Date.now()}`);
    } finally {
      await harness.cleanup();
    }
  });
});
