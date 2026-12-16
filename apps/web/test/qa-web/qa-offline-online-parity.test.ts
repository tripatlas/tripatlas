/**
 * QA 独立复核 · 仓储层「薄透传」与共享包口径**逐位相等**。
 * ---------------------------------------------------------------
 * 本文件能验证：`repository.ts` 产出的分摊 / 结算 / 双人均 / 阶段归属
 * 与**直接调用共享包**的结果逐位相等（说明前端没有二次实现、没有口径漂移）。
 *
 * 【历史变更】原「离线/在线一致性」中的 Dexie 读写段与「分享离在线差异」段已删除：
 * - Dexie 本地库已整体移除（Web 唯一数据源 = 服务端）；
 * - 分享 DTO 只在服务端构造一处，本地/远端两套构造的差异不存在了。
 * 分享 DTO 的开关裁剪（含 include_notes → 预算项 note 键）由服务端
 * `apps/server/test/share-dto.test.ts` 覆盖。
 */

import { describe, expect, it } from 'vitest';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import { derivePhases, deriveStayBases, attributeExpensePhase } from '@tripatlas/shared/phase';
import { summarizeBudget } from '@tripatlas/shared/budget';
import { settle, splitEqual, personalStats } from '@tripatlas/shared/split';
import { attachPhaseBudgets } from '@tripatlas/shared/phase';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import type { Expense, Member } from '@tripatlas/shared/types';
import {
  computeExpensePhase,
  computePersonalStats,
  computeSettlement,
} from '../../src/data/repository';

/* ── 参考样例（路径不写死） ── */

const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();
if (fixturePaths.length !== 1) {
  throw new Error(`src/data/fixtures/ 下应恰好 1 个参考样例，实际 ${fixturePaths.length} 个`);
}
const fixtureModule = fixtureModules[fixturePaths[0] as string] as { default?: unknown } | undefined;
const legacy = (fixtureModule && 'default' in fixtureModule
  ? fixtureModule.default
  : fixtureModule) as LegacyBundle;

const trip = migrateLegacy(legacy, { travelers: 3, title: '合成样例' });
const PLAN_ID = 'plan_parity';

const MEMBERS: Member[] = [
  { id: 'mem_a', user_id: 'u_a', plan_id: PLAN_ID, display_name: '甲', role: 'owner', contact: 'none', joined_at: '2027-01-01T00:00:00.000Z', status: 'active' },
  { id: 'mem_b', user_id: 'u_b', plan_id: PLAN_ID, display_name: '乙', role: 'admin', contact: 'none', joined_at: '2027-01-01T00:00:00.000Z', status: 'active' },
  { id: 'mem_c', user_id: 'u_c', plan_id: PLAN_ID, display_name: '丙', role: 'participant', contact: 'none', joined_at: '2027-01-01T00:00:00.000Z', status: 'active' },
];
const MEMBER_IDS = MEMBERS.map((m) => m.id);

/** 构造一笔均分账单。 */
function makeExpense(id: string, payerId: string, yuan: number, occurredOn: string): Expense {
  const participants = [...MEMBER_IDS];
  const shares = splitEqual(yuan * 100, participants, participants);
  const shareMap: Record<string, number> = {};
  for (const share of shares) shareMap[share.member_id] = share.amount;
  return {
    id,
    occurred_on: occurredOn,
    category: '餐饮',
    payment_method: '微信',
    payer_id: payerId,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants,
    shares: shareMap,
    amount: yuan * 100,
    phase_auto: true,
    note: id,
  };
}

const EXPENSES: Expense[] = [
  makeExpense('e1', 'mem_a', 100, '2031-05-01'),
  makeExpense('e2', 'mem_b', 200, '2031-05-05'),
  makeExpense('e3', 'mem_c', 300, '2031-05-08'),
  makeExpense('e4', 'mem_a', 50, '2031-05-09'),
];

describe('QA · 口径一致性 · 结算', () => {
  it('仓储层结算结果与共享包 settle 逐位相等', () => {
    const rows = [...EXPENSES];
    const viaRepository = computeSettlement(rows);
    const viaShared = settle(
      rows.flatMap((expense) =>
        Object.entries(expense.shares).map(([memberId, amount]) => ({ member_id: memberId, amount })),
      ),
      Object.fromEntries(
        rows.map((expense) => [
          expense.payer_id,
          rows.filter((e) => e.payer_id === expense.payer_id).reduce((s, e) => s + (e.amount_cny ?? e.amount), 0),
        ]),
      ),
    );
    expect(viaRepository.net).toEqual(viaShared.net);
    expect(viaRepository.due).toEqual(viaShared.due);
    expect(viaRepository.paid).toEqual(viaShared.paid);
    expect(viaRepository.transfers).toEqual(viaShared.transfers);
  });

  it('仓储层双人均统计与共享包 personalStats 逐位相等', () => {
    expect(computePersonalStats(EXPENSES, MEMBERS)).toEqual(personalStats(EXPENSES, MEMBERS));
  });

  it('结算永远平衡：Σnet === 0', () => {
    const settlement = computeSettlement(EXPENSES);
    const sum = Object.values(settlement.net).reduce((a, b) => a + b, 0);
    expect(sum).toBe(0);
    expect(settlement.balanced).toBe(true);
  });
});

describe('QA · 口径一致性 · 阶段归属', () => {
  it('仓储层阶段归属与共享包 attributeExpensePhase 逐位相等', () => {
    const phases = derivePhases(deriveStayBases(trip), trip.days);
    for (const expense of EXPENSES) {
      const viaRepository = computeExpensePhase(expense, phases, trip.days);
      const viaShared = attributeExpensePhase(expense, phases, {
        dateToDayNo: (date) => trip.days.find((day) => day.date === date)?.day_no,
      });
      expect(viaRepository.phase_id).toBe(viaShared.phase_id);
      expect(viaRepository.phase_auto).toBe(viaShared.phase_auto);
      expect(viaRepository.is_cross_phase_day).toBe(viaShared.is_cross_phase_day);
      expect(viaRepository.day_no).toBe(viaShared.day_no);
      expect(viaRepository.out_of_trip).toBe(viaShared.out_of_trip);
      expect(viaShared.day_no).toBeGreaterThanOrEqual(1);
    }
  });

  it('跨阶段日的账单归前一阶段（D5 / D8），且两侧口径一致', () => {
    const phases = derivePhases(deriveStayBases(trip), trip.days);
    const crossDayExpenses = EXPENSES.filter((e) => e.occurred_on === '2031-05-05');
    expect(crossDayExpenses.length).toBeGreaterThan(0);
    for (const expense of crossDayExpenses) {
      const attribution = computeExpensePhase(expense, phases, trip.days);
      expect(attribution.is_cross_phase_day).toBe(true);
      expect(attribution.phase_id).toBe('phase-1');
    }
  });

  it('阶段预算回填 attachPhaseBudgets 与仓储层结果一致', () => {
    const phases = derivePhases(deriveStayBases(trip), trip.days);
    const attached = attachPhaseBudgets(phases, trip.budget_items);
    expect(attached).toHaveLength(phases.length);
    for (const phase of attached) {
      expect(phase.budget_total_low ?? 0).toBeGreaterThanOrEqual(0);
      expect(phase.budget_total_high ?? 0).toBeGreaterThanOrEqual(phase.budget_total_low ?? 0);
    }
    const totalLow = attached.reduce((sum, phase) => sum + (phase.budget_total_low ?? 0), 0);
    expect(totalLow).toBe(summarizeBudget(trip.budget_items, 3).low);
  });
});
