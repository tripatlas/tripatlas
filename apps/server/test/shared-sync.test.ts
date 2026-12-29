/**
 * 共享计划离线同步 API：成员发现、单计划快照/操作日志读取与按角色授权写入。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

import {
  applyOp,
  authorOp,
  createMergeState,
  hashCanonicalValue,
  listConflicts,
  planRegisterPath,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import { newId, nowIso } from '../src/lib/ids.js';
import { countProjectionEntities } from '../src/modules/syncLibrary/entityLimits.js';
import { SyncLibraryRepository } from '../src/modules/syncLibrary/repository.js';
import { materializeServerPlanProjection } from '../src/modules/syncLibrary/projectionMaterializer.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

interface TestUser {
  token: string;
  userId: string;
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function expenseRevision(payerId: string, amountCents: number, note: string, attachmentIds: string[] = []): Record<string, unknown> {
  return {
    occurredOn: '2031-05-01',
    phaseId: null,
    phaseAuto: true,
    category: '餐饮',
    paymentMethod: '现金',
    payerId,
    amountCents,
    amountCnyCents: amountCents,
    currency: 'CNY',
    fxRate: null,
    unitBasis: 'per_item',
    unitPriceCents: null,
    quantity: null,
    splitMode: 'equal',
    participants: [payerId],
    shares: { [payerId]: amountCents },
    note,
    attachmentIds,
    relatedExpenseId: null,
    budgetItemId: null,
    nodeKey: null,
    createdAt: '2031-05-01T00:00:00.000Z',
  };
}

async function seedSharedPlan(
  harness: Harness,
  ownerUserId: string,
  planId: string,
  registers: Record<string, unknown>,
): Promise<{ libraryId: string; lastSeq: number }> {
  const now = nowIso();
  let libraryId = '';
  let lastSeq = 0;
  await harness.db.transaction(async (tx) => {
    const repo = new SyncLibraryRepository(tx);
    const library = await repo.ensureLibrary(ownerUserId, () => newId('lib'), now);
    libraryId = library.id;
    const existingState = await repo.findState(library.id);
    const state: MergeState = existingState
      ? (JSON.parse(String(existingState.state_json)) as MergeState)
      : createMergeState({
          libraryId: library.id,
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        });
    const replicaId = `seed:${planId}`;
    let replicaSeq = 0;
    const paths = Object.keys(registers).sort();
    for (const path of paths) {
      replicaSeq += 1;
      const op = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: library.id,
        planId,
        replicaId,
        replicaSeq,
        actorMemberId: 'm_owner',
        writes: [{ register: path, value: registers[path] }],
        knowledge: state.knowledge,
        maxLamport: state.maxLamport,
      });
      const applied = applyOp(state, op);
      if (applied.status !== 'applied') {
        throw new Error(`seed apply failed: ${applied.status} ${applied.code ?? ''}`);
      }
      const { librarySeq } = await repo.allocateLibrarySeq(library.id, now);
      await repo.insertOp({
        libraryId: library.id,
        librarySeq,
        opId: op.opId,
        planId,
        replicaId: op.replicaId,
        replicaSeq: op.replicaSeq,
        lamport: op.lamport,
        actorMemberId: op.actorMemberId,
        actorUserId: ownerUserId,
        deviceId: null,
        opType: 'baseline',
        payloadHash: op.payloadHash,
        payloadJson: JSON.stringify(op),
        createdAt: now,
      });
      lastSeq = librarySeq;
    }
    await tx.exec(
      `INSERT INTO plan_library_bindings
         (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
          bound_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      [planId, library.id, ownerUserId, `bind_${planId}`, lastSeq, now, now, now],
    );
    await repo.upsertState({
      libraryId: library.id,
      epoch: library.epoch,
      librarySeq: lastSeq,
      stateJson: JSON.stringify(state),
      now,
    });
    const projection = projectPlan(state, planId);
    await repo.replaceConflicts(
      library.id,
      planId,
      listConflicts(state)
        .filter((conflict) => conflict.planId === planId)
        .map((conflict) => ({
          conflictId: conflict.conflictId,
          register: conflict.register,
          candidates: conflict.candidates,
        })),
      now,
    );
    await materializeServerPlanProjection(tx, projection, {
      now,
      accountLinks: { m_owner: ownerUserId },
      fallbackOwnerUserId: ownerUserId,
    });
  });
  return { libraryId, lastSeq };
}

describe('共享计划同步 API', () => {
  let harness: Harness;
  let owner: TestUser;
  let admin: TestUser;
  let participant: TestUser;
  let outsider: TestUser;
  let ownerDevice: string;
  let adminDevice: string;
  let partDevice: string;
  let outsiderDevice: string;
  let planId: string;
  let libraryId: string;
  let lastSeq: number;
  let opSeq = 0;

  function pushOp(library: string, actorMemberId: string, writes: Array<{ register: string; value: unknown }>, replicaId = 'test:device'): SyncOp {
    opSeq += 1;
    return authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: library,
      planId,
      replicaId: `${replicaId}#${opSeq}`,
      replicaSeq: 1,
      actorMemberId,
      writes,
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 10_000 + opSeq,
    });
  }

  async function push(deviceToken: string, ops: SyncOp[]): Promise<Record<string, unknown>> {
    const response = await harness
      .request()
      .post(`/api/sync/v1/shared/plans/${planId}/ops`)
      .set(auth(deviceToken))
      .send({ ops });
    expect(response.status).toBe(200);
    return response.body as Record<string, unknown>;
  }

  beforeAll(async () => {
    harness = await createHarness();
    owner = await registerUser(harness, 'shared-owner@example.com', 'password-123', '共享所有者');
    admin = await registerUser(harness, 'shared-admin@example.com', 'password-123', '共享管理员');
    participant = await registerUser(harness, 'shared-part@example.com', 'password-123', '共享参与者');
    outsider = await registerUser(harness, 'shared-outsider@example.com', 'password-123', '外部用户');

    const created = await createPlan(harness, owner.token, '共享同步测试计划');
    planId = created.planId;

    const registers: Record<string, unknown> = {
      [planRegisterPath('title')]: '共享同步测试计划',
      [planRegisterPath('origin')]: '昆明',
      [planRegisterPath('destinations')]: ['大理'],
      [planRegisterPath('dates')]: { from: null, to: null },
      [planRegisterPath('travelers')]: 2,
      [planRegisterPath('budget')]: { minYuan: null, maxYuan: null },
      [planRegisterPath('preferences')]: {},
      [planRegisterPath('accommodationStandard')]: null,
      [planRegisterPath('memberRoles')]: [],
      [planRegisterPath('notes')]: null,
      [planRegisterPath('lifecycle')]: { deleted: false, deletedAt: null },
      [planRegisterPath('activeVersionId')]: null,
      'member/m_owner/profile': { displayName: '共享所有者', seq: 0 },
      'member/m_owner/role': 'owner',
      'member/m_owner/lifecycle': { status: 'active' },
      'member/m_admin/profile': { displayName: '共享管理员', seq: 1 },
      'member/m_admin/role': 'admin',
      'member/m_admin/lifecycle': { status: 'active' },
      'member/m_part/profile': { displayName: '共享参与者', seq: 2 },
      'member/m_part/role': 'participant',
      'member/m_part/lifecycle': { status: 'active' },
    };
    const seeded = await seedSharedPlan(harness, owner.userId, planId, registers);
    libraryId = seeded.libraryId;
    lastSeq = seeded.lastSeq;

    for (const [memberId, user, seq] of [
      ['m_owner', owner, 0],
      ['m_admin', admin, 1],
      ['m_part', participant, 2],
    ] as const) {
      await harness.db.exec(
        `INSERT OR IGNORE INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
         VALUES (?, ?, ?, ?, NULL, ?, ?, 'active')`,
        [planId, memberId, memberId === 'm_owner' ? 'owner' : memberId === 'm_admin' ? 'admin' : 'participant', memberId === 'm_owner' ? '共享所有者' : memberId === 'm_admin' ? '共享管理员' : '共享参与者', nowIso(), seq],
      );
      await harness.db.exec(
        `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
         VALUES (?, ?, ?, 'none', NULL)
         ON CONFLICT(plan_id, member_id) DO UPDATE SET user_id = excluded.user_id`,
        [planId, memberId, user.userId],
      );
    }

    async function issueDevice(user: TestUser, label: string): Promise<string> {
      const res = await harness
        .request()
        .post('/api/auth/device-credentials')
        .set(auth(user.token))
        .send({ label });
      expect(res.status).toBe(201);
      return String(res.body['token']);
    }
    ownerDevice = await issueDevice(owner, 'owner-device');
    adminDevice = await issueDevice(admin, 'admin-device');
    partDevice = await issueDevice(participant, 'part-device');
    outsiderDevice = await issueDevice(outsider, 'outsider-device');
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('成员只能发现自己可同步的计划，未登录 401、非成员不可读取', async () => {
    const noAuth = await harness.request().get('/api/sync/v1/shared/plans');
    expect(noAuth.status).toBe(401);

    for (const [device, role] of [
      [adminDevice, 'admin'],
      [partDevice, 'participant'],
    ] as const) {
      const res = await harness.request().get('/api/sync/v1/shared/plans').set(auth(device));
      expect(res.status).toBe(200);
      const plans = res.body['plans'] as Array<Record<string, unknown>>;
      expect(plans).toHaveLength(1);
      expect(plans[0]!['plan_id']).toBe(planId);
      expect(plans[0]!['library_id']).toBe(libraryId);
      expect(plans[0]!['role']).toBe(role);
      expect(plans[0]!['member_id']).toBe(`m_${role === 'participant' ? 'part' : role}`);
    }

    // 所有者走自己的个人同步库，不出现在共享副本列表。
    const ownerList = await harness.request().get('/api/sync/v1/shared/plans').set(auth(ownerDevice));
    expect(ownerList.status).toBe(200);
    expect(ownerList.body['plans']).toEqual([]);

    const outsiderList = await harness.request().get('/api/sync/v1/shared/plans').set(auth(outsiderDevice));
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body['plans']).toEqual([]);

    const outsiderSnapshot = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
      .set(auth(outsiderDevice));
    expect(outsiderSnapshot.status).toBe(403);
    expect(outsiderSnapshot.body['error']['details']['reason']).toBe('shared_plan_not_member');

    const outsiderOps = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/ops?since=0`)
      .set(auth(outsiderDevice));
    expect(outsiderOps.status).toBe(403);
  });

  it('快照只包含当前计划，操作日志按游标增量读取', async () => {
    const snapshotRes = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
      .set(auth(partDevice));
    expect(snapshotRes.status).toBe(200);
    expect(snapshotRes.body['plan_id']).toBe(planId);
    expect(snapshotRes.body['library_id']).toBe(libraryId);
    expect(snapshotRes.body['state_hash']).toBe(hashCanonicalValue(snapshotRes.body['snapshot']));
    expect(Object.keys(snapshotRes.body['snapshot']['plans'] as Record<string, unknown>)).toEqual([planId]);

    const first = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/ops?since=0&limit=2`)
      .set(auth(partDevice));
    expect(first.status).toBe(200);
    expect(first.body['ops']).toHaveLength(2);
    expect(first.body['has_more']).toBe(true);
    expect(first.body['next_cursor']).toBeGreaterThan(0);
    expect((first.body['ops'] as Array<Record<string, unknown>>).every((item) => item['plan_id'] === planId)).toBe(true);

    const second = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/ops?since=${String(first.body['next_cursor'])}&limit=500`)
      .set(auth(partDevice));
    expect(second.status).toBe(200);
    const secondOps = second.body['ops'] as Array<Record<string, unknown>>;
    expect(secondOps.length).toBeGreaterThan(0);
    expect(secondOps.every((item) => Number(item['library_seq']) > Number(first.body['next_cursor']))).toBe(true);

    const ahead = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/ops?since=${lastSeq + 1000}`)
      .set(auth(partDevice));
    expect(ahead.status).toBe(409);
    expect(ahead.body['error']['code']).toBe('CURSOR_AHEAD');

    const missingSince = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/ops`)
      .set(auth(partDevice));
    expect(missingSince.status).toBe(400);
  });

  it('写入按角色能力授权，参与者只能操作自己付款的账单', async () => {
    // 参与者没有行程写能力：plan.update 被永久拒绝。
    const deniedPlan = await push(partDevice, [pushOp(libraryId, 'm_part', [
      { register: planRegisterPath('notes'), value: '参与者越权修改' },
    ], 'test:part')]);
    const deniedResults = deniedPlan['results'] as Array<Record<string, unknown>>;
    expect(deniedResults[0]!['status']).toBe('rejected_permanent');
    expect(deniedResults[0]!['code']).toBe('FORBIDDEN');
    expect((deniedResults[0]!['details'] as Record<string, unknown>)['reason']).toBe('shared_sync_capability_denied');

    // 管理员有 itinerary:write：可修改计划资料。
    const adminPlan = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: planRegisterPath('notes'), value: '管理员补充说明' },
    ], 'test:admin')]);
    expect((adminPlan['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    // 共享同步写入成员寄存器受同一角色层级限制：admin 不能改同级 admin 或 owner，可改 participant。
    const denyPeerProfile = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: 'member/m_admin/profile', value: { displayName: '越权改名', seq: 1 } },
    ], 'test:member-peer')]);
    const denyPeerProfileResult = (denyPeerProfile['results'] as Array<Record<string, unknown>>)[0]!;
    expect(denyPeerProfileResult['status']).toBe('rejected_permanent');
    expect(denyPeerProfileResult['code']).toBe('FORBIDDEN');
    expect((denyPeerProfileResult['details'] as Record<string, unknown>)['reason']).toBe('role_not_higher');

    const denyPeerRole = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: 'member/m_admin/role', value: 'participant' },
    ], 'test:member-peer-role')]);
    const denyPeerRoleResult = (denyPeerRole['results'] as Array<Record<string, unknown>>)[0]!;
    expect(denyPeerRoleResult['status']).toBe('rejected_permanent');
    expect(denyPeerRoleResult['code']).toBe('FORBIDDEN');
    expect((denyPeerRoleResult['details'] as Record<string, unknown>)['reason']).toBe('role_not_higher');

    const denyOwnerMember = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: 'member/m_owner/profile', value: { displayName: '越权改拥有者', seq: 0 } },
    ], 'test:member-owner')]);
    const denyOwnerMemberResult = (denyOwnerMember['results'] as Array<Record<string, unknown>>)[0]!;
    expect(denyOwnerMemberResult['status']).toBe('rejected_permanent');
    expect(denyOwnerMemberResult['code']).toBe('FORBIDDEN');
    expect((denyOwnerMemberResult['details'] as Record<string, unknown>)['reason']).toBe('owner_member_immutable');

    const allowLowerMember = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: 'member/m_part/profile', value: { displayName: '参与者改名', seq: 2 } },
    ], 'test:member-lower')]);
    expect((allowLowerMember['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    // 所有者创建由自己付款的账单。
    const ownerExpense = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: 'expense/exp_owner_1/revision', value: expenseRevision('m_owner', 12_000, '所有者午餐') },
    ], 'test:owner')]);
    expect((ownerExpense['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    // 参与者不能更新所有者付款的账单。
    const deniedExpense = await push(partDevice, [pushOp(libraryId, 'm_part', [
      { register: 'expense/exp_owner_1/revision', value: expenseRevision('m_owner', 20_000, '越权修改') },
    ], 'test:part')]);
    const deniedExpenseResult = (deniedExpense['results'] as Array<Record<string, unknown>>)[0]!;
    expect(deniedExpenseResult['status']).toBe('rejected_permanent');
    expect(deniedExpenseResult['code']).toBe('FORBIDDEN');
    expect((deniedExpenseResult['details'] as Record<string, unknown>)['reason']).toBe('expense_not_own');

    // 参与者可以创建并更新自己付款的账单。
    const partCreate = await push(partDevice, [pushOp(libraryId, 'm_part', [
      { register: 'expense/exp_part_1/revision', value: expenseRevision('m_part', 8_000, '参与者早餐') },
    ], 'test:part')]);
    expect((partCreate['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    const partUpdate = await push(partDevice, [pushOp(libraryId, 'm_part', [
      { register: 'expense/exp_part_1/revision', value: expenseRevision('m_part', 9_000, '参与者早餐加量') },
    ], 'test:part')]);
    expect((partUpdate['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    // 管理员可以更新他人付款的账单；越权操作没有写入服务端状态。
    const adminUpdateExpense = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
      { register: 'expense/exp_owner_1/revision', value: expenseRevision('m_owner', 25_000, '管理员调整') },
    ], 'test:admin')]);
    expect((adminUpdateExpense['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    const snapshot = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/snapshot`)
      .set(auth(adminDevice));
    expect(snapshot.status).toBe(200);
    const planRegisters = snapshot.body['snapshot']['plans'][planId]['registers'] as Record<string, unknown>;
    expect(planRegisters['expense/exp_part_1/revision']).toBeTruthy();
    expect(planRegisters['expense/exp_owner_1/revision']).toBeTruthy();
    expect(planRegisters[planRegisterPath('notes')]).toBeTruthy();
    const memberEntries = (register: string): Array<{ value?: unknown }> =>
      (planRegisters[register] as Array<{ value?: unknown }>) ?? [];
    const adminProfileEntries = memberEntries('member/m_admin/profile');
    expect(adminProfileEntries.length).toBeGreaterThan(0);
    expect(
      adminProfileEntries.every(
        (entry) => (entry.value as { displayName?: string } | undefined)?.displayName === '共享管理员',
      ),
    ).toBe(true);
    const adminRoleEntries = memberEntries('member/m_admin/role');
    expect(adminRoleEntries.length).toBeGreaterThan(0);
    expect(adminRoleEntries.every((entry) => entry.value === 'admin')).toBe(true);
    const ownerProfileEntries = memberEntries('member/m_owner/profile');
    expect(ownerProfileEntries.length).toBeGreaterThan(0);
    expect(
      ownerProfileEntries.every(
        (entry) => (entry.value as { displayName?: string } | undefined)?.displayName === '共享所有者',
      ),
    ).toBe(true);
    expect(
      memberEntries('member/m_part/profile').some(
        (entry) => (entry.value as { displayName?: string } | undefined)?.displayName === '参与者改名',
      ),
    ).toBe(true);
  });

  it('共享附件按成员身份上传下载，并在附件写入后建立可读引用', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    const sha = createHash('sha256').update(bytes).digest('hex');

    const fakeBytes = Buffer.from('shared-not-a-png');
    const fakeSha = createHash('sha256').update(fakeBytes).digest('hex');
    const fakeUpload = await harness
      .request()
      .post(`/api/sync/v1/shared/plans/${planId}/blobs`)
      .set(auth(partDevice))
      .set('x-blob-sha256', fakeSha)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(fakeBytes);
    expect(fakeUpload.status).toBe(400);
    expect(fakeUpload.body['error']).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'mime_content_mismatch', mime_type: 'image/png' },
    });

    const outsiderUpload = await harness
      .request()
      .post(`/api/sync/v1/shared/plans/${planId}/blobs`)
      .set(auth(outsiderDevice))
      .set('x-blob-sha256', sha)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    expect(outsiderUpload.status).toBe(403);

    const upload = await harness
      .request()
      .post(`/api/sync/v1/shared/plans/${planId}/blobs`)
      .set(auth(partDevice))
      .set('x-blob-sha256', sha)
      .set('x-blob-mime', 'image/png')
      .set('Content-Type', 'application/octet-stream')
      .send(bytes);
    expect(upload.status).toBe(201);
    expect(upload.body['sha256']).toBe(sha);
    expect(upload.body['byte_size']).toBe(bytes.length);

    const beforeReference = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/blobs/${sha}`)
      .set(auth(partDevice));
    expect(beforeReference.status).toBe(404);

    const op = pushOp(libraryId, 'm_part', [
      {
        register: 'attachment/att_shared_1/meta',
        value: {
          fileName: 'receipt.png',
          mimeType: 'image/png',
          createdAt: nowIso(),
          byteSize: bytes.length,
          sha256: `sha256:${sha}`,
        },
      },
      {
        register: 'expense/exp_att_1/revision',
        value: expenseRevision('m_part', 1000, '带附件的早餐', ['att_shared_1']),
      },
    ], 'test:att');
    const pushed = await push(partDevice, [op]);
    expect((pushed['results'] as Array<Record<string, unknown>>)[0]!['status']).toBe('accepted');

    for (const device of [partDevice, adminDevice]) {
      const download = await harness
        .request()
        .get(`/api/sync/v1/shared/plans/${planId}/blobs/${sha}`)
        .set(auth(device));
      expect(download.status).toBe(200);
      expect(download.headers['content-type']).toContain('image/png');
      expect(Buffer.compare(download.body as Buffer, bytes)).toBe(0);
    }

    const ownerDownload = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/blobs/${sha}`)
      .set(auth(ownerDevice));
    expect(ownerDownload.status).toBe(403);

    const outsiderDownload = await harness
      .request()
      .get(`/api/sync/v1/shared/plans/${planId}/blobs/${sha}`)
      .set(auth(outsiderDevice));
    expect(outsiderDownload.status).toBe(403);
  });

  it('重复推送同一操作按幂等返回 duplicate，不重复增长序号', async () => {
    const op = pushOp(libraryId, 'm_admin', [
      { register: 'expense/exp_idem/revision', value: expenseRevision('m_admin', 3_300, '幂等测试') },
    ], 'test:idem');
    const first = await push(adminDevice, [op]);
    const firstResult = (first['results'] as Array<Record<string, unknown>>)[0]!;
    expect(firstResult['status']).toBe('accepted');
    const firstSeq = Number(firstResult['library_seq']);

    const second = await push(adminDevice, [op]);
    const secondResult = (second['results'] as Array<Record<string, unknown>>)[0]!;
    expect(secondResult['status']).toBe('duplicate');
    expect(Number(secondResult['library_seq'])).toBe(firstSeq);
    expect(Number(second['library_seq'])).toBe(Number(first['library_seq']));
  });

  it('已绑定计划的成员邀请、接受、角色变更与移除走命令层并写入操作日志与审计', async () => {
    const guest = await registerUser(harness, 'shared-guest@example.com', 'password-123', '受邀成员');
    const api = harness.request();

    const invite = await api
      .post(`/api/plans/${planId}/members/invitations`)
      .set(auth(owner.token))
      .send({ role: 'participant', max_uses: 1 });
    expect(invite.status).toBe(201);
    const inviteToken = String(invite.body['token']);

    const accept = await api
      .post(`/api/invitations/${inviteToken}/accept`)
      .set(auth(guest.token))
      .send({});
    expect(accept.status).toBe(200);
    const guestMemberId = String(accept.body['id']);
    expect(accept.body['role']).toBe('participant');

    // 再接受一次应被拒绝（已用尽/已是成员）
    const reused = await api.post(`/api/invitations/${inviteToken}/accept`).set(auth(guest.token)).send({});
    expect([409, 410]).toContain(reused.status);

    const acceptedLink = await harness.db.query<{ user_id: string }>(
      'SELECT user_id FROM plan_member_accounts WHERE plan_id = ? AND member_id = ?',
      [planId, guestMemberId],
    );
    expect(acceptedLink.rows[0]?.user_id).toBe(guest.userId);

    const guestDeviceRes = await api
      .post('/api/auth/device-credentials')
      .set(auth(guest.token))
      .send({ label: 'guest-device' });
    expect(guestDeviceRes.status).toBe(201);
    const guestDevice = String(guestDeviceRes.body['token']);
    const beforeRole = await api.get('/api/sync/v1/shared/plans').set(auth(guestDevice));
    expect(beforeRole.status).toBe(200);
    expect(
      (beforeRole.body['plans'] as Array<Record<string, unknown>>).some(
        (entry) => entry['plan_id'] === planId && entry['role'] === 'participant',
      ),
    ).toBe(true);

    const roleChange = await api
      .patch(`/api/plans/${planId}/members/${guestMemberId}`)
      .set(auth(owner.token))
      .send({ role: 'admin' });
    expect(roleChange.status).toBe(200);
    expect(roleChange.body['role']).toBe('admin');

    const afterRole = await api.get('/api/sync/v1/shared/plans').set(auth(guestDevice));
    expect(
      (afterRole.body['plans'] as Array<Record<string, unknown>>).some(
        (entry) => entry['plan_id'] === planId && entry['role'] === 'admin',
      ),
    ).toBe(true);

    // 两台设备并行写同一账单：受邀成员没有净额，仍须确认不完整结算下的移除。
    const register = 'expense/exp_member_removal_conflict/revision';
    for (const amount of [2000, 3000]) {
      const pushed = await push(adminDevice, [pushOp(libraryId, 'm_admin', [
        { register, value: expenseRevision('m_admin', amount, '移除时仍有账单冲突') },
      ], 'test:member-removal-conflict')]);
      expect((pushed['results'] as Array<Record<string, unknown>>)[0]?.['status']).toBe('accepted');
    }
    const blocked = await api.delete(`/api/plans/${planId}/members/${guestMemberId}`).set(auth(owner.token));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatchObject({
      code: 'MEMBER_UNSETTLED_BALANCE',
      details: { member_id: guestMemberId, balanced: true, complete: false, reason: 'settlement_incomplete' },
    });
    expect(blocked.body.error.details).not.toHaveProperty('net');

    const removed = await api
      .delete(`/api/plans/${planId}/members/${guestMemberId}?confirm=true`)
      .set(auth(owner.token));
    expect(removed.status).toBe(204);

    const afterRemove = await api.get('/api/sync/v1/shared/plans').set(auth(guestDevice));
    expect(afterRemove.status).toBe(200);
    expect(
      (afterRemove.body['plans'] as Array<Record<string, unknown>>).some((entry) => entry['plan_id'] === planId),
    ).toBe(false);
    const memberRow = await harness.db.query<{ status: string }>(
      'SELECT status FROM plan_members WHERE plan_id = ? AND member_id = ?',
      [planId, guestMemberId],
    );
    expect(memberRow.rows[0]?.status).toBe('left');

    const removalAudit = await harness.db.query<{ reason: string; before_snapshot: string; after_snapshot: string }>(
      "SELECT reason, before_snapshot, after_snapshot FROM audit_log WHERE action = 'plan.member.remove' AND target_id = ?",
      [guestMemberId],
    );
    expect(removalAudit.rows).toHaveLength(1);
    expect(removalAudit.rows[0]!.reason).toContain('已二次确认移除');
    expect(JSON.parse(removalAudit.rows[0]!.before_snapshot)).toMatchObject({
      settlement: { balanced: true, complete: false, reason: 'settlement_incomplete' },
    });
    expect(JSON.parse(removalAudit.rows[0]!.after_snapshot)).toMatchObject({
      status: 'left', untrusted_settlement_confirmed: true,
    });

    const ops = await harness.db.query<{ op_type: string; actor_member_id: string }>(
      "SELECT op_type, actor_member_id FROM sync_ops WHERE plan_id = ? AND op_type LIKE 'member.%' ORDER BY library_seq DESC",
      [planId],
    );
    expect(ops.rows.map((row) => row.op_type)).toEqual(['member.remove', 'member.update', 'member.accept']);
    expect(ops.rows[2]?.actor_member_id).toBe(guestMemberId);

    const audits = await harness.db.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE action LIKE 'plan.member.%' OR action = 'plan.command.apply'`,
    );
    const actions = new Set(audits.rows.map((row) => row.action));
    for (const action of [
      'plan.member.invite',
      'plan.member.accept',
      'plan.member.role_change',
      'plan.member.remove',
      'plan.command.apply',
    ]) {
      expect(actions.has(action)).toBe(true);
    }
  });

  it('已绑定计划的账单写路由被守卫拒绝，命令层账单写入生成操作，分享链接写路由放行', async () => {
    const api = harness.request();
    const expenseBody = {
      occurred_on: '2027-03-01',
      category: '餐饮',
      payment_method: '现金',
      payer_id: 'm_owner',
      amount: 1234,
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants: ['m_owner'],
    };
    for (const response of [
      await api.post(`/api/plans/${planId}/expenses`).set(auth(owner.token)).send(expenseBody),
      await api.patch(`/api/plans/${planId}/expenses/exp_missing`).set(auth(owner.token)).send({ amount: 2000 }),
      await api.delete(`/api/plans/${planId}/expenses/exp_missing`).set(auth(owner.token)),
      await api.post(`/api/plans/${planId}/expenses/exp_missing/restore`).set(auth(owner.token)),
    ]) {
      expect(response.status).toBe(403);
      expect(response.body['error']['code']).toBe('PLAN_BOUND_COMMAND_ONLY');
    }
    const beforeRead = await api.get(`/api/plans/${planId}/expenses`).set(auth(owner.token));
    expect(beforeRead.status).toBe(200);

    const baseline = await api
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set(auth(owner.token));
    expect(baseline.status).toBe(200);
    const revision = await api.get(`/api/plans/${planId}`).set(auth(owner.token));
    const created = await api
      .post(`/api/plans/${planId}/sync-commands`)
      .set(auth(owner.token))
      .send({
        command: 'expense.create',
        payload: expenseBody,
        base_revision_id: String(baseline.body['revision']),
        idempotency_key: 'shared-sync-expense-create',
      });
    expect(created.status).toBe(200);
    const expenseId = String(created.body['expense_id']);
    expect(expenseId.length).toBeGreaterThan(0);
    expect(revision.status).toBe(200);
    const ops = await harness.db.query<{ op_type: string }>(
      "SELECT op_type FROM sync_ops WHERE plan_id = ? AND op_type LIKE 'expense.%' ORDER BY library_seq ASC",
      [planId],
    );
    expect(ops.rows.map((row) => row.op_type)).toEqual(['expense.create']);
    const row = await harness.db.query<{ amount: number; deleted_at: string | null }>(
      'SELECT amount, deleted_at FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(row.rows[0]?.amount).toBe(1234);
    expect(row.rows[0]?.deleted_at).toBeNull();

    const share = await api
      .post(`/api/plans/${planId}/share-links`)
      .set(auth(owner.token))
      .send({});
    expect(share.status).toBe(201);
    expect(typeof share.body['token']).toBe('string');
    const revoked = await api
      .delete(`/api/plans/${planId}/share-links/${String(share.body['id'])}`)
      .set(auth(owner.token));
    expect(revoked.status).toBe(204);
    const links = await api.get(`/api/plans/${planId}/share-links`).set(auth(owner.token));
    expect(links.status).toBe(200);
  });

  it('实体数量上限按应用后投影判定，拒绝使成员数超限的操作', async () => {
    const stateRow = await harness.db.query<{ state_json: string }>(
      'SELECT state_json FROM sync_library_states WHERE library_id = ?',
      [libraryId],
    );
    const state = JSON.parse(String(stateRow.rows[0]?.state_json)) as MergeState;
    const activeCount = countProjectionEntities(projectPlan(state, planId)).members;
    const originalLimit = harness.config.syncMaxMembersPerPlan;
    harness.config.syncMaxMembersPerPlan = activeCount;
    try {
      const op = pushOp(libraryId, 'm_admin', [
        { register: 'member/m_limit_over/profile', value: { displayName: '超限成员', seq: 99 } },
        { register: 'member/m_limit_over/role', value: 'participant' },
        { register: 'member/m_limit_over/lifecycle', value: { status: 'active' } },
      ], 'test:limit');
      const result = await push(adminDevice, [op]);
      const first = (result['results'] as Array<Record<string, unknown>>)[0]!;
      expect(first['status']).toBe('rejected_retryable');
      expect(first['code']).toBe('SYNC_QUOTA_EXCEEDED');
      const members = await harness.db.query<{ member_id: string }>(
        'SELECT member_id FROM plan_members WHERE plan_id = ? AND member_id = ?',
        [planId, 'm_limit_over'],
      );
      expect(members.rows).toHaveLength(0);
    } finally {
      harness.config.syncMaxMembersPerPlan = originalLimit;
    }
  });
});

describe('共享计划快照作用域裁剪', () => {
  it('只下发目标计划的因果历史与 Lamport 上界，不泄漏其他计划元数据', async () => {
    const harness = await createHarness();
    try {
      const owner = await registerUser(harness, 'scope-owner@example.com', 'password-123', '作用域所有者');
      const participant = await registerUser(harness, 'scope-part@example.com', 'password-123', '作用域成员');
      const planA = (await createPlan(harness, owner.token, '裁剪计划A')).planId;
      const planB = (await createPlan(harness, owner.token, '裁剪计划B')).planId;
      const registersFor = (title: string, memberId: string): Record<string, unknown> => ({
        [planRegisterPath('title')]: title,
        [planRegisterPath('origin')]: '昆明',
        [planRegisterPath('destinations')]: ['大理'],
        [planRegisterPath('dates')]: { from: null, to: null },
        [planRegisterPath('travelers')]: 2,
        [planRegisterPath('budget')]: { minYuan: null, maxYuan: null },
        [planRegisterPath('preferences')]: {},
        [planRegisterPath('accommodationStandard')]: null,
        [planRegisterPath('memberRoles')]: [],
        [planRegisterPath('notes')]: null,
        [planRegisterPath('lifecycle')]: { deleted: false, deletedAt: null },
        [planRegisterPath('activeVersionId')]: null,
        'member/m_owner/profile': { displayName: '作用域所有者', seq: 0 },
        'member/m_owner/role': 'owner',
        'member/m_owner/lifecycle': { status: 'active' },
        [`member/${memberId}/profile`]: { displayName: '作用域成员', seq: 1 },
        [`member/${memberId}/role`]: 'participant',
        [`member/${memberId}/lifecycle`]: { status: 'active' },
      });
      const registersA = registersFor('裁剪计划A', 'm_part');
      const registersB = registersFor('裁剪计划B', 'm_other');
      const seedA = await seedSharedPlan(harness, owner.userId, planA, registersA);
      const seedB = await seedSharedPlan(harness, owner.userId, planB, registersB);
      expect(seedB.libraryId).toBe(seedA.libraryId);

      const now = nowIso();
      await harness.db.exec(
        `INSERT OR IGNORE INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
         VALUES (?, 'm_owner', 'owner', '作用域所有者', NULL, ?, 0, 'active'),
                (?, 'm_part', 'participant', '作用域成员', NULL, ?, 1, 'active')`,
        [planA, now, planA, now],
      );
      await harness.db.exec(
        `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
         VALUES (?, 'm_owner', ?, 'none', NULL),
                (?, 'm_part', ?, 'none', NULL)
         ON CONFLICT(plan_id, member_id) DO UPDATE SET user_id = excluded.user_id`,
        [planA, owner.userId, planA, participant.userId],
      );
      const deviceRes = await harness
        .request()
        .post('/api/auth/device-credentials')
        .set(auth(participant.token))
        .send({ label: 'scope-participant-device' });
      expect(deviceRes.status).toBe(201);
      const deviceToken = String(deviceRes.body['token']);

      const snapshotRes = await harness
        .request()
        .get(`/api/sync/v1/shared/plans/${planA}/snapshot`)
        .set(auth(deviceToken));
      expect(snapshotRes.status).toBe(200);
      const snapshot = snapshotRes.body['snapshot'] as Record<string, unknown>;
      const snapshotState = snapshot as unknown as MergeState & {
        scopePlanId?: string;
        planHistory?: unknown;
      };
      expect(snapshotState.scopePlanId).toBe(planA);
      expect(snapshotState.planHistory).toBeUndefined();
      expect(Object.keys(snapshotState.plans)).toEqual([planA]);
      expect(snapshotState.purgedPlanIds).toEqual([]);
      expect(snapshotState.knowledge.frontier).toEqual({
        [`seed:${planA}`]: Object.keys(registersA).length,
      });
      expect(snapshotState.knowledge.sparse).toEqual([]);
      expect(snapshotState.maxLamport).toBe(Object.keys(registersA).length);
      const stateRow = await harness.db.query<{ state_json: string }>(
        'SELECT state_json FROM sync_library_states WHERE library_id = ?',
        [seedA.libraryId],
      );
      const fullState = JSON.parse(String(stateRow.rows[0]?.state_json)) as MergeState;
      expect(fullState.maxLamport).toBeGreaterThan(snapshotState.maxLamport);
      expect(fullState.maxLamport).toBe(Object.keys(registersA).length + Object.keys(registersB).length);
      expect(snapshotRes.body['state_hash']).toBe(hashCanonicalValue(snapshot));
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain(planB);
      expect(serialized).not.toContain(`seed:${planB}`);
    } finally {
      await harness.cleanup();
    }
  });
});
