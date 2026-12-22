/**
 * 同步协议 v1：协议协商、绑定会话、逐操作推送、keyset 拉取、快照与冲突解决。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import supertest from 'supertest';

import {
  applyOp,
  authorOp,
  authorResolution,
  createMergeState,
  listConflicts,
  planRegisterPath,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '@tripatlas/sync';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function buildLocalRegisters(ownerMemberId: string, title: string): Record<string, unknown> {
  return {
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
    [`member/${ownerMemberId}/profile`]: { displayName: '同步测试用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

interface PulledOp {
  library_seq: number;
  plan_id: string;
  op: SyncOp;
}

describe('同步协议 v1 API', () => {
  let harness: Harness;
  let owner: { token: string; userId: string };
  let planId: string;
  let ownerMemberId: string;
  let deviceToken: string;
  let credentialId: string;
  let libraryId: string;
  let bindingSessionId: string;
  let previewToken: string;
  let previewHash: string;
  let baselineOps: number;
  let baselineSeq: number;

  const api = () => harness.request();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function pullAll(since = 0): Promise<{ ops: PulledOp[]; librarySeq: number; epoch: number }> {
    const ops: PulledOp[] = [];
    let cursor = since;
    let librarySeq = 0;
    let epoch = 0;
    for (let guard = 0; guard < 50; guard += 1) {
      const page = await api().get(`/api/sync/v1/pull?since=${cursor}&limit=50`).set(auth(deviceToken));
      expect(page.status).toBe(200);
      librarySeq = Number(page.body['library_seq']);
      epoch = Number(page.body['epoch']);
      for (const item of page.body['ops'] as PulledOp[]) ops.push(item);
      cursor = Number(page.body['next_cursor']);
      if (!page.body['has_more']) break;
    }
    return { ops, librarySeq, epoch };
  }

  async function rebuildState(ops: PulledOp[]): Promise<MergeState> {
    const state = createMergeState({
      libraryId,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    });
    for (const item of ops) {
      const result = applyOp(state, item.op);
      expect(result.status).toBe('applied');
    }
    return state;
  }

  beforeAll(async () => {
    harness = await createHarness();
    owner = await registerUser(harness, 'sync-api@example.com', 'password-123', '同步用户');
    const plan = await createPlan(harness, owner.token, '旧在线标题');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;

    const cred = await api()
      .post('/api/auth/device-credentials')
      .set(auth(owner.token))
      .send({ label: '同步测试设备' });
    expect(cred.status).toBe(201);
    deviceToken = String(cred.body['token']);
    credentialId = String(cred.body['credential']['id']);

    const begin = await api()
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: 'manifest-v1' });
    expect(begin.status).toBe(201);
    libraryId = String(begin.body['library_id']);
    bindingSessionId = String(begin.body['binding_session_id']);
    previewToken = String(begin.body['preview_token']);
    expect(begin.body['epoch']).toBe(1);
    expect(begin.body['library_seq']).toBe(0);
    expect(begin.body['merge_rules_version']).toBe(SYNC_MERGE_RULES_VERSION);

    const preview = await api()
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: 'manifest-v1',
        local_plans: { [planId]: buildLocalRegisters(ownerMemberId, '客户端标题') },
      });
    expect(preview.status).toBe(200);
    previewHash = String(preview.body['preview_hash']);
    baselineOps = Number(preview.body['baseline_ops_count']);
    expect(baselineOps).toBeGreaterThan(0);
    expect(preview.body['stats']['localPlans']).toBe(1);

    const confirm = await api()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: 'manifest-v1',
        preview_hash: previewHash,
      });
    expect(confirm.status).toBe(200);
    expect(confirm.body['bound_plan_ids']).toEqual([planId]);
    expect(Number(confirm.body['baseline_ops'])).toBe(baselineOps);
    expect(confirm.body['idempotent']).toBe(false);
    baselineSeq = Number(confirm.body['library_seq']);
    expect(baselineSeq).toBe(baselineOps);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('协议协商、设备凭证鉴权与快照包装层', async () => {
    const protocol = await api().get('/api/sync/v1/protocol');
    expect(protocol.status).toBe(200);
    expect(protocol.body['protocolVersion']).toBe(SYNC_PROTOCOL_VERSION);
    expect(protocol.body['mergeRulesVersion']).toBe(SYNC_MERGE_RULES_VERSION);
    expect(protocol.body['minClientVersion']).toBe('0.1.0');
    expect(typeof protocol.body['serverVersion']).toBe('string');
    expect(protocol.body['serverVersion']).not.toBe('0.3.1');
    expect(protocol.body['quota']['max_ops']).toBeGreaterThan(0);

    const compatible = await api().get('/api/sync/v1/protocol?protocol_version=1&merge_rules_version=1&client_version=0.1.0');
    expect(compatible.status).toBe(200);

    const incompatible = await api().get('/api/sync/v1/protocol?protocol_version=99&client_version=0.3.0');
    expect(incompatible.status).toBe(400);
    expect(incompatible.body['error']['code']).toBe('UNSUPPORTED_PROTOCOL_VERSION');
    expect(incompatible.body['error']['details']['server']['serverVersion']).toBe(protocol.body['serverVersion']);

    const tooOld = await api().get('/api/sync/v1/protocol?client_version=0.0.9');
    expect(tooOld.status).toBe(400);
    expect(tooOld.body['error']['code']).toBe('CLIENT_VERSION_TOO_OLD');
    expect(tooOld.body['error']['details']['server']['minClientVersion']).toBe('0.1.0');
    expect(tooOld.body['error']['details']['server']['serverVersion']).toBe(protocol.body['serverVersion']);

    const headerTooOld = await api()
      .get('/api/sync/v1/snapshot')
      .set(auth(deviceToken))
      .set('x-tripatlas-client-version', '0.0.9');
    expect(headerTooOld.status).toBe(400);
    expect(headerTooOld.body['error']['code']).toBe('CLIENT_VERSION_TOO_OLD');

    const missingHeader = await supertest(harness.app)
      .get('/api/sync/v1/snapshot')
      .set(auth(deviceToken));
    expect(missingHeader.status).toBe(400);
    expect(missingHeader.body['error']['code']).toBe('CLIENT_VERSION_TOO_OLD');

    const noAuth = await api().get('/api/sync/v1/snapshot');
    expect(noAuth.status).toBe(401);
    const sessionAuth = await api().get('/api/sync/v1/snapshot').set(auth(owner.token));
    expect(sessionAuth.status).toBe(401);

    const snapshot = await api().get('/api/sync/v1/snapshot').set(auth(deviceToken));
    expect(snapshot.status).toBe(200);
    expect(snapshot.body['library_id']).toBe(libraryId);
    expect(Number(snapshot.body['epoch'])).toBe(1);
    expect(Number(snapshot.body['library_seq'])).toBe(baselineSeq);
    expect(snapshot.body['protocol_version']).toBe(SYNC_PROTOCOL_VERSION);
    expect(snapshot.body['snapshot']['libraryId']).toBe(libraryId);
    expect(snapshot.body['snapshot']['plans'][planId]['registers']).toBeTruthy();
    expect(snapshot.body['snapshot']['knowledge']['frontier']).toBeTruthy();

    const plan = await api().get(`/api/plans/${planId}`).set(auth(owner.token));
    expect(plan.status).toBe(200);
    expect(plan.body['name']).toBe('客户端标题');
    expect(plan.body['origin']).toBe('昆明');
  });

  it('确认幂等、预览期间库变化返回 PREVIEW_STALE、缺少本地 owner 与取消会话', async () => {
    // 已确认会话重试：返回同一结果。
    const replay = await api()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: 'manifest-v1',
        preview_hash: previewHash,
      });
    expect(replay.status).toBe(200);
    expect(replay.body['idempotent']).toBe(true);
    expect(replay.body['bound_plan_ids']).toEqual([planId]);
    expect(Number(replay.body['library_seq'])).toBe(baselineSeq);

    // 本地 owner 缺失：预览在预览阶段被拒绝。
    const badBegin = await api()
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: 'manifest-bad' });
    expect(badBegin.status).toBe(201);
    const badSession = String(badBegin.body['binding_session_id']);
    const badToken = String(badBegin.body['preview_token']);
    const registers = buildLocalRegisters(ownerMemberId, '缺 owner 计划');
    delete registers[`member/${ownerMemberId}/role`];
    const badPreview = await api()
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: badSession,
        preview_token: badToken,
        manifest_hash: 'manifest-bad',
        local_plans: { [planId]: registers },
      });
    expect(badPreview.status).toBe(409);
    expect(badPreview.body['error']['code']).toBe('MISSING_LOCAL_OWNER');

    const cancel = await api()
      .post('/api/sync/v1/bind/cancel')
      .set(auth(deviceToken))
      .send({ binding_session_id: badSession, preview_token: badToken });
    expect(cancel.status).toBe(200);
    expect(cancel.body['cancelled']).toBe(true);
    const confirmCancelled = await api()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({ binding_session_id: badSession, preview_token: badToken, manifest_hash: 'manifest-bad', preview_hash: 'sha256:any' });
    expect(confirmCancelled.status).toBe(409);
    expect(confirmCancelled.body['error']['code']).toBe('PREVIEW_STALE');

    // 预览后库发生变化：确认被拒绝且不发布基线操作。
    const staleBegin = await api()
      .post('/api/sync/v1/bind/begin')
      .set(auth(deviceToken))
      .send({ manifest_hash: 'manifest-stale' });
    const staleSession = String(staleBegin.body['binding_session_id']);
    const staleToken = String(staleBegin.body['preview_token']);
    expect(staleSession).not.toBe(bindingSessionId);
    const stalePreview = await api()
      .post('/api/sync/v1/bind/preview')
      .set(auth(deviceToken))
      .send({
        binding_session_id: staleSession,
        preview_token: staleToken,
        manifest_hash: 'manifest-stale',
        local_plans: { [planId]: buildLocalRegisters(ownerMemberId, '陈旧预览标题') },
      });
    expect(stalePreview.status).toBe(200);
    const stalePreviewHash = String(stalePreview.body['preview_hash']);

    const current = await api().get(`/api/plans/${planId}`).set(auth(owner.token));
    const update = await api()
      .post(`/api/plans/${planId}/sync-commands`)
      .set(auth(owner.token))
      .send({
        command: 'plan.update',
        base_revision_id: String(current.body['revision']),
        payload: { title: '命令层标题' },
      });
    expect(update.status).toBe(200);
    const seqAfterCommand = Number(update.body['library_seq']);
    expect(seqAfterCommand).toBeGreaterThan(baselineSeq);

    const staleConfirm = await api()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(deviceToken))
      .send({
        binding_session_id: staleSession,
        preview_token: staleToken,
        manifest_hash: 'manifest-stale',
        preview_hash: stalePreviewHash,
      });
    expect(staleConfirm.status).toBe(409);
    expect(staleConfirm.body['error']['code']).toBe('PREVIEW_STALE');
    expect(staleConfirm.body['error']['details']['reason']).toBe('library_changed');

    const { ops, librarySeq } = await pullAll();
    expect(librarySeq).toBe(seqAfterCommand);
    expect(ops.every((item) => item.op.planId !== planId || item.op.replicaId !== `bind:${staleSession}`)).toBe(true);
  });

  it('逐操作推送：accepted / duplicate / rejected_permanent / blocked / rejected_retryable 与伪造 actor', async () => {
    // 1) accepted：客户端新增匿名成员（寄存器此前不存在）。
    const addMember = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:device-1',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [
        { register: 'member/mem_client_1/profile', value: { displayName: '客户端成员', seq: 7 } },
        { register: 'member/mem_client_1/role', value: 'participant' },
        { register: 'member/mem_client_1/lifecycle', value: { status: 'active' } },
      ],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const push1 = await api().post('/api/sync/v1/push').set(auth(deviceToken)).send({ ops: [addMember] });
    expect(push1.status).toBe(200);
    expect(push1.body['results'][0]['status']).toBe('accepted');
    const acceptedSeq = Number(push1.body['results'][0]['library_seq']);
    expect(push1.body['results'][0]['op_id']).toBe(addMember.opId);
    expect(acceptedSeq).toBeGreaterThan(0);

    // 2) duplicate：完全重放。
    const replay = await api().post('/api/sync/v1/push').set(auth(deviceToken)).send({ ops: [addMember] });
    expect(replay.status).toBe(200);
    expect(replay.body['results'][0]['status']).toBe('duplicate');
    expect(Number(replay.body['results'][0]['library_seq'])).toBe(acceptedSeq);
    expect(Number(replay.body['library_seq'])).toBe(acceptedSeq);

    // 3) ORIGIN_EQUIVOCATION：同来源点不同操作。
    const equivocation = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:device-1',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'member/mem_client_1/profile', value: { displayName: '冲突副本', seq: 8 } }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const push2 = await api().post('/api/sync/v1/push').set(auth(deviceToken)).send({ ops: [equivocation] });
    expect(push2.status).toBe(200);
    expect(push2.body['results'][0]['status']).toBe('rejected_permanent');
    expect(push2.body['results'][0]['code']).toBe('ORIGIN_EQUIVOCATION');
    expect(Number(push2.body['library_seq'])).toBe(acceptedSeq);

    // 4) 伪造 actor：即使状态引擎可应用也必须被服务端权限拒绝。
    const forged = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:forged',
      replicaSeq: 1,
      actorMemberId: 'mem_forged_actor',
      writes: [
        { register: 'member/mem_forged_actor/profile', value: { displayName: '伪造者', seq: 9 } },
        { register: 'member/mem_forged_actor/role', value: 'admin' },
        { register: 'member/mem_forged_actor/lifecycle', value: { status: 'active' } },
      ],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const pushForged = await api().post('/api/sync/v1/push').set(auth(deviceToken)).send({ ops: [forged] });
    expect(pushForged.status).toBe(200);
    expect(pushForged.body['results'][0]['status']).toBe('rejected_permanent');
    expect(pushForged.body['results'][0]['code']).toBe('FORBIDDEN');
    expect(Number(pushForged.body['library_seq'])).toBe(acceptedSeq);
    const membersAfter = await api().get(`/api/plans/${planId}/members`).set(auth(owner.token));
    expect(JSON.stringify(membersAfter.body)).not.toContain('mem_forged_actor');
    expect(JSON.stringify(membersAfter.body)).toContain('mem_client_1');

    // 5) 永久拒绝 + 依赖操作 blocked（同一批次内）；以及 deferred（缺失依赖）。
    const tampered = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:bad',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'member/mem_bad/profile', value: { displayName: '坏操作', seq: 10 } }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const tamperedBadHash: SyncOp = { ...tampered, payloadHash: `sha256:${'0'.repeat(64)}` };
    const dependent = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:dep',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'member/mem_dep/profile', value: { displayName: '依赖坏操作', seq: 11 } }],
      knowledge: { frontier: { 'client:bad': 1 }, sparse: [] },
      maxLamport: 1,
    });
    const deferred = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:deferred',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'member/mem_deferred/profile', value: { displayName: '稍后重试', seq: 12 } }],
      knowledge: { frontier: {}, sparse: [{ replicaId: 'ghost:device', replicaSeq: 1 }] },
      maxLamport: 1,
    });
    const mixed = await api()
      .post('/api/sync/v1/push')
      .set(auth(deviceToken))
      .send({ ops: [tamperedBadHash, dependent, deferred] });
    expect(mixed.status).toBe(200);
    expect(mixed.body['results'][0]['status']).toBe('rejected_permanent');
    expect(mixed.body['results'][0]['code']).toBe('PAYLOAD_HASH_MISMATCH');
    expect(mixed.body['results'][1]['status']).toBe('blocked');
    expect(mixed.body['results'][1]['code']).toBe('DEPENDENCY_REJECTED');
    expect(mixed.body['results'][2]['status']).toBe('rejected_retryable');
    expect(mixed.body['results'][2]['code']).toBe('DEPENDENCY_DEFERRED');
    expect(Number(mixed.body['library_seq'])).toBe(acceptedSeq);
  });

  it('拉取分页、游标超前、冲突列表与推送解决操作', async () => {
    // 制造并发冲突：写入 plan/notes，与基线操作并发。
    const notesConflict = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId,
      replicaId: 'client:notes',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: [{ register: 'plan/notes', value: '客户端备注' }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const pushNotes = await api().post('/api/sync/v1/push').set(auth(deviceToken)).send({ ops: [notesConflict] });
    expect(pushNotes.status).toBe(200);
    expect(pushNotes.body['results'][0]['status']).toBe('accepted');
    const seqAfterNotes = Number(pushNotes.body['results'][0]['library_seq']);

    const conflicts = await api().get(`/api/sync/v1/conflicts?plan_id=${planId}`).set(auth(deviceToken));
    expect(conflicts.status).toBe(200);
    const conflict = (conflicts.body['conflicts'] as Array<Record<string, unknown>>).find(
      (item) => item['register'] === 'plan/notes',
    );
    expect(conflict).toBeTruthy();
    const candidates = conflict!['candidates'] as Array<{ opId: string; value: unknown }>;
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    expect(candidates.some((candidate) => candidate.value === '客户端备注')).toBe(true);

    // 用完整拉取重建状态并起草解决操作。
    const pulled = await pullAll(0);
    expect(pulled.librarySeq).toBe(seqAfterNotes);
    const state = await rebuildState(pulled.ops);
    const stateConflict = listConflicts(state).find((item) => item.planId === planId && item.register === 'plan/notes');
    expect(stateConflict).toBeTruthy();
    expect(stateConflict!.conflictId).toBe(String(conflict!['conflict_id']));
    const chosen = stateConflict!.candidates.find((candidate) => candidate.value === '客户端备注');
    expect(chosen).toBeTruthy();
    const resolutionOp = authorResolution(state, {
      planId,
      replicaId: 'client:resolve',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      register: 'plan/notes',
      resolvedCandidateIds: stateConflict!.candidates.map((candidate) => candidate.opId),
      chosenCandidateId: chosen!.opId,
    });
    const resolvePush = await api().post('/api/sync/v1/push').set(auth(deviceToken)).send({ ops: [resolutionOp] });
    expect(resolvePush.status).toBe(200);
    expect(resolvePush.body['results'][0]['status']).toBe('accepted');

    const afterResolve = await api().get(`/api/sync/v1/conflicts?plan_id=${planId}`).set(auth(deviceToken));
    expect(afterResolve.status).toBe(200);
    expect((afterResolve.body['conflicts'] as unknown[]).filter((item) => (item as { register?: string }).register === 'plan/notes')).toEqual([]);
    const plan = await api().get(`/api/plans/${planId}`).set(auth(owner.token));
    expect(plan.body['notes']).toBe('客户端备注');

    // 分页 keyset：limit=2 逐页推进，序号严格递增且最终到达当前 library_seq。
    const sequences: number[] = [];
    let cursor = 0;
    let finalSeq = 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const page = await api().get(`/api/sync/v1/pull?since=${cursor}&limit=2`).set(auth(deviceToken));
      expect(page.status).toBe(200);
      finalSeq = Number(page.body['library_seq']);
      for (const item of page.body['ops'] as PulledOp[]) {
        sequences.push(item.library_seq);
      }
      cursor = Number(page.body['next_cursor']);
      if (!page.body['has_more']) break;
    }
    expect(sequences.length).toBeGreaterThan(2);
    for (let i = 1; i < sequences.length; i += 1) {
      expect(sequences[i]!).toBeGreaterThan(sequences[i - 1]!);
    }
    expect(cursor).toBe(finalSeq);
    expect(sequences[sequences.length - 1]).toBe(finalSeq);

    const ahead = await api().get(`/api/sync/v1/pull?since=${finalSeq + 500}`).set(auth(deviceToken));
    expect(ahead.status).toBe(409);
    expect(ahead.body['error']['code']).toBe('CURSOR_AHEAD');
    expect(ahead.body['error']['details']['library_seq']).toBe(finalSeq);

    const snapshot = await api().get('/api/sync/v1/snapshot').set(auth(deviceToken));
    expect(snapshot.status).toBe(200);
    expect(Number(snapshot.body['library_seq'])).toBe(finalSeq);
    expect(snapshot.body['snapshot']['plans'][planId]['registers']['member/mem_client_1/profile']).toBeTruthy();
    expect(snapshot.body['snapshot']['plans'][planId]['registers']['plan/notes'].length).toBe(1);
  });

  it('撤销设备凭证后同步端点返回 DEVICE_REVOKED', async () => {
    const list = await api().get('/api/me/device-credentials').set(auth(owner.token));
    expect(list.status).toBe(200);
    const items = list.body['items'] as Array<{ id: string }>;
    expect(items.some((item) => item.id === credentialId)).toBe(true);

    const revoke = await api().delete(`/api/me/device-credentials/${credentialId}`).set(auth(owner.token));
    expect(revoke.status).toBe(204);

    const snapshot = await api().get('/api/sync/v1/snapshot').set(auth(deviceToken));
    expect(snapshot.status).toBe(403);
    expect(snapshot.body['error']['code']).toBe('DEVICE_REVOKED');
  });
});
