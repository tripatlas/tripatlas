/**
 * 记账与同步的回归用例：幂等写入、分摊重算、事务回滚与复合游标。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

describe('记账幂等与分摊一致性', () => {
  let harness: Harness;
  let ownerToken: string;
  let memberToken: string;
  let planId: string;
  let ownerMemberId: string;
  let memberId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'expense-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const member = await registerUser(harness, 'expense-member@example.com', 'password-123', '同行成员');
    memberToken = member.token;
    const plan = await createPlan(harness, ownerToken, '账目测试计划');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    const accepted = await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ display_name: '同行成员' });
    memberId = String(accepted.body['id']);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  const baseExpense = (overrides: Record<string, unknown> = {}) => ({
    occurred_on: '2027-03-01',
    category: '餐饮',
    payment_method: '微信',
    payer_id: ownerMemberId,
    amount: 6000,
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: [ownerMemberId, memberId],
    ...overrides,
  });

  it('相同 client_mutation_id 重复创建只落一笔，返回同一账单视图', async () => {
    const payload = baseExpense({ client_mutation_id: 'rest-idem-expense-1' });
    const first = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(payload);
    const second = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(payload);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body['id']).toBe(first.body['id']);

    const { rows } = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM expenses WHERE plan_id = ? AND deleted_at IS NULL',
      [planId],
    );
    expect(Number(rows[0]?.count ?? 0)).toBe(1);
  });

  it('其他账号复用同一个 client_mutation_id 被拒绝', async () => {
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send(baseExpense({ client_mutation_id: 'rest-idem-expense-1' }));
    expect(response.status).toBe(409);
  });

  it('只改金额会重算 equal 分摊与 amount_cny，并拒绝非成员参与者', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(baseExpense({ amount: 1000, participants: [ownerMemberId] }));
    expect(created.status).toBe(201);
    const expenseId = String(created.body['id']);

    const updated = await harness
      .request()
      .patch(`/api/plans/${planId}/expenses/${expenseId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ amount: 1001, participants: [ownerMemberId, memberId], revision: created.body['revision'] });
    expect(updated.status).toBe(200);
    const shares = updated.body['shares'] as Record<string, number>;
    expect(Object.keys(shares).sort()).toEqual([ownerMemberId, memberId].sort());
    expect(Object.values(shares).reduce((sum, value) => sum + value, 0)).toBe(1001);
    expect(updated.body['amount_cny']).toBe(1001);

    const badParticipant = await harness
      .request()
      .patch(`/api/plans/${planId}/expenses/${expenseId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ participants: [ownerMemberId, 'not-a-member'] });
    expect(badParticipant.status).toBe(400);

    const badPayer = await harness
      .request()
      .patch(`/api/plans/${planId}/expenses/${expenseId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payer_id: 'not-a-member' });
    expect(badPayer.status).toBe(400);
  });

  it('同步更新不能直接写入计算结果 amount_cny，冲突分摊会被拒绝且事务回滚', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(baseExpense({ amount: 3000, participants: [ownerMemberId] }));
    expect(created.status).toBe(201);
    const expenseId = String(created.body['id']);

    const before = await harness
      .request()
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        mutations: [
          {
            client_mutation_id: 'sync-ignore-amount-cny',
            entity: 'expense',
            op: 'update',
            plan_id: planId,
            base_rev: created.body['revision'],
            payload: { id: expenseId, amount_cny: 1, note: '仅改备注' },
          },
        ],
      });
    expect((before.body['results'] as { status: string }[])[0]?.status).toBe('applied');
    const after = await harness
      .request()
      .get(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const row = (after.body as Array<Record<string, unknown>>).find((item) => item['id'] === expenseId);
    expect(row?.['amount_cny']).toBe(3000);
    expect(row?.['note']).toBe('仅改备注');

    const bad = await harness
      .request()
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        mutations: [
          {
            client_mutation_id: 'sync-bad-split',
            entity: 'expense',
            op: 'update',
            plan_id: planId,
            base_rev: row?.['revision'],
            payload: { id: expenseId, split_mode: 'by_amount', shares: { [ownerMemberId]: 1 } },
          },
        ],
      });
    expect((bad.body['results'] as { status: string }[])[0]?.status).toBe('failed');

    const key = await harness.db.query('SELECT 1 FROM sync_mutations WHERE client_mutation_id = ?', ['sync-bad-split']);
    expect(key.rows).toHaveLength(0);
  });
});

describe('同步协议：计划过滤、游标与事务', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;
  let planA: { planId: string; ownerMemberId: string };
  let planB: { planId: string; ownerMemberId: string };

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'sync-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
    planA = await createPlan(harness, ownerToken, '同步计划 A');
    planB = await createPlan(harness, ownerToken, '同步计划 B');

    const other = await registerUser(harness, 'sync-other@example.com', 'password-123', '别人');
    await createPlan(harness, other.token, '不可见计划');
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  const createViaSync = (plan: { planId: string; ownerMemberId: string }, key: string, amount: number) =>
    harness
      .request()
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        mutations: [
          {
            client_mutation_id: key,
            entity: 'expense',
            op: 'create',
            plan_id: plan.planId,
            payload: {
              occurred_on: '2027-03-02',
              category: '当地交通',
              payment_method: '现金',
              payer_id: plan.ownerMemberId,
              amount,
              unit_basis: 'per_group',
              split_mode: 'equal',
              participants: [plan.ownerMemberId],
            },
          },
        ],
      });

  it('plan create/delete 明确返回 unsupported，且不写幂等键', async () => {
    const response = await harness
      .request()
      .post('/api/sync/push')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        mutations: [
          {
            client_mutation_id: 'plan-create-key',
            entity: 'plan',
            op: 'create',
            plan_id: planA.planId,
            payload: { id: planA.planId, name: '新计划' },
          },
        ],
      });
    expect((response.body['results'] as { status: string }[])[0]?.status).toBe('unsupported');
    const key = await harness.db.query('SELECT 1 FROM sync_mutations WHERE client_mutation_id = ?', ['plan-create-key']);
    expect(key.rows).toHaveLength(0);
  });

  it('plan_id 过滤同时约束计划与账单，其他计划不会泄露', async () => {
    expect((await createViaSync(planA, 'pull-a-1', 100)).status).toBe(200);
    expect((await createViaSync(planB, 'pull-b-1', 200)).status).toBe(200);

    const response = await harness
      .request()
      .get(`/api/sync/pull?plan_id=${planA.planId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(200);
    const changes = response.body['changes'] as Array<{ entity: string; payload: Record<string, unknown> }>;
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.some((change) => change.entity === 'expense')).toBe(true);
    for (const change of changes) {
      if (change.entity === 'plan') expect(change.payload['id']).toBe(planA.planId);
      else expect(change.payload['plan_id']).toBe(planA.planId);
    }
  });

  it('同毫秒多条变更用复合游标续拉不重复不遗漏', async () => {
    const full = await harness
      .request()
      .get('/api/sync/pull')
      .set('Authorization', `Bearer ${ownerToken}`);
    const all = full.body['changes'] as Array<{ id: string; updated_at: string }>;
    expect(all.length).toBeGreaterThanOrEqual(2);

    // 把两笔账单压到同一毫秒，强制触发同一时间戳的键集分页。
    const sameTime = '2030-01-01T00:00:00.000Z';
    await harness.db.exec('UPDATE expenses SET updated_at = ? WHERE plan_id IN (?, ?)', [
      sameTime,
      planA.planId,
      planB.planId,
    ]);

    const first = await harness
      .request()
      .get('/api/sync/pull')
      .set('Authorization', `Bearer ${ownerToken}`);
    const firstChanges = first.body['changes'] as Array<{ id: string }>;
    const cursor = String(first.body['server_cursor']);
    expect(firstChanges.length).toBeGreaterThanOrEqual(2);

    const second = await harness
      .request()
      .get(`/api/sync/pull?since=${encodeURIComponent(cursor)}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(second.body['changes']).toEqual([]);

    // 人为制造比游标时间更晚的同毫秒兄弟节点：把游标移到第一条上，第二条必须仍能拉到。
    const atSame = await harness.db.query<{ id: string }>(
      'SELECT id FROM expenses WHERE plan_id IN (?, ?) ORDER BY id ASC',
      [planA.planId, planB.planId],
    );
    const firstId = String(atSame.rows[0]?.id);
    const { encodeSyncCursor } = await import('@tripatlas/shared/sync');
    const manual = encodeSyncCursor({ updated_at: sameTime, id: firstId, entity: 'expense' });
    const resumed = await harness
      .request()
      .get(`/api/sync/pull?since=${encodeURIComponent(manual)}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const resumedIds = (resumed.body['changes'] as Array<{ id: string }>).map((item) => item.id);
    expect(resumedIds).not.toContain(firstId);
    expect(resumedIds).toHaveLength(1);
  });

  it('push 结果不返回 server_cursor，避免客户端误推进 pull 游标', async () => {
    const response = await createViaSync(planA, 'no-push-cursor', 300);
    expect(response.status).toBe(200);
    expect(response.body['server_cursor']).toBeUndefined();
  });

  it('幂等键归属查询与写入可重复执行', async () => {
    const first = await createViaSync(planA, 'idem-repeat', 400);
    const second = await createViaSync(planA, 'idem-repeat', 400);
    expect((first.body['results'] as { status: string }[])[0]?.status).toBe('applied');
    expect((second.body['results'] as { status: string }[])[0]?.status).toBe('already_applied');
    const { rows } = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM expenses WHERE plan_id = ? AND amount = 400 AND deleted_at IS NULL',
      [planA.planId],
    );
    expect(Number(rows[0]?.count ?? 0)).toBe(1);
    expect(ownerUserId).toBeTruthy();
  });
});
