/**
 * 计划列表批量摘要：计划列表接口的查询次数、角色费用裁剪与版本摘要语义。
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { UserRepository } from '../src/modules/auth/repository.js';
import { ExpenseRepository } from '../src/modules/expenses/repository.js';
import { ItineraryRepository } from '../src/modules/itinerary/repository.js';
import { MemberRepository } from '../src/modules/members/repository.js';
import { PlanRepository } from '../src/modules/plans/repository.js';
import { listPlans } from '../src/modules/plans/service.js';
import type { Logger } from '../src/logger.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

interface SummaryRow {
  id: string;
  my_role: string;
  member_count: number;
  latest_version_no: number;
  itinerary_version_count: number;
  expense_total_cents: number;
  budget_estimate_yuan: number;
}

/** 2 天 1 晚：城际交通 500–1200 + 住宿 1000–2000（按组），均价 2350。 */
const TRIP_V1 = buildTripV1('云南七日游', {
  days: 2,
  origin: '昆明',
  destination: '西双版纳',
  spotName: '告庄西双景',
  nightCost: { low: 1000, high: 2000 },
  outboundCost: { low: 500, high: 1200, basis: 'per_group' },
}) as unknown as Record<string, unknown>;

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

function makeDeps(harness: Harness) {
  return {
    db: harness.db,
    plans: new PlanRepository(harness.db),
    members: new MemberRepository(harness.db),
    users: new UserRepository(harness.db),
    itinerary: new ItineraryRepository(harness.db),
    expenses: new ExpenseRepository(harness.db),
    logger: silentLogger,
  };
}

async function inviteAndAccept(
  harness: Harness,
  inviterToken: string,
  planId: string,
  role: 'admin' | 'participant',
  memberToken: string,
  displayName: string,
): Promise<string> {
  const invitation = await harness
    .request()
    .post(`/api/plans/${planId}/members/invitations`)
    .set('Authorization', `Bearer ${inviterToken}`)
    .send({ role });
  expect(invitation.status).toBe(201);
  const accepted = await harness
    .request()
    .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
    .set('Authorization', `Bearer ${memberToken}`)
    .send({ display_name: displayName });
  expect(accepted.status).toBe(200);
  return String(accepted.body['id']);
}

async function addExpense(
  harness: Harness,
  token: string,
  planId: string,
  input: {
    occurred_on: string;
    category: string;
    payment_method: string;
    payer_id: string;
    amount: number;
    participants: string[];
  },
): Promise<string> {
  const response = await harness
    .request()
    .post(`/api/plans/${planId}/expenses`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      ...input,
      unit_basis: 'per_group',
      split_mode: 'equal',
    });
  expect(response.status).toBe(201);
  const { rows } = await harness.db.query<{ id: string }>(
    'SELECT id FROM expenses WHERE plan_id = ? AND amount = ? ORDER BY created_at DESC LIMIT 1',
    [planId, input.amount],
  );
  return rows[0]!.id;
}

async function fetchSummaries(harness: Harness, token: string): Promise<SummaryRow[]> {
  const response = await harness.request().get('/api/plans').set('Authorization', `Bearer ${token}`);
  expect(response.status).toBe(200);
  return response.body as SummaryRow[];
}

describe('计划列表批量摘要', () => {
  let harness: Harness;
  let owner: { token: string; userId: string };
  let admin: { token: string; userId: string };
  let participant: { token: string; userId: string };
  let loner: { token: string; userId: string };
  let ownerMemberId: string;
  let adminMemberId: string;
  let participantMemberId: string;
  let plan1Id: string;
  let plan2Id: string;
  let plan3Id: string;

  beforeAll(async () => {
    harness = await createHarness();
    owner = await registerUser(harness, 'owner@example.com', 'password-123', '计划拥有者');
    admin = await registerUser(harness, 'admin@example.com', 'password-123', '计划管理员');
    participant = await registerUser(harness, 'participant@example.com', 'password-123', '同行成员');
    loner = await registerUser(harness, 'loner@example.com', 'password-123', '路人');

    const plan1 = await createPlan(harness, owner.token, '主计划');
    plan1Id = plan1.planId;
    ownerMemberId = plan1.ownerMemberId;
    adminMemberId = await inviteAndAccept(harness, owner.token, plan1Id, 'admin', admin.token, '计划管理员');
    participantMemberId = await inviteAndAccept(
      harness,
      owner.token,
      plan1Id,
      'participant',
      participant.token,
      '同行成员',
    );

    const plan2 = await createPlan(harness, admin.token, '管理员的计划');
    plan2Id = plan2.planId;
    await inviteAndAccept(harness, admin.token, plan2Id, 'admin', owner.token, '兼任管理员');

    const plan3 = await createPlan(harness, owner.token, '第三个计划');
    plan3Id = plan3.planId;

    const version = await harness
      .request()
      .post(`/api/plans/${plan1Id}/itinerary/versions`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ payload: TRIP_V1, source: 'import', client_mutation_id: 'batch-itin-1' });
    expect(version.status).toBe(201);

    // A: owner 付款，三人参与（所有角色都可见）。
    await addExpense(harness, owner.token, plan1Id, {
      occurred_on: '2027-02-01',
      category: '住宿',
      payment_method: '微信',
      payer_id: ownerMemberId,
      amount: 10000,
      participants: [ownerMemberId, adminMemberId, participantMemberId],
    });
    // B: admin 付款，admin + participant 参与（participant 参与可见）。
    await addExpense(harness, owner.token, plan1Id, {
      occurred_on: '2027-02-02',
      category: '餐饮',
      payment_method: '现金',
      payer_id: adminMemberId,
      amount: 5000,
      participants: [adminMemberId, participantMemberId],
    });
    // C: owner 付款，仅 owner 参与（participant 不可见）。
    await addExpense(harness, owner.token, plan1Id, {
      occurred_on: '2027-02-03',
      category: '住宿',
      payment_method: '微信',
      payer_id: ownerMemberId,
      amount: 7000,
      participants: [ownerMemberId],
    });
    // D: participant 付款，仅 owner 参与（participant 因本人付款可见）。
    await addExpense(harness, owner.token, plan1Id, {
      occurred_on: '2027-02-04',
      category: '餐饮',
      payment_method: '现金',
      payer_id: participantMemberId,
      amount: 2000,
      participants: [ownerMemberId],
    });
    // E: 软删账单（所有角色都不可见）。
    const deletedExpenseId = await addExpense(harness, owner.token, plan1Id, {
      occurred_on: '2027-02-05',
      category: '住宿',
      payment_method: '微信',
      payer_id: participantMemberId,
      amount: 3000,
      participants: [participantMemberId],
    });
    await harness.db.exec('UPDATE expenses SET deleted_at = ? WHERE id = ?', [
      '2027-02-20T00:00:00.000Z',
      deletedExpenseId,
    ]);
    // F: 同步冲突账单（所有角色都不可见）。
    const conflictExpenseId = await addExpense(harness, owner.token, plan1Id, {
      occurred_on: '2027-02-06',
      category: '餐饮',
      payment_method: '现金',
      payer_id: adminMemberId,
      amount: 4000,
      participants: [adminMemberId],
    });
    await harness.db.exec('UPDATE expenses SET sync_conflict = 1 WHERE id = ?', [conflictExpenseId]);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('多角色计划列表摘要一致，费用按角色裁剪', async () => {
    const ownerRows = await fetchSummaries(harness, owner.token);
    expect(ownerRows).toHaveLength(3);
    const ownerPlan1 = ownerRows.find((row) => row.id === plan1Id);
    expect(ownerPlan1).toMatchObject({
      my_role: 'owner',
      member_count: 3,
      latest_version_no: 1,
      itinerary_version_count: 1,
      expense_total_cents: 24000,
      budget_estimate_yuan: 2350,
    });
    expect(ownerRows.find((row) => row.id === plan2Id)?.my_role).toBe('admin');
    expect(ownerRows.find((row) => row.id === plan3Id)?.my_role).toBe('owner');

    const adminRows = await fetchSummaries(harness, admin.token);
    expect(adminRows).toHaveLength(2);
    expect(adminRows.find((row) => row.id === plan1Id)).toMatchObject({
      my_role: 'admin',
      member_count: 3,
      latest_version_no: 1,
      itinerary_version_count: 1,
      expense_total_cents: 24000,
      budget_estimate_yuan: 2350,
    });

    const participantRows = await fetchSummaries(harness, participant.token);
    expect(participantRows).toHaveLength(1);
    expect(participantRows[0]).toMatchObject({
      id: plan1Id,
      my_role: 'participant',
      member_count: 3,
      latest_version_no: 1,
      itinerary_version_count: 1,
      expense_total_cents: 17000,
      budget_estimate_yuan: 2350,
    });

    expect(await fetchSummaries(harness, loner.token)).toEqual([]);
  });

  it('列表摘要固定查询次数：空列表 1 次，非空列表始终 4 次且不随角色或计划数增长', async () => {
    const deps = makeDeps(harness);
    const querySpy = vi.spyOn(harness.db, 'query');
    try {
      querySpy.mockClear();
      await expect(listPlans(deps, loner.userId)).resolves.toEqual([]);
      expect(querySpy).toHaveBeenCalledTimes(1);

      for (const userId of [participant.userId, admin.userId, owner.userId]) {
        querySpy.mockClear();
        const summaries = await listPlans(deps, userId);
        expect(summaries.length).toBeGreaterThan(0);
        expect(querySpy).toHaveBeenCalledTimes(4);
      }
    } finally {
      querySpy.mockRestore();
    }
  });

  it('批量仓储方法在 401 个计划 / 作用域时分两批查询', async () => {
    const deps = makeDeps(harness);
    const planIds = Array.from({ length: 401 }, (_, index) => `missing-plan-${index}`);
    const querySpy = vi.spyOn(harness.db, 'query');
    try {
      querySpy.mockClear();
      await expect(deps.members.countActiveByPlans(planIds)).resolves.toEqual(new Map());
      expect(querySpy).toHaveBeenCalledTimes(2);

      querySpy.mockClear();
      await expect(deps.itinerary.summariesByPlans(planIds)).resolves.toEqual(new Map());
      expect(querySpy).toHaveBeenCalledTimes(2);

      querySpy.mockClear();
      const scopes = planIds.map((planId, index) => ({
        planId,
        restrictToMemberId: index % 2 === 0 ? null : `missing-member-${index}`,
      }));
      await expect(deps.expenses.totalCentsByPlanScopes(scopes)).resolves.toEqual(new Map());
      expect(querySpy).toHaveBeenCalledTimes(2);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('生效版本被软删后：最新版本号保留，但有效版本数与预算估算归零', async () => {
    const version = await harness
      .request()
      .post(`/api/plans/${plan3Id}/itinerary/versions`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ payload: TRIP_V1, source: 'import', client_mutation_id: 'batch-itin-3' });
    expect(version.status).toBe(201);
    const { rows } = await harness.db.query<{ id: string }>(
      'SELECT id FROM itinerary_versions WHERE plan_id = ?',
      [plan3Id],
    );
    expect(rows).toHaveLength(1);
    await harness.db.exec('UPDATE itinerary_versions SET deleted_at = ? WHERE id = ?', [
      '2027-03-01T00:00:00.000Z',
      rows[0]!.id,
    ]);

    const ownerRows = await fetchSummaries(harness, owner.token);
    expect(ownerRows.find((row) => row.id === plan3Id)).toMatchObject({
      my_role: 'owner',
      latest_version_no: 1,
      itinerary_version_count: 0,
      budget_estimate_yuan: 0,
    });
  });
});
