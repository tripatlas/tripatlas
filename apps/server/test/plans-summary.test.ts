/**
 * 计划列表摘要字段（Web 改为只读服务端后，卡片依赖这些数字）。
 *
 * 用真实 SQLite + 真实 HTTP（harness）：验证六个摘要字段的类型与口径，
 * 以及 participant 角色裁剪（不得泄漏团队总额）与 headcount=0 不 500。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { summarizeBudget } from '@tripatlas/shared/budget';
import type { BudgetItem } from '@tripatlas/shared';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

/** 摘要视图里本任务新增的字段。 */
interface SummaryRow {
  id: string;
  my_role: string;
  headcount: number | null;
  budget_low_cents: number | null;
  budget_high_cents: number | null;
  latest_version_no: number;
  itinerary_version_count: number;
  expense_total_cents: number;
  budget_estimate_yuan: number;
}

/** 行程载荷：只关心 budget_items（用于预算估算均价）。 */
const BUDGET_ITEMS: BudgetItem[] = [
  { id: 'b1', day_no: 1, category: '城际交通', item: '往返城际交通', low: 500, high: 1200 },
  { id: 'b2', day_no: 2, category: '住宿', item: '酒店', low: 1000, high: 2000 },
];

const TRIP_PAYLOAD = {
  contract_version: '2.0',
  renderer_version: '1.3',
  title: '云南七日游',
  subtitle: '昆明 → 西双版纳 → 腾冲',
  meta: {
    travelers: 2,
    origin: '昆明',
    destinations: ['西双版纳', '腾冲'],
    date_from: '2027-02-01',
    date_to: '2027-02-07',
    days: 7,
    nights: 6,
  },
  overview: { kpis: [], route: [], decisions: [] },
  stays: [],
  reminders: [],
  days: [],
  places: [],
  place_infos: {},
  ratings: {},
  meals: {},
  segments: [],
  transit_details: {},
  budget_items: BUDGET_ITEMS,
};

/** 在 响应里取指定计划的摘要行。 */
async function fetchSummary(harness: Harness, token: string, planId: string): Promise<SummaryRow | undefined> {
  const response = await harness.request().get('/api/plans').set('Authorization', `Bearer ${token}`);
  expect(response.status).toBe(200);
  return (response.body as SummaryRow[]).find((row) => row.id === planId);
}

describe('计划列表摘要字段', () => {
  let harness: Harness;
  let ownerToken: string;
  let memberToken: string;
  let planId: string;
  let ownerMemberId: string;
  let memberMemberId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '计划拥有者');
    ownerToken = owner.token;
    const member = await registerUser(harness, 'member@example.com', 'password-123', '同行成员');
    memberToken = member.token;

    const plan = await createPlan(harness, ownerToken, '云南七日游');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;

    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    const accepted = await harness
      .request()
      .post(`/api/invitations/${invitation.body['token']}/accept`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ display_name: '同行成员' });
    memberMemberId = String(accepted.body['id']);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('无版本 / 无账单时：latest_version_no=0、itinerary_version_count=0、budget_estimate_yuan=0、expense_total_cents=0', async () => {
    const fresh = await createPlan(harness, ownerToken, '空白计划');
    const row = await fetchSummary(harness, ownerToken, fresh.planId);
    expect(row).toBeDefined();
    expect(row!.latest_version_no).toBe(0);
    expect(row!.itinerary_version_count).toBe(0);
    expect(row!.budget_estimate_yuan).toBe(0);
    expect(row!.expense_total_cents).toBe(0);
    expect(row!.budget_low_cents).toBeNull();
    expect(row!.budget_high_cents).toBeNull();
  });

  it('有版本 + 两笔账单后：版本号 / 条数 / 预算估算均价 / 账单合计（owner 视角）全部正确', async () => {
    // 计划预算上下限（分）直接透传。
    const patched = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ budget_low_cents: 100000, budget_high_cents: 200000 });
    expect(patched.status).toBe(200);

    // 写入一个带 budget_items 的行程版本（新建版本即生效，无需额外激活）。
    const version = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: TRIP_PAYLOAD, source: 'import', client_mutation_id: 'itin-1' });
    expect(version.status).toBe(201);

    // 账单 A：owner 付款，owner + member 平摊（member 参与）。
    const expenseA = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        occurred_on: '2027-02-01',
        category: '住宿',
        payment_method: '微信',
        payer_id: ownerMemberId,
        amount: 10000,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId, memberMemberId],
      });
    expect(expenseA.status).toBe(201);

    // 账单 B：owner 付款，仅 owner 参与（与 member 无关）。
    const expenseB = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        occurred_on: '2027-02-02',
        category: '餐饮',
        payment_method: '现金',
        payer_id: ownerMemberId,
        amount: 5000,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId],
      });
    expect(expenseB.status).toBe(201);

    const row = await fetchSummary(harness, ownerToken, planId);
    expect(row).toBeDefined();
    expect(row!.my_role).toBe('owner');
    expect(row!.latest_version_no).toBe(1);
    expect(row!.itinerary_version_count).toBe(1);
    expect(row!.budget_estimate_yuan).toBe(summarizeBudget(BUDGET_ITEMS, 3).avg);
    expect(row!.expense_total_cents).toBe(15000);
    expect(row!.budget_low_cents).toBe(100000);
    expect(row!.budget_high_cents).toBe(200000);
  });

  it('participant 视角：expense_total_cents 只含「自己付款或自己参与」的账单', async () => {
    const row = await fetchSummary(harness, memberToken, planId);
    expect(row).toBeDefined();
    expect(row!.my_role).toBe('participant');
    // 账单 A（10000，参与）计入；账单 B（5000，与己无关）不计入。
    expect(row!.expense_total_cents).toBe(10000);
    // 版本相关字段与预算估算对 participant 同样可见（非财务隐私）。
    expect(row!.latest_version_no).toBe(1);
    expect(row!.itinerary_version_count).toBe(1);
    expect(row!.budget_estimate_yuan).toBe(summarizeBudget(BUDGET_ITEMS, 3).avg);
  });

  it('headcount=0 的计划出现在 里且 200 不 500（人数兜到 1）', async () => {
    const zero = await createPlan(harness, ownerToken, '人数为 0 的计划');
    // 直接把 headcount 置 0：API 的 schema 限制为 >=1，这条路径只能从数据层模拟脏数据。
    await harness.db.exec('UPDATE plans SET headcount = 0 WHERE id = ?', [zero.planId]);

    const response = await harness.request().get('/api/plans').set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(200);
    const row = (response.body as SummaryRow[]).find((item) => item.id === zero.planId);
    expect(row).toBeDefined();
    expect(row!.headcount).toBe(0);
    // 无版本 → 预算估算 0（且未因 travelers=0 抛错）。
    expect(row!.budget_estimate_yuan).toBe(0);
  });
});
