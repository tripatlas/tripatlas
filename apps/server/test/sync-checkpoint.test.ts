/**
 * 同步日志压缩与检查点持久化：快照写入、旧操作清理、游标缺口、配额上限。
 */
import { describe, expect, it } from 'vitest';
import {
  authorOp,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type SyncOp,
} from '@tripatlas/sync';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function buildLocalRegisters(ownerMemberId: string, title: string): Record<string, unknown> {
  return {
    'plan/title': title,
    'plan/origin': '昆明',
    'plan/destinations': ['大理'],
    'plan/dates': { from: null, to: null },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': null,
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName: '检查点测试用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

interface BoundContext {
  ownerToken: string;
  deviceToken: string;
  planId: string;
  ownerMemberId: string;
  libraryId: string;
  libraryEpoch: number;
  baselineOps: number;
  baselineSeq: number;
}

async function bindLibrary(harness: Harness): Promise<BoundContext> {
  const owner = await registerUser(harness, 'checkpoint@example.com');
  const created = await createPlan(harness, owner.token, '检查点测试');
  const issued = await harness
    .request()
    .post('/api/auth/device-credentials')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ label: '检查点测试设备' });
  expect(issued.status).toBe(201);
  const deviceToken = String(issued.body.token);

  const manifestHash = 'checkpoint-manifest-v1';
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
      local_plans: { [created.planId]: buildLocalRegisters(created.ownerMemberId, '检查点测试') },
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
    ownerToken: owner.token,
    deviceToken,
    planId: created.planId,
    ownerMemberId: created.ownerMemberId,
    libraryId: String(confirm.body.library_id),
    libraryEpoch: Number(confirm.body.epoch ?? 1),
    baselineOps: Number(confirm.body.baseline_ops),
    baselineSeq: Number(confirm.body.library_seq),
  };
}

function makeTitleOps(ctx: BoundContext, count: number): SyncOp[] {
  const ops: SyncOp[] = [];
  for (let index = 0; index < count; index += 1) {
    const replicaSeq = index + 1;
    ops.push(authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: ctx.libraryId,
      planId: ctx.planId,
      replicaId: 'client:checkpoint',
      replicaSeq,
      actorMemberId: ctx.ownerMemberId,
      writes: [{ register: 'plan/title', value: `压缩标题-${replicaSeq}` }],
      knowledge: replicaSeq === 1
        ? { frontier: {}, sparse: [] }
        : { frontier: { 'client:checkpoint': replicaSeq - 1 }, sparse: [] },
      maxLamport: replicaSeq - 1,
    }));
  }
  return ops;
}

describe('同步检查点与日志压缩', () => {
  it('达到阈值后持久化快照、压缩旧日志、扣减配额并拒绝旧游标拉取', async () => {
    const harness = await createHarness();
    try {
      harness.config.syncCheckpointIntervalOps = 0;
      const ctx = await bindLibrary(harness);
      harness.config.syncCheckpointIntervalOps = ctx.baselineOps + 3;
      const ops = makeTitleOps(ctx, 3);
      const pushed = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${ctx.deviceToken}`)
        .send({ ops });
      expect(pushed.status).toBe(200);
      for (const result of pushed.body.results as Array<Record<string, unknown>>) {
        expect(result.status).toBe('accepted');
      }
      const checkpointSeq = ctx.baselineSeq + 3;

      const snapshots = await harness.db.query<Record<string, unknown>>(
        'SELECT id, library_id, epoch, library_seq, purge_watermark, snapshot_json FROM sync_snapshots WHERE library_id = ?',
        [ctx.libraryId],
      );
      expect(snapshots.rows).toHaveLength(1);
      const row = snapshots.rows[0]!;
      expect(row.library_seq).toBe(checkpointSeq);
      const snapshotJson = String(row.snapshot_json);
      const payload = JSON.parse(snapshotJson) as Record<string, unknown>;
      expect(payload.library_id).toBe(ctx.libraryId);
      expect(payload.library_seq).toBe(checkpointSeq);
      expect(payload.compacted_until).toBe(checkpointSeq);
      expect(typeof payload.snapshot_id).toBe('string');
      expect(payload.protocol_version).toBe(SYNC_PROTOCOL_VERSION);
      expect(payload.merge_rules_version).toBe(SYNC_MERGE_RULES_VERSION);
      expect(Array.isArray(payload.conflicts)).toBe(true);
      expect(Array.isArray(payload.purge_tombstones)).toBe(true);
      expect(Array.isArray(payload.replica_ids)).toBe(true);
      expect((payload.snapshot as { plans?: Record<string, unknown> }).plans?.[ctx.planId]).toBeTruthy();

      const remainingOps = await harness.db.query<{ total: number | string }>(
        'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ? AND library_seq <= ?',
        [ctx.libraryId, checkpointSeq],
      );
      expect(Number(remainingOps.rows[0]?.total)).toBe(0);
      const usage = await harness.db.query<Record<string, unknown>>(
        'SELECT op_count, snapshot_bytes, storage_bytes FROM sync_quota_usage WHERE library_id = ?',
        [ctx.libraryId],
      );
      expect(Number(usage.rows[0]?.op_count)).toBe(0);
      expect(Number(usage.rows[0]?.snapshot_bytes)).toBe(Buffer.byteLength(snapshotJson, 'utf8'));
      expect(Number(usage.rows[0]?.storage_bytes)).toBe(Buffer.byteLength(snapshotJson, 'utf8'));

      const snapshot = await harness
        .request()
        .get('/api/sync/v1/snapshot')
        .set('Authorization', `Bearer ${ctx.deviceToken}`);
      expect(snapshot.status).toBe(200);
      expect(snapshot.body.snapshot_id).toBe(payload.snapshot_id);
      expect(Number(snapshot.body.library_seq)).toBe(checkpointSeq);
      expect(Number(snapshot.body.compacted_until)).toBe(checkpointSeq);

      const stalePull = await harness
        .request()
        .get('/api/sync/v1/pull?since=0&limit=50')
        .set('Authorization', `Bearer ${ctx.deviceToken}`);
      expect(stalePull.status).toBe(409);
      expect(stalePull.body.error.code).toBe('SNAPSHOT_REQUIRED');
      expect(stalePull.body.error.details).toMatchObject({
        reason: 'checkpoint_compacted',
        snapshot_seq: checkpointSeq,
        library_seq: checkpointSeq,
      });
      const currentPull = await harness
        .request()
        .get(`/api/sync/v1/pull?since=${checkpointSeq}&limit=50`)
        .set('Authorization', `Bearer ${ctx.deviceToken}`);
      expect(currentPull.status).toBe(200);
      expect(currentPull.body.ops).toEqual([]);

      // 压缩后重放旧操作仍依据合并状态判定为 duplicate，不重复写入日志。
      const replay = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${ctx.deviceToken}`)
        .send({ ops: [ops[2]] });
      expect(replay.status).toBe(200);
      const replayResult = (replay.body.results as Array<Record<string, unknown>>)[0]!;
      expect(replayResult.status).toBe('duplicate');
      expect(replayResult.library_seq).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  it('单计划日志数超过上限时拒绝新操作，且不影响同库其他计划', async () => {
    const harness = await createHarness();
    try {
      harness.config.syncCheckpointIntervalOps = 0;
      const ctx = await bindLibrary(harness);
      harness.config.syncMaxOpsPerPlan = ctx.baselineOps + 1;
      const [first, second] = makeTitleOps(ctx, 2);
      const pushed = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${ctx.deviceToken}`)
        .send({ ops: [first, second] });
      expect(pushed.status).toBe(200);
      const results = pushed.body.results as Array<Record<string, unknown>>;
      expect(results[0]?.status).toBe('accepted');
      expect(results[1]?.status).toBe('rejected_retryable');
      expect(results[1]?.code).toBe('SYNC_QUOTA_EXCEEDED');
      const opCount = await harness.db.query<{ total: number | string }>(
        'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ? AND plan_id = ?',
        [ctx.libraryId, ctx.planId],
      );
      expect(Number(opCount.rows[0]?.total)).toBe(ctx.baselineOps + 1);
    } finally {
      await harness.cleanup();
    }
  });

  it('账号级 max_ops 覆盖生效并拒绝推送', async () => {
    const harness = await createHarness();
    try {
      harness.config.syncCheckpointIntervalOps = 0;
      const ctx = await bindLibrary(harness);
      await harness.db.exec(
        `INSERT INTO sync_quota_limits
           (library_id, max_storage_bytes, max_ops, max_snapshot_bytes, max_blobs, updated_at)
         VALUES (?, 1048576, ?, 1048576, 100, '2026-01-01T00:00:00.000Z')`,
        [ctx.libraryId, ctx.baselineOps],
      );
      const [op] = makeTitleOps(ctx, 1);
      const pushed = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${ctx.deviceToken}`)
        .send({ ops: [op] });
      expect(pushed.status).toBe(200);
      const result = (pushed.body.results as Array<Record<string, unknown>>)[0]!;
      expect(result.status).toBe('rejected_retryable');
      expect(result.code).toBe('SYNC_QUOTA_EXCEEDED');
    } finally {
      await harness.cleanup();
    }
  });

  it('快照超过 max_snapshot_bytes 时检查点失败并回滚整次推送', async () => {
    const harness = await createHarness();
    try {
      harness.config.syncCheckpointIntervalOps = 0;
      const ctx = await bindLibrary(harness);
      await harness.db.exec(
        `INSERT INTO sync_quota_limits
           (library_id, max_storage_bytes, max_ops, max_snapshot_bytes, max_blobs, updated_at)
         VALUES (?, 1048576, 100000, 10, 100, '2026-01-01T00:00:00.000Z')`,
        [ctx.libraryId],
      );
      harness.config.syncCheckpointIntervalOps = 1;
      const [op] = makeTitleOps(ctx, 1);
      const pushed = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${ctx.deviceToken}`)
        .send({ ops: [op] });
      expect(pushed.status).toBe(200);
      const result = (pushed.body.results as Array<Record<string, unknown>>)[0]!;
      expect(result.status).toBe('rejected_retryable');
      expect(result.code).toBe('SYNC_QUOTA_EXCEEDED');

      const snapshotCount = await harness.db.query<{ total: number | string }>(
        'SELECT COUNT(*) AS total FROM sync_snapshots WHERE library_id = ?',
        [ctx.libraryId],
      );
      expect(Number(snapshotCount.rows[0]?.total)).toBe(0);
      const opCount = await harness.db.query<{ total: number | string }>(
        'SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ?',
        [ctx.libraryId],
      );
      expect(Number(opCount.rows[0]?.total)).toBe(ctx.baselineOps);
      const library = await harness.db.query<{ library_seq: number | string }>(
        'SELECT library_seq FROM plan_libraries WHERE id = ?',
        [ctx.libraryId],
      );
      expect(Number(library.rows[0]?.library_seq)).toBe(ctx.baselineSeq);
    } finally {
      await harness.cleanup();
    }
  });
});
