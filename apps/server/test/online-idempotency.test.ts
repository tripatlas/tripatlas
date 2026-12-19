/**
 * 在线写路由统一幂等回执（online_write_receipts）。
 *
 * 覆盖草稿、账单、行程版本、分享链接四类在线写路径：
 * - 相同幂等键重复提交返回首次结果，不新增业务行/审计；
 * - 其他账号冒用同一键返回 409 idempotency_key_owned_by_another_user；
 * - 同一账号把键挪用到其他计划或操作返回 409 idempotency_key_reused；
 * - 旧 sync_mutations 表已从最终结构移除。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core/contract';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

/** 两天合法行程（与 MCP/导入用例同构）。 */
function buildTrip(title = '幂等回执行程'): Record<string, unknown> {
  return {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title,
    meta: {
      travelers: 2,
      origin: '昆明',
      destinations: ['大理'],
      date_from: '2032-06-01',
      date_to: '2032-06-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2032-06-01',
        title: '出发',
        place_keys: ['p1', 'p2'],
        slots: { morning: '机场集合', afternoon: '飞抵大理', evening: '入住古城' },
        meal_ids: ['m1', 'm2', 'm3'],
        note: '',
      },
      {
        day_no: 2,
        date: '2032-06-02',
        title: '古城',
        place_keys: ['p2'],
        slots: { morning: '古城漫步', afternoon: '喜洲古镇', evening: '返回昆明' },
        meal_ids: ['m4', 'm5', 'm6'],
        note: '',
      },
    ],
    places: [
      { key: 'p1', name: '昆明', type: 'city' },
      { key: 'p2', name: '大理', type: 'city' },
    ],
    place_infos: {},
    ratings: {},
    meals: {
      m1: { id: 'm1', day_no: 1, slot: 'breakfast', text: '早餐' },
      m2: { id: 'm2', day_no: 1, slot: 'lunch', text: '午餐' },
      m3: { id: 'm3', day_no: 1, slot: 'dinner', text: '晚餐' },
      m4: { id: 'm4', day_no: 2, slot: 'breakfast', text: '早餐' },
      m5: { id: 'm5', day_no: 2, slot: 'lunch', text: '午餐' },
      m6: { id: 'm6', day_no: 2, slot: 'dinner', text: '晚餐' },
    },
    segments: [
      { id: 's1', day_no: 1, mode: 'air', from_key: 'p1', to_key: 'p2', name: '昆明—大理', how: '飞机' },
    ],
    transit_details: {},
    budget_items: [
      { id: 'b1', day_no: 1, category: '城际交通', item: '往返', low: 1000, high: 2000, count_basis: 'per_person' },
    ],
  };
}

function expenseBody(payerId: string, clientMutationId: string): Record<string, unknown> {
  return {
    occurred_on: '2032-06-01',
    category: '餐饮',
    payment_method: '现金',
    payer_id: payerId,
    amount: 3200,
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants: [payerId],
    client_mutation_id: clientMutationId,
  };
}

describe('在线写路由统一幂等回执', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;
  let otherToken: string;
  let planA: { planId: string; ownerMemberId: string };
  let planA2: { planId: string; ownerMemberId: string };
  let planB: { planId: string; ownerMemberId: string };

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'idem-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
    const other = await registerUser(harness, 'idem-other@example.com', 'password-123', '其他用户');
    otherToken = other.token;
    planA = await createPlan(harness, ownerToken, '幂等计划 A');
    planA2 = await createPlan(harness, ownerToken, '幂等计划 A2');
    planB = await createPlan(harness, otherToken, '幂等计划 B');
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function receiptCount(sql: string, params: unknown[]): Promise<number> {
    const result = await harness.db.query<{ count: number | string }>(sql, params as never[]);
    return Number(result.rows[0]?.count ?? 0);
  }

  it('旧 sync_mutations 表已清理，四类在线写入重复提交均命中同一回执且不重复落库', async () => {
    const schemaRows = await harness.db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sync_mutations', 'online_write_receipts')",
    );
    const tableNames = schemaRows.rows.map((row) => row.name);
    expect(tableNames).toContain('online_write_receipts');
    expect(tableNames).not.toContain('sync_mutations');

    // 1) 账单创建
    const expensePayload = expenseBody(planA.ownerMemberId, 'idem-exp-1');
    const expense1 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(expensePayload);
    const expense2 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(expensePayload);
    expect(expense1.status).toBe(201);
    expect(expense2.status).toBe(201);
    expect(expense2.body['id']).toBe(expense1.body['id']);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM expenses WHERE plan_id = ? AND id = ?', [
        planA.planId,
        expense1.body['id'],
      ]),
    ).toBe(1);

    // 2) 草稿创建（不重复写草稿与审计）
    const draftPayload = { payload: buildTrip(), source_channel: 'manual', client_mutation_id: 'idem-draft-1' };
    const draft1 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(draftPayload);
    const draft2 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(draftPayload);
    expect(draft1.status).toBe(201);
    expect(draft2.status).toBe(201);
    expect(draft2.body['id']).toBe(draft1.body['id']);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM drafts WHERE plan_id = ? AND id = ?', [
        planA.planId,
        draft1.body['id'],
      ]),
    ).toBe(1);
    expect(
      await receiptCount("SELECT COUNT(*) AS count FROM audit_log WHERE action = 'draft.create' AND target_id = ?", [
        draft1.body['id'],
      ]),
    ).toBe(1);

    // 3) 行程版本创建
    const versionPayload = {
      payload: buildTrip(),
      source: 'manual',
      client_mutation_id: 'idem-itin-1',
    };
    const version1 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(versionPayload);
    const version2 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(versionPayload);
    expect(version1.status).toBe(201);
    expect(version2.status).toBe(201);
    expect(version2.body['id']).toBe(version1.body['id']);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM itinerary_versions WHERE plan_id = ? AND id = ?', [
        planA.planId,
        version1.body['id'],
      ]),
    ).toBe(1);

    // 4) 分享链接创建（回执归属记录创建者成员 id）
    const sharePayload = { include_budget: true, client_mutation_id: 'idem-share-1' };
    const share1 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(sharePayload);
    const share2 = await harness
      .request()
      .post(`/api/plans/${planA.planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(sharePayload);
    expect(share1.status).toBe(201);
    expect(share2.status).toBe(201);
    expect(share2.body['id']).toBe(share1.body['id']);
    expect(share2.body['token']).toBe(share1.body['token']);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM share_links WHERE plan_id = ? AND id = ?', [
        planA.planId,
        share1.body['id'],
      ]),
    ).toBe(1);

    const receipts = await harness.db.query<{
      idempotency_key: string;
      owner_id: string;
      plan_id: string;
      operation: string;
      result_id: string;
    }>(
      `SELECT idempotency_key, owner_id, plan_id, operation, result_id
         FROM online_write_receipts
        WHERE idempotency_key IN ('idem-exp-1', 'idem-draft-1', 'idem-itin-1', 'idem-share-1')`,
    );
    const byKey = new Map(receipts.rows.map((row) => [row.idempotency_key, row]));
    expect(byKey.get('idem-exp-1')).toMatchObject({
      owner_id: ownerUserId,
      plan_id: planA.planId,
      operation: 'expense.create',
      result_id: expense1.body['id'],
    });
    expect(byKey.get('idem-draft-1')).toMatchObject({
      owner_id: ownerUserId,
      plan_id: planA.planId,
      operation: 'draft.create',
      result_id: draft1.body['id'],
    });
    expect(byKey.get('idem-itin-1')).toMatchObject({
      owner_id: ownerUserId,
      plan_id: planA.planId,
      operation: 'itinerary.create_version',
      result_id: version1.body['id'],
    });
    expect(byKey.get('idem-share-1')).toMatchObject({
      owner_id: planA.ownerMemberId,
      plan_id: planA.planId,
      operation: 'share_link.create',
      result_id: share1.body['id'],
    });
  });

  it('其他账号冒用同一幂等键在四类在线写入上均被拒绝且不落库', async () => {
    const attempts = [
      harness
        .request()
        .post(`/api/plans/${planB.planId}/expenses`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send(expenseBody(planB.ownerMemberId, 'idem-exp-1')),
      harness
        .request()
        .post(`/api/plans/${planB.planId}/drafts`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ payload: buildTrip(), source_channel: 'manual', client_mutation_id: 'idem-draft-1' }),
      harness
        .request()
        .post(`/api/plans/${planB.planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ payload: buildTrip(), source: 'manual', client_mutation_id: 'idem-itin-1' }),
      harness
        .request()
        .post(`/api/plans/${planB.planId}/share-links`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ client_mutation_id: 'idem-share-1' }),
    ];
    const responses = await Promise.all(attempts);
    for (const response of responses) {
      expect(response.status).toBe(409);
      expect(response.body['error']['code']).toBe('CONFLICT');
      expect(response.body['error']['details']['reason']).toBe('idempotency_key_owned_by_another_user');
    }
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM expenses WHERE plan_id = ?', [planB.planId]),
    ).toBe(0);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM drafts WHERE plan_id = ?', [planB.planId]),
    ).toBe(0);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM itinerary_versions WHERE plan_id = ?', [planB.planId]),
    ).toBe(0);
    expect(
      await receiptCount('SELECT COUNT(*) AS count FROM share_links WHERE plan_id = ?', [planB.planId]),
    ).toBe(0);
  });

  it('同一账号把幂等键挪用到其他操作或其他计划时返回 idempotency_key_reused', async () => {
    const otherOperation = await harness
      .request()
      .post(`/api/plans/${planA.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source: 'manual', client_mutation_id: 'idem-exp-1' });
    expect(otherOperation.status).toBe(409);
    expect(otherOperation.body['error']['details']['reason']).toBe('idempotency_key_reused');

    const otherPlan = await harness
      .request()
      .post(`/api/plans/${planA2.planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(expenseBody(planA2.ownerMemberId, 'idem-exp-1'));
    expect(otherPlan.status).toBe(409);
    expect(otherPlan.body['error']['details']['reason']).toBe('idempotency_key_reused');

    const receipt = await harness.db.query<{ operation: string; plan_id: string; result_id: string }>(
      'SELECT operation, plan_id, result_id FROM online_write_receipts WHERE idempotency_key = ?',
      ['idem-exp-1'],
    );
    expect(receipt.rows).toHaveLength(1);
    expect(receipt.rows[0]?.operation).toBe('expense.create');
    expect(receipt.rows[0]?.plan_id).toBe(planA.planId);
  });
});
