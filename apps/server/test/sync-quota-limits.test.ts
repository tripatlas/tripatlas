import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authorOp } from '@tripatlas/sync';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function buildLocalRegisters(ownerMemberId: string): Record<string, unknown> {
  return {
    'plan/title': '配额测试计划',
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
    [`member/${ownerMemberId}/profile`]: { displayName: '配额测试用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

function buildVersionPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    meta: {
      travelers: 2,
      budget_min: null,
      budget_max: null,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
    },
    overview: {},
    stays: [],
    reminders: [],
    days: [],
    places: [],
    budget_items: [],
  };
}

describe('同步配额实体数量上限（TODO 8.3）', () => {
  let harness: Harness;
  let ownerToken: string;
  let deviceToken: string;
  let planId: string;
  let ownerMemberId: string;
  let libraryId: string;

  async function getPlanRevision(): Promise<string> {
    const res = await harness
      .request()
      .get(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    return String(res.body.revision);
  }

  beforeAll(async () => {
    harness = await createHarness();
    const user = await registerUser(harness, 'quota-limits@example.com');
    ownerToken = user.token;
    const created = await createPlan(harness, ownerToken, '配额测试计划');
    planId = created.planId;
    ownerMemberId = created.ownerMemberId;

    const issued = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ label: '配额测试设备' });
    expect(issued.status).toBe(201);
    deviceToken = issued.body.token as string;

    const manifestHash = 'quota-limits-manifest-v1';
    const begin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ manifest_hash: manifestHash });
    expect(begin.status).toBe(201);
    const bindingSessionId = begin.body.binding_session_id as string;
    const previewToken = begin.body.preview_token as string;

    const preview = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: manifestHash,
        local_plans: { [planId]: buildLocalRegisters(ownerMemberId) },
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
    libraryId = confirm.body.library_id as string;
  });

  afterAll(async () => {
    await harness.cleanup();
  });

  it('限制成员、版本与账单数量，并拒绝推送超限成员操作', async () => {
    const originalMembers = harness.config.syncMaxMembersPerPlan;
    const originalVersions = harness.config.syncMaxVersionsPerPlan;
    const originalExpenses = harness.config.syncMaxExpensesPerPlan;
    try {
      harness.config.syncMaxMembersPerPlan = 2;
      const firstMember = await harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          command: 'member.add',
          payload: { display_name: '成员A', role: 'participant' },
          base_revision_id: await getPlanRevision(),
        });
      expect(firstMember.status).toBe(200);
      expect(typeof firstMember.body.member_id).toBe('string');

      const secondMember = await harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          command: 'member.add',
          payload: { display_name: '成员B', role: 'participant' },
          base_revision_id: await getPlanRevision(),
        });
      expect(secondMember.status).toBe(409);
      expect(secondMember.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(secondMember.body.error.details.reason).toBe('entity_limit_reached');
      expect(secondMember.body.error.details.entity).toBe('member');
      expect(secondMember.body.error.details.limit).toBe(2);

      harness.config.syncMaxVersionsPerPlan = 1;
      const firstVersion = await harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          command: 'version.create',
          payload: { payload: buildVersionPayload('第一版'), source: 'manual', import_level: 'L0' },
          base_revision_id: await getPlanRevision(),
        });
      expect(firstVersion.status).toBe(200);
      expect(typeof firstVersion.body.version_id).toBe('string');

      const secondVersion = await harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          command: 'version.create',
          payload: { payload: buildVersionPayload('第二版'), source: 'manual', import_level: 'L0' },
          base_revision_id: await getPlanRevision(),
        });
      expect(secondVersion.status).toBe(409);
      expect(secondVersion.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(secondVersion.body.error.details.entity).toBe('version');
      expect(secondVersion.body.error.details.limit).toBe(1);

      harness.config.syncMaxExpensesPerPlan = 1;
      const expensePayload = {
        occurred_on: '2026-01-01',
        category: '餐饮',
        payment_method: '现金',
        payer_id: ownerMemberId,
        amount: 12000,
        unit_basis: 'per_item',
        split_mode: 'equal',
        participants: [ownerMemberId],
        note: '午餐',
      };
      const firstExpense = await harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          command: 'expense.create',
          payload: expensePayload,
          base_revision_id: await getPlanRevision(),
        });
      expect(firstExpense.status).toBe(200);
      expect(typeof firstExpense.body.expense_id).toBe('string');

      const secondExpense = await harness
        .request()
        .post(`/api/plans/${planId}/sync-commands`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          command: 'expense.create',
          payload: expensePayload,
          base_revision_id: await getPlanRevision(),
        });
      expect(secondExpense.status).toBe(409);
      expect(secondExpense.body.error.code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(secondExpense.body.error.details.entity).toBe('expense');
      expect(secondExpense.body.error.details.limit).toBe(1);

      const snapshotBefore = await harness
        .request()
        .get('/api/sync/v1/snapshot')
        .set('Authorization', `Bearer ${deviceToken}`);
      expect(snapshotBefore.status).toBe(200);
      const maxLamport = Number(snapshotBefore.body.snapshot.maxLamport);
      const seqBefore = Number(snapshotBefore.body.library_seq);

      const extraMemberOp = authorOp({
        protocolVersion: 1,
        mergeRulesVersion: 1,
        libraryId,
        planId,
        replicaId: 'quota-device',
        replicaSeq: 1,
        actorMemberId: ownerMemberId,
        writes: [
          { register: 'member/mem_quota_x/profile', value: { displayName: '越界成员', seq: 9 } },
          { register: 'member/mem_quota_x/role', value: 'participant' },
          { register: 'member/mem_quota_x/lifecycle', value: { status: 'active' } },
        ],
        knowledge: { frontier: {}, sparse: [] },
        maxLamport,
      });
      const push = await harness
        .request()
        .post('/api/sync/v1/push')
        .set('Authorization', `Bearer ${deviceToken}`)
        .send({ ops: [extraMemberOp] });
      expect(push.status).toBe(200);
      expect(push.body.results[0].status).toBe('rejected_retryable');
      expect(push.body.results[0].code).toBe('SYNC_QUOTA_EXCEEDED');
      expect(Number(push.body.library_seq)).toBe(seqBefore);

      const members = await harness
        .request()
        .get(`/api/plans/${planId}/members`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(members.status).toBe(200);
      const memberIds = (members.body as Array<{ id?: string; member_id?: string }>).map(
        (member) => member.member_id ?? member.id,
      );
      expect(memberIds).not.toContain('mem_quota_x');
    } finally {
      harness.config.syncMaxMembersPerPlan = originalMembers;
      harness.config.syncMaxVersionsPerPlan = originalVersions;
      harness.config.syncMaxExpensesPerPlan = originalExpenses;
    }
  });
});
