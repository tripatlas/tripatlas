/**
 * 费用面板逐笔账单的数据准备（**宿主侧**唯一实现）。
 * ---------------------------------------------------------------
 * 【数据边界】
 * 预算估算 `BudgetItem`（元，行程域，进 TripData / 导出 / 分享）与实际支出
 * `Expense`（分，记账域，不进 TripData / 不进分享 DTO）是两个隔离域，
 * **永不相加、永不加权平均**。账单内嵌进预算明细行；未关联预算项的归入当天「当天其他记账」。
 *
 * 【为什么由宿主准备、渲染器只做机制】
 * 渲染器只消费 TripData，拿不到账单；导出 HTML / 分享页的宿主也拿不到账单。
 * 因此数据走「宿主注入逐笔描述符 + 渲染器统一渲染」：导出 / 分享不注入，产物里连字样都不出现。
 *
 * 【金额单位】账单是「分」，全程保持整数分；展示交给渲染器的 `formatCents`。
 */
import { normalizeCostCategory } from '@tripatlas/shared/constants';
import { splitExpenseNote } from '@tripatlas/shared/live';
import type { CostActualEntry, CostActuals } from '@tripatlas/shared/renderer';
import type { Expense } from '@tripatlas/shared/types';

/** 区块标题。**必须**带「记账」二字，避免被读成预算。 */
export const ACTUAL_SECTION_HEADER = '实际记账';

/** 区块下的口径说明。 */
export const ACTUAL_SECTION_NOTE =
  '实际记账 = 已记账单金额，与预算估算分开统计、不相加；未关联预算项的账单归入当天「当天其他记账」。';

/** 成员显示名解析所需的最小字段。 */
export interface ActualsMember {
  id: string;
  display_name: string;
}

/** 取一条账单的整数分金额（脏数据按 0 计，不产生浮点中间值）。 */
function amountCents(expense: Expense): number {
  const value = expense.amount;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

/** 账单 → 逐笔描述符（不含 day_no，日期对齐交给 `buildCostActualsForTrip`）。 */
function toEntry(expense: Expense, memberName?: (id: string) => string | undefined): CostActualEntry {
  const split = splitExpenseNote(expense.note);
  const nodeKey =
    typeof expense.node_key === 'string' && expense.node_key !== ''
      ? expense.node_key
      : split.nodeKey;
  const date = typeof expense.occurred_on === 'string' && expense.occurred_on !== ''
    ? expense.occurred_on
    : undefined;
  const budgetItemId =
    typeof expense.budget_item_id === 'string' && expense.budget_item_id !== ''
      ? expense.budget_item_id
      : undefined;
  const payerName = memberName ? memberName(expense.payer_id) : undefined;
  const entry: CostActualEntry = {
    category: normalizeCostCategory(expense.category),
    amount: amountCents(expense),
    note: split.text,
  };
  if (date) entry.date = date;
  if (payerName) entry.paid_by = payerName;
  if (budgetItemId) entry.budget_item_id = budgetItemId;
  if (nodeKey) entry.node_key = nodeKey;
  return entry;
}

/**
 * 把账单集合整理成渲染器要的描述符（未按行程日对齐，`day_no` 缺省）。
 *
 * @param expenses 服务端按角色裁剪后的账单集合
 * @param members 成员列表（用于把付款人 id 解析为显示名）
 * @returns 描述符；`null` 表示「本宿主不提供实际数据」（未加载完 / 读取失败 / 无权读取）
 */
export function buildCostActuals(
  expenses: readonly Expense[] | null | undefined,
  members?: readonly ActualsMember[],
): CostActuals | null {
  if (!expenses) return null;
  const nameById = new Map<string, string>();
  for (const member of members ?? []) nameById.set(member.id, member.display_name);
  const lookup = (id: string): string | undefined => nameById.get(id);
  return {
    header: ACTUAL_SECTION_HEADER,
    note: ACTUAL_SECTION_NOTE,
    entries: expenses.map((expense) => toEntry(expense, lookup)),
  };
}

/**
 * 在 `buildCostActuals` 基础上把账单日期对齐到行程日（`day_no`）。
 *
 * 对不上行程区间的账单不强行归日（渲染器把它们放进「其他日期记账」并保留原日期）。
 *
 * @param data 行程数据（提供 day_no ↔ date）
 * @param expenses 账单集合
 * @param members 成员列表
 * @returns 描述符；`null` = 不提供实际数据
 */
export function buildCostActualsForTrip(
  data: { days: ReadonlyArray<{ day_no: number; date?: string }> } | null | undefined,
  expenses: readonly Expense[] | null | undefined,
  members?: readonly ActualsMember[],
): CostActuals | null {
  const base = buildCostActuals(expenses, members);
  if (!base) return null;
  const dayNoByDate: Record<string, number> = {};
  for (const day of data?.days ?? []) {
    if (day.date) dayNoByDate[day.date] = day.day_no;
  }
  return {
    ...base,
    entries: base.entries.map((entry) => {
      if (!entry.date) return entry;
      const dayNo = dayNoByDate[entry.date];
      if (dayNo === undefined) return entry;
      return { ...entry, day_no: dayNo };
    }),
  };
}
