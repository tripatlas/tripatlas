import { summarizeBudget } from '../budget/index.js';
import { resolveExpenseAttribution } from '../live/index.js';
import { yuanToCents } from '../money/index.js';
import { attributeExpensePhase, buildDateToDayResolver, findPhaseForDay } from '../phase/index.js';
import type { BudgetItem, Expense, Phase, TripData } from '../types/index.js';
import { buildCostActualsForTrip, type ActualsMember } from './costActuals.js';
import type { CostActuals } from './content.js';

export interface ReviewAmounts {
  bills: Expense[];
  /** 按原币分开合计，不以外币原值或缺省汇率代替人民币。 */
  totals: { currency: string; cents: number }[];
  budget: number | null;
  difference: number | null;
  reason: string | null;
}

export interface BudgetReviewGroup extends ReviewAmounts {
  phase: Phase | null;
  items: (ReviewAmounts & { item: BudgetItem })[];
}

function amounts(items: BudgetItem[], bills: Expense[], travelers: number, reason: string | null): ReviewAmounts {
  const sums = new Map<string, number>();
  for (const bill of bills) {
    sums.set(bill.currency, (sums.get(bill.currency) ?? 0) + bill.amount);
  }
  const totals = Array.from(sums, ([currency, cents]) => ({ currency, cents }));
  const budget = items.length ? yuanToCents(summarizeBudget(items, travelers).avg) : null;
  const paid = sums.get('CNY');
  const difference = !reason && budget !== null && paid !== undefined && totals.length === 1
    ? paid - budget : null;
  return { bills, totals, budget, difference, reason };
}

/** 付款人被清空的记录可能仅含当前成员的份额，不能纳入团队复盘。 */
export function buildBudgetReview(
  data: TripData, phases: readonly Phase[], expenses: readonly Expense[],
): { groups: BudgetReviewGroup[]; unlinked: ReviewAmounts } | null {
  if (expenses.some(bill => !bill.payer_id?.trim() || !Number.isSafeInteger(bill.amount) || !bill.currency)) return null;
  const { travelers } = data.meta;
  const dayOf = buildDateToDayResolver(data.days);
  const byItem = new Map<BudgetItem, Expense[]>();
  const unlinked: Expense[] = [];
  for (const expense of expenses) {
    const { budgetItem } = resolveExpenseAttribution(data.budget_items, expense);
    if (!budgetItem) unlinked.push(expense);
    else {
      const bills = byItem.get(budgetItem) ?? [];
      bills.push(expense);
      byItem.set(budgetItem, bills);
    }
  }
  const buckets = new Map<Phase | null, BudgetItem[]>(phases.map(phase => [phase, []]));
  for (const item of data.budget_items) {
    const phase = findPhaseForDay(phases, item.day_no).phase ?? null;
    const rows = buckets.get(phase) ?? [];
    rows.push(item);
    buckets.set(phase, rows);
  }
  const groups = Array.from(buckets, ([phase, rows]): BudgetReviewGroup => {
    const items = rows.map(item => {
      const bills = byItem.get(item) ?? [];
      const mismatch = bills.some(bill => {
        const day = dayOf(bill.occurred_on);
        const attribution = attributeExpensePhase(bill, phases, { dateToDayNo: dayOf });
        return day !== item.day_no || attribution.phase_id !== phase?.id ||
          (bill.unit_basis === 'per_person' && (bill.quantity ?? bill.participants.length) !== travelers) ||
          (bill.split_mode === 'exclude_all' && travelers > 1);
      });
      const reason = !bills.length ? '尚无关联账单'
        : bills.some(bill => bill.currency !== 'CNY') ? '币种不同'
        : mismatch ? '日期、阶段或人数不同' : null;
      return { item, ...amounts([item], bills, travelers, reason) };
    });
    const reason = !items.length ? null : !items.some(row => row.bills.length) ? '尚无关联账单'
      : items.some(row => !row.bills.length) ? '部分项目没有关联账单'
      : items.some(row => row.difference === null) ? '范围或币种不同' : null;
    return { phase, items, ...amounts(rows, items.flatMap(row => row.bills), travelers, reason) };
  });
  return { groups, unlinked: amounts([], unlinked, travelers, null) };
}

/** 旧明细只支持人民币；外币由复盘分币种展示。未核对冲突时不出差额。 */
export function reviewCostActuals(
  data: TripData, phases: readonly Phase[], expenses: readonly Expense[],
  members: readonly ActualsMember[], verified: boolean,
): CostActuals | null {
  if (expenses.some(bill => bill.currency !== 'CNY')) return null;
  const review = buildBudgetReview(data, phases, expenses);
  if (!review) return null;
  const actuals = buildCostActualsForTrip(data, expenses, members);
  if (!actuals) return null;
  actuals.comparableItemIds = verified ? review.groups.flatMap(group =>
    group.items.filter(row => row.difference !== null).map(row => row.item.id)) : [];
  return actuals;
}
