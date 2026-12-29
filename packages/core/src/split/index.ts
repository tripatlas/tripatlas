/**
 * 分摊与结算引擎（纯函数，无 UI / 无 DOM 依赖）。
 * ---------------------------------------------------------------
 * 【核心口径】
 * 1. **Σ 份额 === 总额**（单位：分）：共同支出逐笔守恒，个人支出不参与结算。
 * 2. **余数确定性**：除不尽时按成员列表的**固定顺序**依次 +1 分，
 * 同样的输入永远得到同样的分配（可复现、可对账）。
 * 3. **结算按余额排序**：先把每个人算成净额，再按余额排序配对债权人与债务人，
 * 再用"债权人首位 ↔ 债务人首位"配对，转账额取两者剩余额较小者。
 * 4. **双人均口径**：团队人均（团队总额 ÷ N）与分摊口径人均（Σ 每人份额 ÷ N）
 * 是两个不同的值，有排除成员时二者不等，两个值都必须能算出来。
 */

import type { Expense, Member, Settlement, SettlementTransfer } from '../types/index.js';
import { assertIntegerAmount, perPerson, ratioShares } from '../money/index.js';
import { AppError } from '../errors.js';

/** 只返回余额的兼容接口无法表达暂计状态，不得把诊断数据作为确定余额返回。 */
export function requireConfirmedSettlement(complete: boolean, balanced: boolean): void {
  if (!complete) throw new AppError('CONFLICT', '账单数据不完整，请先解决同步冲突', { reason: 'settlement_incomplete' });
  if (!balanced) throw new AppError('CONFLICT', '账单金额未对平，请先核对分摊', { reason: 'settlement_unbalanced' });
}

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
 * 结算：按余额排序生成转账建议（结算口径）。
 *
 * 步骤：
 * 1. 应付 `due(m)` = Σ 其份额；
 * 2. 已付 `paid(m)` = Σ 其作为付款人的账单总额（由调用方以 `payers` 传入）；
 * 3. 净额 `net(m)` = paid − due（> 0 应收，< 0 应付，= 0 已结清）；
 * 4. 自检金额均为安全整数分且 `Σ net = 0`；否则仅返回诊断；
 * 5. 债权人与债务人各自按余额排序，首位配对，转账额取较小剩余额。
 *
 * @param shares 全体份额（每人可有多条，取求和）
 * @param payers 成员 id → 已付金额（分）
 */
export function settle(
  shares: readonly Share[],
  payers: Record<string, number>,
): Settlement {
  const due = new Map<string, number>();
  const paid = new Map<string, number>();
  let valid = true;
  for (const share of shares) {
    if (!addSettlementAmount(due, share.member_id, share.amount)) valid = false;
  }
  for (const [memberId, amount] of Object.entries(payers)) {
    if (!addSettlementAmount(paid, memberId, amount)) valid = false;
  }
  return settleBalances(due, paid, valid);
}

/** 即使分值无效也继续累计，以便返回诊断。 */
function addSettlementAmount(totals: Map<string, number>, memberId: string, amount: number): boolean {
  const total = (totals.get(memberId) ?? 0) + amount;
  totals.set(memberId, total);
  return Number.isSafeInteger(amount) && Number.isSafeInteger(total);
}

function settleBalances(
  dueByMember: ReadonlyMap<string, number>,
  paidByMember: ReadonlyMap<string, number>,
  valid: boolean,
): Settlement {
  const due = Object.fromEntries(dueByMember);
  const paid = Object.fromEntries(paidByMember);
  const netByMember = new Map<string, number>();
  const memberIds = new Set([...dueByMember.keys(), ...paidByMember.keys()]);
  // 即使每人的净额都安全，中间求和仍可能超过安全整数范围并吞掉一分差额。
  let netSum = 0n;
  for (const memberId of memberIds) {
    const value = (paidByMember.get(memberId) ?? 0) - (dueByMember.get(memberId) ?? 0);
    netByMember.set(memberId, value);
    if (Number.isSafeInteger(value)) netSum += BigInt(value);
    else valid = false;
  }
  const net = Object.fromEntries(netByMember);
  if (!valid || netSum !== 0n) return { due, paid, net, transfers: [], balanced: false };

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

  return { due, paid, net, transfers, balanced: true };
}

/**
 * 按逐笔账单结算团队共同支出。
 *
 * `exclude_all` 表示个人支出：该笔账单的付款和份额都不会进入团队结算。
 * 其他分摊方式按该笔账单的 `shares` 与 `amount_cny ?? amount` 累计；任一笔份额未对平即不生成转账建议。
 *
 * @param expenses 逐笔账单
 */
export function settleExpenses(expenses: readonly Expense[]): Settlement {
  const due = new Map<string, number>();
  const paid = new Map<string, number>();
  let valid = true;

  for (const expense of expenses) {
    if (expense.split_mode === 'exclude_all') continue;

    const amount = expense.amount_cny ?? expense.amount;
    if (!addSettlementAmount(paid, expense.payer_id, amount)) valid = false;
    let shareTotal = 0;
    for (const [memberId, shareAmount] of Object.entries(expense.shares)) {
      if (!addSettlementAmount(due, memberId, shareAmount)) valid = false;
      shareTotal += shareAmount;
      if (!Number.isSafeInteger(shareTotal)) valid = false;
    }
    if (shareTotal !== amount) valid = false;
  }

  return settleBalances(due, paid, valid);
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
    if (expense.split_mode === 'exclude_all') continue;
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
