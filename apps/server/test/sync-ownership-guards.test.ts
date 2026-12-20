/**
 * 同步计划归属与绑定防护回归：推送、绑定预览/确认与物化写入不得覆盖其他账号计划。
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  applyOp,
  authorOp,
  createMergeState,
  planRegisterPath,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type SyncOp,
} from '@tripatlas/sync';

import { AppError } from '../src/lib/errors.js';
import { nowIso } from '../src/lib/ids.js';
import { materializeServerPlanProjection } from '../src/modules/syncLibrary/projectionMaterializer.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

async function setup(): Promise<Harness> {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

function localRegisters(ownerMemberId: string, title: string): Record<string, unknown> {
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
    [`member/${ownerMemberId}/profile`]: { displayName: '测试用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

async function issueDevice(harness: Harness, token: string, label: string): Promise<string> {
  const res = await harness.request().post('/api/auth/device-credentials').set(auth(token)).send({ label });
  expect(res.status).toBe(201);
  return String(res.body['token']);
}

async function beginBind(harness: Harness, deviceToken: string, manifestHash: string) {
  const res = await harness
    .request()
    .post('/api/sync/v1/bind/begin')
    .set(auth(deviceToken))
    .send({ manifest_hash: manifestHash });
  expect(res.status).toBe(201);
  return {
    sessionId: String(res.body['binding_session_id']),
    previewToken: String(res.body['preview_token']),
  };
}

async function bindPlan(
  harness: Harness,
  input: { token: string; planId: string; ownerMemberId: string; manifest: string },
): Promise<{ deviceToken: string; libraryId: string }> {
  const deviceToken = await issueDevice(harness, input.token, input.manifest);
  const begin = await beginBind(harness, deviceToken, input.manifest);
  const preview = await harness
    .request()
    .post('/api/sync/v1/bind/preview')
    .set(auth(deviceToken))
    .send({
      binding_session_id: begin.sessionId,
      preview_token: begin.previewToken,
      manifest_hash: input.manifest,
      local_plans: { [input.planId]: localRegisters(input.ownerMemberId, `计划-${input.manifest}`) },
    });
  expect(preview.status).toBe(200);
  const confirm = await harness
    .request()
    .post('/api/sync/v1/bind/confirm')
    .set(auth(deviceToken))
    .send({
      binding_session_id: begin.sessionId,
      preview_token: begin.previewToken,
      manifest_hash: input.manifest,
      preview_hash: preview.body['preview_hash'],
    });
  expect(confirm.status).toBe(200);
  return { deviceToken, libraryId: String(confirm.body['library_id']) };
}

describe('同步计划归属与绑定防护', () => {
  it('推送拒绝其他账号或已绑定其他库的计划，同时保留新计划首次推送与成员移除自身', async () => {
    const harness = await setup();
    const victim = await registerUser(harness, 'guard-victim@example.com');
    const attacker = await registerUser(harness, 'guard-attacker@example.com');

    const victimBound = await createPlan(harness, victim.token, '已绑定受害计划');
    const victimUnbound = await createPlan(harness, victim.token, '未绑定受害计划');
    const victimBinding = await bindPlan(harness, {
      token: victim.token,
      planId: victimBound.planId,
      ownerMemberId: victimBound.ownerMemberId,
      manifest: 'victim-bound',
    });

    const attackerPlan = await createPlan(harness, attacker.token, '攻击者自有计划');
    const attackerBinding = await bindPlan(harness, {
      token: attacker.token,
      planId: attackerPlan.planId,
      ownerMemberId: attackerPlan.ownerMemberId,
      manifest: 'attacker-own',
    });

    const makeOp = (planId: string, value: string, replica: string): SyncOp =>
      authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: attackerBinding.libraryId,
        planId,
        replicaId: replica,
        replicaSeq: 1,
        actorMemberId: attackerPlan.ownerMemberId,
        writes: [{ register: planRegisterPath('title'), value }],
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: 0,
      });

    const push = await harness
      .request()
      .post('/api/sync/v1/push')
      .set(auth(attackerBinding.deviceToken))
      .send({
        ops: [
          makeOp(victimBound.planId, '篡改已绑定计划', 'attack-bound'),
          makeOp(victimUnbound.planId, '篡改未绑定计划', 'attack-unbound'),
        ],
      });
    expect(push.status).toBe(200);
    const results = push.body['results'] as Array<Record<string, unknown>>;
    expect(results.map((item) => item['status'])).toEqual(['rejected_permanent', 'rejected_permanent']);
    expect(results.map((item) => item['code'])).toEqual(['FORBIDDEN', 'FORBIDDEN']);
    expect((results[0]?.['details'] as Record<string, unknown>)['reason']).toBe('plan_bound_to_other_library');
    expect((results[1]?.['details'] as Record<string, unknown>)['reason']).toBe('plan_owned_by_other_account');

    const victimAfter = await harness.request().get(`/api/plans/${victimUnbound.planId}`).set(auth(victim.token));
    expect(victimAfter.body['name']).toBe('未绑定受害计划');
    const victimBoundRow = await harness.db.query<{ name: string }>('SELECT name FROM plans WHERE id = ?', [
      victimBound.planId,
    ]);
    expect(victimBoundRow.rows[0]?.name).toBe('计划-victim-bound');
    expect(victimBinding.libraryId).not.toBe(attackerBinding.libraryId);

    // 成员移除自身：权限须基于应用前投影（应用后成员已 left）。
    const selfLeave = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: attackerBinding.libraryId,
      planId: attackerPlan.planId,
      replicaId: 'self-leave',
      replicaSeq: 1,
      actorMemberId: attackerPlan.ownerMemberId,
      writes: [{ register: `member/${attackerPlan.ownerMemberId}/lifecycle`, value: { status: 'left' } }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const leavePush = await harness
      .request()
      .post('/api/sync/v1/push')
      .set(auth(attackerBinding.deviceToken))
      .send({ ops: [selfLeave] });
    expect(leavePush.body['results'][0]['status']).toBe('accepted');

    // 新计划首次推送：不存在的计划 ID 可由当前库账号初始化并继续写入。
    const newPlanId = 'plan_client_new_1';
    const ownerMemberId = 'mem_client_new_1';
    const registers = localRegisters(ownerMemberId, '客户端新计划');
    const newPlanCreate = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: attackerBinding.libraryId,
      planId: newPlanId,
      replicaId: 'new-plan',
      replicaSeq: 1,
      actorMemberId: ownerMemberId,
      writes: Object.entries(registers).map(([register, value]) => ({ register, value })),
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    const created = await harness
      .request()
      .post('/api/sync/v1/push')
      .set(auth(attackerBinding.deviceToken))
      .send({ ops: [newPlanCreate] });
    expect(created.body['results'][0]['status']).toBe('accepted');
    const newPlanRow = await harness.db.query<{ owner_user_id: string; name: string }>(
      'SELECT owner_user_id, name FROM plans WHERE id = ?',
      [newPlanId],
    );
    expect(newPlanRow.rows[0]).toMatchObject({ owner_user_id: attacker.userId, name: '客户端新计划' });
  });

  it('绑定预览与确认拒绝其他账号计划、其他库已绑定计划以及确认前归属变化', async () => {
    const harness = await setup();
    const victim = await registerUser(harness, 'bind-victim@example.com');
    const attacker = await registerUser(harness, 'bind-attacker@example.com');
    const victimPlan = await createPlan(harness, victim.token, '受害已绑定计划');
    const victimUnboundPlan = await createPlan(harness, victim.token, '受害未绑定计划');
    const victimBinding = await bindPlan(harness, {
      token: victim.token,
      planId: victimPlan.planId,
      ownerMemberId: victimPlan.ownerMemberId,
      manifest: 'bind-victim',
    });

    const attackerPlan = await createPlan(harness, attacker.token, '攻击者计划');
    const attackerDevice = await issueDevice(harness, attacker.token, 'attacker-device');
    const sessionA = await beginBind(harness, attackerDevice, 'attacker-preview');

    const previewOwned = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set(auth(attackerDevice))
      .send({
        binding_session_id: sessionA.sessionId,
        preview_token: sessionA.previewToken,
        manifest_hash: 'attacker-preview',
        local_plans: { [victimUnboundPlan.planId]: localRegisters('mem_attacker_owner', '攻击标题') },
      });
    expect(previewOwned.status).toBe(403);
    expect(previewOwned.body['error']['code']).toBe('FORBIDDEN');
    expect(previewOwned.body['error']['details']['reason']).toBe('plan_owned_by_other_account');

    await harness.db.exec(
      `INSERT INTO plan_library_bindings
         (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
          backfill_status, backfilled_at, bound_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, 0, 'complete', ?, ?, ?, ?)`,
      [attackerPlan.planId, victimBinding.libraryId, attacker.userId, nowIso(), nowIso(), nowIso(), nowIso()],
    );
    const previewOtherLibrary = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set(auth(attackerDevice))
      .send({
        binding_session_id: sessionA.sessionId,
        preview_token: sessionA.previewToken,
        manifest_hash: 'attacker-preview',
        local_plans: { [attackerPlan.planId]: localRegisters(attackerPlan.ownerMemberId, '攻击标题') },
      });
    expect(previewOtherLibrary.status).toBe(403);
    expect(previewOtherLibrary.body['error']['details']['reason']).toBe('plan_bound_to_other_library');

    const racePlanId = 'plan_race_new_1';
    const sessionB = await beginBind(harness, attackerDevice, 'attacker-race');
    const previewRace = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set(auth(attackerDevice))
      .send({
        binding_session_id: sessionB.sessionId,
        preview_token: sessionB.previewToken,
        manifest_hash: 'attacker-race',
        local_plans: { [racePlanId]: localRegisters('mem_race_owner', '竞态计划') },
      });
    expect(previewRace.status).toBe(200);

    const now = nowIso();
    await harness.db.exec(
      'INSERT INTO plans (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [racePlanId, victim.userId, '受害竞态计划', now, now],
    );
    const confirmRace = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set(auth(attackerDevice))
      .send({
        binding_session_id: sessionB.sessionId,
        preview_token: sessionB.previewToken,
        manifest_hash: 'attacker-race',
        preview_hash: previewRace.body['preview_hash'],
      });
    expect(confirmRace.status).toBe(403);
    expect(confirmRace.body['error']['details']['reason']).toBe('plan_owned_by_other_account');
    const raceRow = await harness.db.query<{ owner_user_id: string; name: string }>(
      'SELECT owner_user_id, name FROM plans WHERE id = ?',
      [racePlanId],
    );
    expect(raceRow.rows[0]).toMatchObject({ owner_user_id: victim.userId, name: '受害竞态计划' });
    const raceBinding = await harness.db.query<{ plan_id: string }>(
      'SELECT plan_id FROM plan_library_bindings WHERE plan_id = ?',
      [racePlanId],
    );
    expect(raceBinding.rows).toHaveLength(0);
  });

  it('物化器拒绝非 owner 覆盖既有其他账号计划', async () => {
    const harness = await setup();
    const victim = await registerUser(harness, 'materialize-victim@example.com');
    const attacker = await registerUser(harness, 'materialize-attacker@example.com');
    const plan = await createPlan(harness, victim.token, '原计划名');

    const libraryId = 'lib_attacker_materialize';
    const state = createMergeState({
      libraryId,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    });
    const op = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId,
      planId: plan.planId,
      replicaId: 'materialize-attack',
      replicaSeq: 1,
      actorMemberId: 'mem_attacker_owner',
      writes: [
        { register: planRegisterPath('title'), value: '篡改后的计划名' },
        { register: 'member/mem_attacker_owner/profile', value: { displayName: '攻击者', seq: 0 } },
        { register: 'member/mem_attacker_owner/role', value: 'owner' },
        { register: 'member/mem_attacker_owner/lifecycle', value: { status: 'active' } },
      ],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    });
    expect(applyOp(state, op).status).toBe('applied');
    const projection = projectPlan(state, plan.planId);
    await expect(
      harness.db.transaction((tx) =>
        materializeServerPlanProjection(tx, projection, {
          now: nowIso(),
          accountLinks: { mem_attacker_owner: attacker.userId },
          fallbackOwnerUserId: attacker.userId,
        }),
      ),
    ).rejects.toBeInstanceOf(AppError);
    const row = await harness.db.query<{ owner_user_id: string; name: string }>(
      'SELECT owner_user_id, name FROM plans WHERE id = ?',
      [plan.planId],
    );
    expect(row.rows[0]).toMatchObject({ owner_user_id: victim.userId, name: '原计划名' });
  });
});
