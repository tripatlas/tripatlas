/**
 * 计划接口的传输层字段映射。
 * ---------------------------------------------------------------
 * 服务端 schema 是 `.strict`，用本地 DTO 直接 POST 会 400（且旧实现吞掉了错误，
 * 计划只留在本机，平台管理看不到）。这里钉死两套字段的换算规则。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';

import { avgOf } from '@tripatlas/core/money';
import { fromPlanWire, toPlanWireBody } from '../src/services/http/plans';
import { listPlans } from '../src/services/http/onlineApi';
import { persistSession } from './support/data/session';
import { fakeServer } from './support/fakeServer';
import type { PlanForm } from '@tripatlas/ui/online';

describe('计划传输层映射', () => {
  it('创建载荷把本地字段改成服务端契约字段，预算从元换成整数分', () => {
    const form: PlanForm = {
      title: '五一婺源三日',
      origin: '杭州',
      destinations: ['婺源'],
      date_from: '2031-05-01',
      date_to: '2031-05-03',
      travelers: 3,
      budget_min: 3000,
      budget_max: 5000,
      preferences: ['赏花', '慢节奏'],
      accommodation_standard: '舒适',
      member_roles: ['司机'],
      notes: '不赶路',
    };

    const body = toPlanWireBody(form);
    expect(body).toEqual({
      name: '五一婺源三日',
      origin: '杭州',
      destinations: ['婺源'],
      start_date: '2031-05-01',
      end_date: '2031-05-03',
      headcount: 3,
      notes: '不赶路',
      preferences: {
        tags: ['赏花', '慢节奏'],
        accommodation_standard: '舒适',
        member_roles: ['司机'],
      },
      budget_low_cents: 300000,
      budget_high_cents: 500000,
    });
    expect(body).not.toHaveProperty('title');
    expect(body).not.toHaveProperty('date_from');
    expect(body).not.toHaveProperty('travelers');
  });

  it('显式清空日期和预算时把 null 写入载荷，而不是省略字段', () => {
    const body = toPlanWireBody({
      date_from: '',
      date_to: '',
      budget_min: undefined,
      budget_max: undefined,
    });
    expect(body['start_date']).toBeNull();
    expect(body['end_date']).toBeNull();
    expect(body['budget_low_cents']).toBeNull();
    expect(body['budget_high_cents']).toBeNull();
  });

  it('服务端计划视图能还原成本地 DTO（名称 / 日期 / 人数 / 预算）', () => {
    const plan = fromPlanWire(
      {
        id: 'plan-1',
        name: '五一婺源三日',
        origin: '杭州',
        destinations: ['婺源'],
        start_date: '2031-05-01',
        end_date: '2031-05-03',
        headcount: 3,
        budget_low_cents: 300000,
        budget_high_cents: 500000,
        preferences: {
          tags: ['赏花'],
          accommodation_standard: '舒适',
          member_roles: ['司机'],
        },
        notes: '不赶路',
        created_at: '2031-04-01T00:00:00.000Z',
        updated_at: '2031-04-02T00:00:00.000Z',
        deleted_at: null,
      },
      'user-1',
    );

    expect(plan).toMatchObject({
      id: 'plan-1',
      title: '五一婺源三日',
      date_from: '2031-05-01',
      date_to: '2031-05-03',
      travelers: 3,
      budget_min: 3000,
      budget_max: 5000,
      preferences: ['赏花'],
      accommodation_standard: '舒适',
      member_roles: ['司机'],
      owner_user_id: 'user-1',
    });
  });
});

/**
 * 摘要新字段的**口径**必须钉死：
 * - `budget_estimate_yuan` = 团队合计均价 `avgOf(Σlow, Σhigh)`，**不再除人数**
 * （与服务端 `summarizeEstimateYuan` 同口径；
 * 人数只影响 `per_person`，不影响 `avg`）；
 * - `expense_total_cents` 原样映射（分）。
 */
describe('摘要：budget_estimate_yuan 与 expense_total_cents 口径', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('budget_estimate_yuan = avgOf(Σlow, Σhigh)（不除人数），expense_total_cents 原样', async () => {
    const { token, user } = fakeServer.loginAs('owner@example.com');
    persistSession({ token, user });

    // 两笔预算项：Σlow = 500 + 1000 = 1500，Σhigh = 1200 + 2000 = 3200。
    // headcount=2 仅用于证明「不会被再除一次人数」。
    const budget_items = [
      { day_no: 1, category: '交通', item: '城际交通', low: 500, high: 1200 },
      { day_no: 2, category: '住宿', item: '客栈', low: 1000, high: 2000 },
    ];
    fakeServer.seed({
      plans: [
        {
          id: 'plan_wire',
          owner_user_id: user.id,
          name: '口径样例',
          origin: '杭州',
          destinations: ['婺源'],
          headcount: 2,
          preferences: { tags: [] },
          revision: 1,
          status: 'active',
          created_at: '2031-01-01T00:00:00.000Z',
          updated_at: '2031-01-01T00:00:00.000Z',
        },
      ],
      versions: [
        {
          id: 'iv_wire',
          plan_id: 'plan_wire',
          version_no: 1,
          source: 'import',
          fingerprint: 'fp1',
          contract_version: '2.0',
          renderer_version: '1.5',
          is_active: true,
          created_at: '2031-01-01T00:00:00.000Z',
          data: { budget_items } as unknown as Record<string, unknown>,
          phases: [],
        },
      ],
      expenses: [
        {
          id: 'exp_wire',
          plan_id: 'plan_wire',
          occurred_on: '2031-05-01',
          phase_auto: true,
          category: '餐饮',
          payment_method: '现金',
          payer_id: 'mem_x',
          amount: 12345,
          amount_cny: 12345,
          currency: 'CNY',
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: ['mem_x'],
          shares: { mem_x: 12345 },
          receipts: [],
          revision: 1,
          created_at: '2031-01-01T00:00:00.000Z',
          updated_at: '2031-01-01T00:00:00.000Z',
        },
      ],
    });

    const list = await listPlans();
    const summary = list.find((p) => p.id === 'plan_wire');
    expect(summary).toBeDefined();
    // 团队合计均价 = avgOf(1500, 3200) = 2350（不是 2350/2=1175）。
    expect(summary?.budget_estimate_yuan).toBe(avgOf(1500, 3200));
    expect(summary?.budget_estimate_yuan).toBe(2350);
    expect(summary?.expense_total_cents).toBe(12345);
  });
});
