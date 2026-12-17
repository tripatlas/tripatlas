/**
 * 并发竞态加固用例：版本号分配、阶段写入原子性、邀请接受、票据条件更新。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Database } from '../src/db/driver/types.js';
import { createLogger } from '../src/logger.js';
import { ItineraryRepository } from '../src/modules/itinerary/repository.js';
import { createVersion, setPhases } from '../src/modules/itinerary/service.js';
import { MemberRepository } from '../src/modules/members/repository.js';
import { PlanRepository } from '../src/modules/plans/repository.js';
import { ReceiptRepository } from '../src/modules/receipts/repository.js';
import { saveReceipts } from '../src/modules/receipts/service.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

function buildPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    subtitle: '',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: {},
    transit_details: {},
    budget_items: [],
  };
}

describe('并发竞态加固', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;
  let logger: ReturnType<typeof createLogger>;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'race-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
    logger = createLogger({ level: 'error', format: 'json' });
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('并发创建行程版本：版本号唯一递增，且只有一个生效版本', async () => {
    const plan = await createPlan(harness, ownerToken, '并发版本');
    const deps = {
      db: harness.db,
      itinerary: new ItineraryRepository(harness.db),
      plans: new PlanRepository(harness.db),
      logger,
    };
    const results = await Promise.all([
      createVersion(deps, plan.planId, ownerUserId, { payload: buildPayload('版本 A'), source: 'import' }),
      createVersion(deps, plan.planId, ownerUserId, { payload: buildPayload('版本 B'), source: 'import' }),
      createVersion(deps, plan.planId, ownerUserId, { payload: buildPayload('版本 C'), source: 'import' }),
    ]);
    expect(results.map((item) => item.version_no).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    const rows = await harness.db.query<{ version_no: number; is_active: number }>(
      `SELECT v.version_no,
              CASE WHEN p.active_version_id = v.id THEN 1 ELSE 0 END AS is_active
         FROM itinerary_versions v
         JOIN plans p ON p.id = v.plan_id
        WHERE v.plan_id = ? AND v.deleted_at IS NULL
        ORDER BY v.version_no`,
      [plan.planId],
    );
    expect(rows.rows.map((row) => Number(row.version_no))).toEqual([1, 2, 3]);
    expect(rows.rows.filter((row) => Number(row.is_active) === 1)).toHaveLength(1);
    expect(Number(rows.rows[2]?.is_active)).toBe(1);
  });

  it('setPhases：revision 不匹配时回滚且阶段不变；匹配时阶段与 revision 一并更新', async () => {
    const plan = await createPlan(harness, ownerToken, '阶段原子性');
    const deps = {
      db: harness.db,
      itinerary: new ItineraryRepository(harness.db),
      plans: new PlanRepository(harness.db),
      logger,
    };
    await createVersion(deps, plan.planId, ownerUserId, { payload: buildPayload('阶段'), source: 'import' });
    const planBefore = await harness.db.query<{ revision: number }>(
      'SELECT revision FROM plans WHERE id = ?',
      [plan.planId],
    );
    const revision = Number(planBefore.rows[0]?.revision);

    const phases = [
      {
        id: 'ph-1',
        name: '云岭阶段',
        start_day_no: 1,
        end_day_no: 2,
        source: 'manual' as const,
      },
    ];
    await expect(setPhases(deps, plan.planId, phases, revision - 1)).rejects.toMatchObject({ status: 409 });
    const activeAfterStale = await harness.db.query<{ phases_json: string }>(
      `SELECT v.phases_json
         FROM itinerary_versions v
         JOIN plans p ON p.id = v.plan_id
        WHERE v.plan_id = ? AND p.active_version_id = v.id`,
      [plan.planId],
    );
    expect(JSON.parse(activeAfterStale.rows[0]?.phases_json ?? '[]')).not.toEqual(phases);
    const planAfterStale = await harness.db.query<{ revision: number }>(
      'SELECT revision FROM plans WHERE id = ?',
      [plan.planId],
    );
    expect(Number(planAfterStale.rows[0]?.revision)).toBe(revision);

    await setPhases(deps, plan.planId, phases, revision);
    const activeAfter = await harness.db.query<{ phases_json: string }>(
      `SELECT v.phases_json
         FROM itinerary_versions v
         JOIN plans p ON p.id = v.plan_id
        WHERE v.plan_id = ? AND p.active_version_id = v.id`,
      [plan.planId],
    );
    expect(JSON.parse(activeAfter.rows[0]?.phases_json ?? '[]')).toEqual(phases);
    const planAfter = await harness.db.query<{ revision: number }>(
      'SELECT revision FROM plans WHERE id = ?',
      [plan.planId],
    );
    expect(Number(planAfter.rows[0]?.revision)).toBe(revision + 1);
  });

  it('并发接受一次性邀请：仅一人成功，另一个 409，成员只新增一位', async () => {
    const plan = await createPlan(harness, ownerToken, '一次性邀请');
    const userA = await registerUser(harness, 'race-a@example.com', 'password-123', '甲');
    const userB = await registerUser(harness, 'race-b@example.com', 'password-123', '乙');
    const invitation = await harness
      .request()
      .post(`/api/plans/${plan.planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant', max_uses: 1 });
    expect(invitation.status).toBe(201);
    const token = String(invitation.body['token']);
    const responses = await Promise.all([
      harness
        .request()
        .post(`/api/invitations/${token}/accept`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ display_name: '甲' }),
      harness
        .request()
        .post(`/api/invitations/${token}/accept`)
        .set('Authorization', `Bearer ${userB.token}`)
        .send({ display_name: '乙' }),
    ]);
    expect(responses.map((item) => item.status).sort((a, b) => a - b)).toEqual([200, 409]);
    const members = await harness.db.query<{ count: number }>(
      `SELECT COUNT(*) AS count
         FROM plan_members m
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? AND a.user_id IS NOT NULL`,
      [plan.planId],
    );
    expect(Number(members.rows[0]?.count)).toBe(2);
    const inv = await harness.db.query<{ use_count: number }>(
      'SELECT use_count FROM invitations WHERE id = ?',
      [String(invitation.body['id'])],
    );
    expect(Number(inv.rows[0]?.use_count)).toBe(1);
  });

  it('同一用户并发接受同一邀请：仅成功一次、只建一名成员、使用次数只加一', async () => {
    const plan = await createPlan(harness, ownerToken, '重复接受');
    const user = await registerUser(harness, 'race-dup@example.com', 'password-123', '重复者');
    const invitation = await harness
      .request()
      .post(`/api/plans/${plan.planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant', max_uses: 5 });
    expect(invitation.status).toBe(201);
    const token = String(invitation.body['token']);
    const twice = () =>
      harness
        .request()
        .post(`/api/invitations/${token}/accept`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ display_name: '重复者' });
    const responses = await Promise.all([twice(), twice()]);
    expect(responses.map((item) => item.status).sort((a, b) => a - b)).toEqual([200, 409]);
    const rows = await harness.db.query<{ count: number }>(
      `SELECT COUNT(*) AS count
         FROM plan_members m
         JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? AND a.user_id = ?`,
      [plan.planId, user.userId],
    );
    expect(Number(rows.rows[0]?.count)).toBe(1);
    const inv = await harness.db.query<{ use_count: number }>(
      'SELECT use_count FROM invitations WHERE id = ?',
      [String(invitation.body['id'])],
    );
    expect(Number(inv.rows[0]?.use_count)).toBe(1);
  });

  it('不同用户并发接受多次邀请：成员 seq 不重复', async () => {
    const plan = await createPlan(harness, ownerToken, '并发加入');
    const userA = await registerUser(harness, 'race-seq-a@example.com', 'password-123', '甲');
    const userB = await registerUser(harness, 'race-seq-b@example.com', 'password-123', '乙');
    const invitation = await harness
      .request()
      .post(`/api/plans/${plan.planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant', max_uses: 5 });
    const token = String(invitation.body['token']);
    const responses = await Promise.all([
      harness
        .request()
        .post(`/api/invitations/${token}/accept`)
        .set('Authorization', `Bearer ${userA.token}`)
        .send({ display_name: '甲' }),
      harness
        .request()
        .post(`/api/invitations/${token}/accept`)
        .set('Authorization', `Bearer ${userB.token}`)
        .send({ display_name: '乙' }),
    ]);
    expect(responses.map((item) => item.status)).toEqual([200, 200]);
    const rows = await harness.db.query<{ seq: number }>(
      'SELECT seq FROM plan_members WHERE plan_id = ? ORDER BY seq',
      [plan.planId],
    );
    const seqs = rows.rows.map((row) => Number(row.seq));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toHaveLength(3);
  });

  it('票据保存：读取账单后 revision 被并发推进 → 事务回滚、票据行不落库、已写文件被清理', async () => {
    const plan = await createPlan(harness, ownerToken, '票据并发');
    const expense = await harness
      .request()
      .post(`/api/plans/${plan.planId}/expenses`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        occurred_on: '2027-04-01',
        category: '餐饮',
        payment_method: '现金',
        payer_id: plan.ownerMemberId,
        amount: 1500,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [plan.ownerMemberId],
      });
    expect(expense.status).toBe(201);
    const expenseId = String(expense.body['id']);

    const uploadDir = join(harness.dir, 'uploads');
    mkdirSync(uploadDir, { recursive: true });
    const filePath = join(uploadDir, 'race-receipt.png');
    writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // 包装 tx.query：在读取账单 revision 后立刻在同一事务里推进 revision，模拟并发修改。
    const racingDb: Database = {
      ...harness.db,
      transaction: async (fn, options) =>
        harness.db.transaction(async (tx) => {
          const racingTx = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === 'query') {
                return async (sql: string, params?: readonly unknown[]) => {
                  const result = await target.query(sql, params as never);
                  if (sql.includes('SELECT receipts_json, revision FROM expenses')) {
                    await target.exec(
                      'UPDATE expenses SET revision = revision + 1, updated_at = ? WHERE plan_id = ? AND id = ?',
                      ['2099-01-01T00:00:00.000Z', plan.planId, expenseId],
                    );
                  }
                  return result;
                };
              }
              const value = Reflect.get(target, prop, receiver) as unknown;
              return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
            },
          });
          // 保持事务上下文指向真实 tx：内部仓储走根句柄时由 ALS 路由到该真实 tx。
          return fn(racingTx);
        }, options),
    };

    const deps = {
      db: racingDb,
      receipts: new ReceiptRepository(harness.db),
      members: new MemberRepository(harness.db),
      dataDir: harness.dir,
      logger,
    };
    await expect(
      saveReceipts(deps, plan.planId, plan.ownerMemberId, [
        { originalname: 'race.png', mimetype: 'image/png', size: 8, path: filePath },
      ], expenseId),
    ).rejects.toMatchObject({ status: 409 });

    expect(existsSync(filePath)).toBe(false);
    const expenseAfter = await harness.db.query<{ revision: number; receipts_json: string | null }>(
      'SELECT revision, receipts_json FROM expenses WHERE id = ?',
      [expenseId],
    );
    expect(Number(expenseAfter.rows[0]?.revision)).toBe(0);
    expect(JSON.parse(expenseAfter.rows[0]?.receipts_json ?? '[]')).toEqual([]);
    const receiptRows = await harness.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM receipts WHERE expense_id = ?',
      [expenseId],
    );
    expect(Number(receiptRows.rows[0]?.count)).toBe(0);
  });
});
