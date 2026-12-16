/**
 * 分摊与结算引擎（纯函数，无 UI / 无 DOM 依赖）。
 * ---------------------------------------------------------------
 * 【核心口径】
 * 1. **Σ 份额 === 总额**（单位：分）：任何分摊方式的输出都必须满足该恒等式。
 * 2. **余数确定性**：除不尽时按成员列表的**固定顺序**依次 +1 分，
 * 同样的输入永远得到同样的分配（可复现、可对账）。
 * 3. **结算最少转账**：按平台仓根 README 的「核心口径」章节（结算算法口径）给出的贪心净额抵消，先把每个人算成净额，
 * 再用"债权人首位 ↔ 债务人首位"配对，转账额取两者剩余额较小者。
 * 4. **双人均口径**：团队人均（团队总额 ÷ N）与分摊口径人均（Σ 每人份额 ÷ N）
 * 是两个不同的值，有排除成员时二者不等，两个值都必须能算出来。
 */

import type { Expense, Member, Settlement, SettlementTransfer } from '../types/index.js';
import { assertIntegerAmount, perPerson, ratioShares } from '../money/index.js';

/** 一份份额（成员 id → 该人份额，单位：分）。 */
export interface Share {
  /** 成员 id。 */
  member_id: string;
  /** 份额金额，单位：分。 */
  amount: number;
}

/** 归一化成员顺序：优先使用 `order`，其次使用传入数组本身的顺序。 */
function resolveOrder(
  memberIds: readonly string[],
  order?: readonly string[],
): string[] {
  if (!order || order.length === 0) return [...memberIds];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const id of order) {
    if (memberIds.includes(id) && !seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  }
  // order 未覆盖的成员按传入顺序追加在后面，保证不漏人。
  for (const id of memberIds) {
    if (!seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  }
  return resolved;
}

/**
 * 把 `base + 余数` 分配到成员上：余数按固定顺序依次 +1 分。
 * @internal
 */
function distributeWithRemainder(
  ordered: readonly string[],
  base: number,
  remainder: number,
): Share[] {
  return ordered.map((memberId, index) => ({
    member_id: memberId,
    amount: base + (index < remainder ? 1 : 0),
  }));
}

/**
 * 均分：`splitEqual(total, memberIds, order)`。
 *
 * 除不尽时按固定顺序 +1 分：
 * - `splitEqual(100, ['a','b','c'])` → `34 / 33 / 33`
 * - `splitEqual(100, ['a','b','c','d','e','f'])` → `17 / 17 / 17 / 17 / 16 / 16`
 *
 * @param total 待分摊总额（分）
 * @param memberIds 参与成员（顺序即默认的余数分配顺序）
 * @param order 可选的固定顺序（用于保证跨次调用可复现）
 */
export function splitEqual(
  total: number,
  memberIds: readonly string[],
  order?: readonly string[],
): Share[] {
  assertIntegerAmount(total, 'total');
  const ordered = resolveOrder(memberIds, order);
  if (ordered.length === 0) return [];
  const base = Math.floor(total / ordered.length);
  const remainder = total - base * ordered.length;
  return distributeWithRemainder(ordered, base, remainder);
}

/**
 * 分摊错误码：`by_amount` 的指定额之和与总额不一致（分摊算法）。
 */
export const SPLIT_SUM_MISMATCH = 'SPLIT_SUM_MISMATCH';

/**
 * `by_amount` 指定额之和 ≠ 总额时抛出的错误。
 *
 * 分摊算法 原文：`by_amount`（**指定每人金额，总额须等于账单金额，否则报错**）。
 * 因此这里**不做任何比例化改写** —— 那会把 `by_amount` 悄悄变成 `by_ratio`，
 * 掩盖数据矛盾。只接受"总额 == 各人指定额之和"这一种情形。
 */
export class SplitSumMismatchError extends Error {
  /** 错误码。 */
  readonly code = SPLIT_SUM_MISMATCH;

  constructor(
    /** 期望总额（分）。 */
    readonly expected: number,
    /** 指定额之和（分）。 */
    readonly actual: number,
  ) {
    super(`${SPLIT_SUM_MISMATCH}: 指定金额之和 ${actual} 与总额 ${expected} 不一致`);
    this.name = 'SplitSumMismatchError';
  }
}

/**
 * 按指定金额分摊（`by_amount`）。
 *
 * **总额必须等于各人指定金额之和**，否则抛 `SplitSumMismatchError`（错误码
 * `SPLIT_SUM_MISMATCH`）。这是 分摊算法 的硬要求：调用方给的每人金额就是最终份额，
 * 不允许引擎按比例改写（那会掩盖"账单金额与分摊明细对不上"这类数据矛盾）。
 *
 * @param total 待分摊总额（分）
 * @param amounts 成员 id → 该成员应承担的金额（分）
 * @param order 可选的固定顺序（只影响输出顺序，不影响金额）
 */
export function splitByAmount(
  total: number,
  amounts: Record<string, number>,
  order?: readonly string[],
): Share[] {
  assertIntegerAmount(total, 'total');
  const ids = Object.keys(amounts);
  const ordered = resolveOrder(ids, order);
  if (ordered.length === 0) return [];

  const shares: Share[] = [];
  let sum = 0;
  for (const memberId of ordered) {
    const amount = amounts[memberId] ?? 0;
    assertIntegerAmount(amount, `amounts.${memberId}`);
    if (amount < 0) throw new Error(`份额不允许为负：${memberId} = ${amount}`);
    shares.push({ member_id: memberId, amount });
    sum += amount;
  }
  if (sum !== total) {
    throw new SplitSumMismatchError(total, sum);
  }
  return shares;
}

/**
 * 按比例分摊（比例可以是百分比，如 30 表示 30%）。
 * 余数按固定顺序依次 +1 分，保证 Σ 份额 === 总额。
 */
export function splitByRatio(
  total: number,
  ratios: Record<string, number>,
  order?: readonly string[],
): Share[] {
  assertIntegerAmount(total, 'total');
  const ids = Object.keys(ratios);
  const ordered = resolveOrder(ids, order);
  const shares = ratioShares(total, ratios, ordered);
  return ordered.map((memberId) => ({ member_id: memberId, amount: shares[memberId] ?? 0 }));
}

/**
 * 排除成员后均分：被排除的成员份额为 0，剩余成员均分总额。
 *
 * @param total 待分摊总额（分）
 * @param memberIds 全体成员
 * @param excluded 被排除的成员 id
 * @param order 可选的固定顺序
 */
export function splitExcludeAll(
  total: number,
  memberIds: readonly string[],
  excluded: readonly string[],
  order?: readonly string[],
): Share[] {
  assertIntegerAmount(total, 'total');
  const excludedSet = new Set(excluded);
  const participants = resolveOrder(memberIds, order).filter((id) => !excludedSet.has(id));
  const participantsShares = splitEqual(total, participants, participants);
  const shares = new Map<string, number>();
  for (const id of memberIds) shares.set(id, 0);
  for (const share of participantsShares) shares.set(share.member_id, share.amount);
  return [...shares.entries()].map(([member_id, amount]) => ({ member_id, amount }));
}

/**
 * 份额合计（自检用）。
 */
export function sumShares(shares: readonly Share[]): number {
  return shares.reduce((acc, share) => acc + share.amount, 0);
}

/**
 * 结算：算出最少转账笔数（平台仓根 README 的「核心口径」章节（结算算法口径））。
 *
 * 步骤：
 * 1. 应付 `due(m)` = Σ 其份额；
 * 2. 已付 `paid(m)` = Σ 其作为付款人的账单总额（由调用方以 `payers` 传入）；
 * 3. 净额 `net(m)` = paid − due（> 0 应收，< 0 应付，= 0 已结清）；
 * 4. 自检 `Σ net = 0`；
 * 5. 债权人与债务人各自按金额绝对值降序，首位配对，转账额取较小剩余额。
 *
 * @param shares 全体份额（每人可有多条，取求和）
 * @param payers 成员 id → 已付金额（分）
 */
export function settle(
  shares: readonly Share[],
  payers: Record<string, number>,
): Settlement {
  const due: Record<string, number> = {};
  const paid: Record<string, number> = {};
  const net: Record<string, number> = {};

  for (const share of shares) {
    due[share.member_id] = (due[share.member_id] ?? 0) + share.amount;
  }
  for (const [memberId, amount] of Object.entries(payers)) {
    paid[memberId] = (paid[memberId] ?? 0) + amount;
  }

  /**
   * 【个人私有支出不进入团队结算】（分摊算法「不分摊」/ 平台仓根 README 的「回归基线」章节的「个人私有支出两侧都不计入」条目）
   *
   * 判定依据是**成员是否出现在分摊快照里**：
   * - 出现在快照里、但总份额为 0 → 说明他被**排除**在这笔支出之外
   * （分摊算法 的 `exclude_all` / 排除成员）。他为此付出的钱属于**个人私有支出**，
   * 不进入团队结算；否则他会**凭空成为债权人**，让其他成员替他的私有支出买单。
   * - 根本没出现在快照里 → 他只是**替别人垫付**（如 B 替 A 付了 A 那份），
   * 这笔钱要通过结算收回，因此照常计入已付。
   */
  const shareMembers = new Set<string>();
  for (const share of shares) {
    shareMembers.add(share.member_id);
  }
  for (const memberId of Object.keys(paid)) {
    if ((due[memberId] ?? 0) === 0 && shareMembers.has(memberId)) {
      paid[memberId] = 0;
    }
  }

  const memberIds = new Set<string>([...Object.keys(due), ...Object.keys(paid)]);
  let netSum = 0;
  for (const memberId of memberIds) {
    const value = (paid[memberId] ?? 0) - (due[memberId] ?? 0);
    net[memberId] = value;
    netSum += value;
  }
  const balanced = netSum === 0;

  const creditors = Object.entries(net)
    .filter(([, value]) => value > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([memberId, value]) => ({ memberId, remaining: value }));
  const debtors = Object.entries(net)
    .filter(([, value]) => value < 0)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([memberId, value]) => ({ memberId, remaining: -value }));

  const transfers: SettlementTransfer[] = [];
  let creditorIndex = 0;
  let debtorIndex = 0;
  while (creditorIndex < creditors.length && debtorIndex < debtors.length) {
    const creditor = creditors[creditorIndex];
    const debtor = debtors[debtorIndex];
    if (!creditor || !debtor) break;
    const amount = Math.min(creditor.remaining, debtor.remaining);
    if (amount > 0) {
      transfers.push({ from: debtor.memberId, to: creditor.memberId, amount });
    }
    creditor.remaining -= amount;
    debtor.remaining -= amount;
    if (creditor.remaining === 0) creditorIndex += 1;
    if (debtor.remaining === 0) debtorIndex += 1;
  }

  return { due, paid, net, transfers, balanced };
}

/**
 * 双人均口径统计。
 *
 * - **团队人均** = 团队总额 ÷ 团队成员数（含未参与分摊的私有支出）；
 * - **分摊口径人均** = Σ 每人份额 ÷ 团队成员数。
 *
 * 当存在"排除成员 / 个人私有支出"时，团队总额 > 分摊总额，两个值不等。
 *
 * @param expenses 账单集合
 * @param members 团队成员集合
 */
export function personalStats(
  expenses: readonly Expense[],
  members: readonly Member[],
): {
  member_count: number;
  team_total: number;
  team_per_capita: number;
  share_total: number;
  share_per_capita: number;
  same: boolean;
} {
  const memberCount = members.length;
  if (memberCount === 0) {
    return {
      member_count: 0,
      team_total: 0,
      team_per_capita: 0,
      share_total: 0,
      share_per_capita: 0,
      same: true,
    };
  }

  let teamTotal = 0;
  let shareTotal = 0;
  for (const expense of expenses) {
    teamTotal += expense.amount_cny ?? expense.amount;
    for (const amount of Object.values(expense.shares)) {
      shareTotal += amount;
    }
  }

  const teamPerCapita = perPerson(teamTotal, memberCount);
  const sharePerCapita = perPerson(shareTotal, memberCount);

  return {
    member_count: memberCount,
    team_total: teamTotal,
    team_per_capita: teamPerCapita,
    share_total: shareTotal,
    share_per_capita: sharePerCapita,
    same: teamTotal === shareTotal,
  };
}
