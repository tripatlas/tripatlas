/**
 * 记账域共享规则（服务端与本地端唯一实现）。
 *
 * 这里只放与存储、框架无关的输入净化、金额换算与分摊校验，
 * 不抛 HTTP 错误；调用方按 `ExpenseRuleError.code` 映射到各自的错误模型。
 */
import {
  splitByAmount,
  splitByRatio,
  splitEqual,
  splitExcludeAll,
  SplitSumMismatchError,
  type Share,
} from '../split/index.js';
import { decimalFraction, roundHalfUp } from '../money/decimal.js';

/** 记账规则错误码；`VALIDATION` 的详情固定带 `{ fields: { [字段]: 说明 } }`。 */
export type ExpenseRuleErrorCode = 'VALIDATION' | 'SPLIT_NO_PARTICIPANTS' | 'SPLIT_SUM_MISMATCH';

/** 记账域纯规则错误。 */
export class ExpenseRuleError extends Error {
  readonly code: ExpenseRuleErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ExpenseRuleErrorCode, details: Record<string, unknown>, message: string) {
    super(message);
    this.name = 'ExpenseRuleError';
    this.code = code;
    this.details = details;
  }
}

/** 校验日期为真实存在的 YYYY-MM-DD。 */
export function isValidExpenseDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((item) => typeof item === 'number' && Number.isFinite(item));
}

function ruleFail(field: string, message: string): never {
  throw new ExpenseRuleError('VALIDATION', { fields: { [field]: message } }, message);
}

/**
 * 净化账单更新补丁：只保留允许更新的业务字段并做类型校验。
 * REST 与同步共用同一口径。
 */
export function sanitizeExpensePatch(patch: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};

  const occurredOn = patch['occurred_on'];
  if (occurredOn !== undefined) {
    if (typeof occurredOn !== 'string' || !isValidExpenseDate(occurredOn)) ruleFail('occurred_on', '日期格式应为 YYYY-MM-DD');
    clean['occurred_on'] = occurredOn;
  }
  for (const key of ['category', 'payment_method', 'unit_basis', 'currency'] as const) {
    const value = patch[key];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.length === 0) ruleFail(key, '必须是字符串');
      clean[key] = value;
    }
  }
  const splitMode = patch['split_mode'];
  if (splitMode !== undefined) {
    if (!['equal', 'by_amount', 'by_ratio', 'exclude_all'].includes(String(splitMode))) {
      ruleFail('split_mode', '不支持的分摊方式');
    }
    clean['split_mode'] = splitMode;
  }
  const payerId = patch['payer_id'];
  if (payerId !== undefined) {
    if (typeof payerId !== 'string' || payerId.length === 0) ruleFail('payer_id', '必须指定付款人');
    clean['payer_id'] = payerId;
  }
  const amount = patch['amount'];
  if (amount !== undefined) {
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) ruleFail('amount', '金额必须是安全整数（单位：分）');
    clean['amount'] = amount;
  }
  const fxRate = patch['fx_rate'];
  if (fxRate !== undefined) {
    if (fxRate !== null && (typeof fxRate !== 'number' || !Number.isFinite(fxRate) || fxRate <= 0)) {
      ruleFail('fx_rate', '汇率必须为正数');
    }
    clean['fx_rate'] = fxRate;
  }
  const unitPrice = patch['unit_price'];
  if (unitPrice !== undefined) {
    if (unitPrice !== null && (typeof unitPrice !== 'number' || !Number.isSafeInteger(unitPrice))) {
      ruleFail('unit_price', '单价必须是整数分');
    }
    clean['unit_price'] = unitPrice;
  }
  const quantity = patch['quantity'];
  if (quantity !== undefined) {
    if (quantity !== null && (typeof quantity !== 'number' || !Number.isFinite(quantity))) {
      ruleFail('quantity', '数量必须是数字');
    }
    clean['quantity'] = quantity;
  }
  if (patch['phase_auto'] !== undefined) {
    if (typeof patch['phase_auto'] !== 'boolean') ruleFail('phase_auto', '必须是布尔值');
    clean['phase_auto'] = patch['phase_auto'];
  }
  for (const key of ['phase_id', 'note', 'related_expense_id', 'budget_item_id', 'node_key'] as const) {
    const value = patch[key];
    if (value !== undefined) {
      if (value !== null && typeof value !== 'string') ruleFail(key, '必须是字符串或 null');
      if (typeof value === 'string' && value.length > 200) ruleFail(key, '内容过长');
      clean[key] = value;
    }
  }
  const participants = patch['participants'];
  if (participants !== undefined) {
    if (!Array.isArray(participants) || participants.some((id) => typeof id !== 'string')) {
      ruleFail('participants', '参与者必须是成员 id 列表');
    }
    clean['participants'] = participants;
  }
  const shares = patch['shares'];
  if (shares !== undefined) {
    if (
      !isNumberRecord(shares) ||
      Object.values(shares as Record<string, number>).some((value) => !Number.isSafeInteger(value) || value < 0)
    ) {
      ruleFail('shares', '份额必须是非负整数（分）');
    }
    clean['shares'] = shares;
  }
  const ratios = patch['ratios'];
  if (ratios !== undefined) {
    if (
      !isNumberRecord(ratios) ||
      Object.values(ratios as Record<string, number>).some((value) => !Number.isFinite(value) || value <= 0)
    ) {
      ruleFail('ratios', '比例必须是正数');
    }
    clean['ratios'] = ratios;
  }
  return clean;
}

/** 按快照汇率计算人民币金额，并保证不超出安全整数范围。 */
export function computeExpenseAmountCny(amount: number, fxRate: number | null): number {
  if (!Number.isSafeInteger(amount)) {
    throw new ExpenseRuleError(
      'VALIDATION',
      { fields: { amount: '金额必须是安全整数（单位：分）' } },
      '金额必须是安全整数（单位：分）',
    );
  }
  let rounded = BigInt(amount);
  if (fxRate !== null) {
    if (!Number.isFinite(fxRate) || fxRate <= 0) {
      throw new ExpenseRuleError('VALIDATION', { fields: { fx_rate: '汇率必须为正数' } }, '汇率必须为正数');
    }
    const rate = decimalFraction(fxRate);
    if (!rate) {
      throw new ExpenseRuleError('VALIDATION', { fields: { fx_rate: '汇率必须为正数' } }, '汇率必须为正数');
    }
    rounded = roundHalfUp(BigInt(amount) * rate.numerator, rate.denominator);
  }
  const value = Number(rounded);
  if (!Number.isSafeInteger(value)) {
    throw new ExpenseRuleError('VALIDATION', { fields: { amount: '金额换算后超出可表示范围' } }, '金额过大');
  }
  return value;
}

/** 参与分摊校验所需的最小输入。 */
export interface ExpenseShareRuleInput {
  amount: number;
  /** 人民币总额（分）；缺省时与 `amount` 相同。份额统一按该金额计算。 */
  amount_cny?: number;
  split_mode: string;
  shares?: Record<string, number>;
  ratios?: Record<string, number>;
  /** `shares` / `ratios` 已是人民币分（更新时沿用存量份额作为分配权重）。 */
  shares_in_cny?: boolean;
}

function toShareRecord(shares: readonly Share[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const share of shares) out[share.member_id] = share.amount;
  return out;
}

/**
 * 按分摊方式计算份额快照并校验总额。
 *
 * @param input 金额、方式与自定义份额/比例。
 * @param participants 参与分摊的成员（接口层已校验为有效成员）。`equal` 等共同支出模式
 *   可以传入成员子集；`exclude_all` 忽略该列表并始终生成全员 0 份额。
 * @param order 成员排序键（为空时退化为成员表顺序）。
 * @param memberIds 全部有效成员 id（`exclude_all` 需要全员 0 份额）。
 */
export function computeExpenseShares(
  input: ExpenseShareRuleInput,
  participants: readonly string[],
  order: readonly string[],
  memberIds: readonly string[],
): Record<string, number> {
  if (input.split_mode !== 'exclude_all' && participants.length === 0) {
    throw new ExpenseRuleError(
      'SPLIT_NO_PARTICIPANTS',
      { fields: { participants: '至少需要一位参与者' } },
      '至少需要一位参与者',
    );
  }

  const total = input.amount_cny ?? input.amount;
  if (input.amount_cny !== undefined && (!Number.isSafeInteger(input.amount_cny) || input.amount_cny < 0)) {
    throw new ExpenseRuleError(
      'VALIDATION',
      { fields: { amount: '人民币金额必须为非负整数（分）' } },
      '金额必须为非负整数（分）',
    );
  }
  const memberOrder = order.length > 0 ? [...order] : [...memberIds];

  const participantSet = new Set(participants);
  const assertKeysInParticipants = (record: Record<string, number> | undefined, field: 'shares' | 'ratios'): void => {
    if (record === undefined) return;
    for (const memberId of Object.keys(record)) {
      if (!participantSet.has(memberId)) {
        throw new ExpenseRuleError(
          'VALIDATION',
          { fields: { [field]: '分摊成员必须在参与者中' } },
          '分摊成员必须在参与者中',
        );
      }
    }
  };
  const assertShareValues = (record: Record<string, number> | undefined): void => {
    if (record === undefined) return;
    for (const value of Object.values(record)) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new ExpenseRuleError(
          'VALIDATION',
          { fields: { shares: '份额必须是非负整数（分）' } },
          '份额必须是非负整数（分）',
        );
      }
    }
  };
  const assertRatioValues = (record: Record<string, number> | undefined, field: 'shares' | 'ratios'): void => {
    if (record === undefined) return;
    for (const value of Object.values(record)) {
      if (!Number.isFinite(value) || value <= 0) {
        throw new ExpenseRuleError('VALIDATION', { fields: { [field]: '比例必须是正数' } }, '比例必须是正数');
      }
    }
  };
  if (input.split_mode === 'by_amount') {
    assertKeysInParticipants(input.shares, 'shares');
    assertShareValues(input.shares);
    assertKeysInParticipants(input.ratios, 'ratios');
    assertRatioValues(input.ratios, 'ratios');
  } else if (input.split_mode === 'by_ratio') {
    if (input.ratios !== undefined) {
      assertKeysInParticipants(input.ratios, 'ratios');
      assertRatioValues(input.ratios, 'ratios');
      assertKeysInParticipants(input.shares, 'shares');
      assertShareValues(input.shares);
    } else {
      assertKeysInParticipants(input.shares, 'ratios');
      assertRatioValues(input.shares, 'ratios');
    }
  }
  let shares: Record<string, number>;
  try {
    switch (input.split_mode) {
      case 'equal': {
        shares = toShareRecord(splitEqual(total, [...participants], memberOrder));
        break;
      }
      case 'by_amount': {
        if (input.shares_in_cny) {
          // 沿用已存人民币份额时作为权重，按新的 CNY 总额等比分配并保持总额一致。
          const raw = input.shares ?? {};
          const weights = Object.values(raw).reduce((acc, value) => acc + value, 0);
          const validated = toShareRecord(splitByAmount(weights, raw, memberOrder));
          shares =
            total === 0
              ? Object.fromEntries(Object.keys(validated).map((memberId) => [memberId, 0]))
              : toShareRecord(splitByRatio(total, validated, memberOrder));
        } else {
          const original = toShareRecord(splitByAmount(input.amount, input.shares ?? {}, memberOrder));
          if (total === input.amount) {
            shares = original;
          } else if (total === 0) {
            shares = Object.fromEntries(Object.keys(original).map((memberId) => [memberId, 0]));
          } else {
            const weights = Object.values(original).reduce((acc, value) => acc + value, 0);
            if (weights <= 0) throw new SplitSumMismatchError(total, 0);
            shares = toShareRecord(splitByRatio(total, original, memberOrder));
          }
        }
        break;
      }
      case 'by_ratio': {
        const ratios = input.ratios ?? input.shares ?? {};
        shares = toShareRecord(splitByRatio(total, ratios, memberOrder));
        break;
      }
      case 'exclude_all': {
        // 不分摊：全员 0 份额（该笔为个人私有支出）；participants 不会变成共同支出。
        const allMembers = [...memberIds];
        shares = toShareRecord(splitExcludeAll(total, allMembers, allMembers, memberOrder));
        break;
      }
      default:
        ruleFail('split_mode', '不支持的分摊方式');
    }
  } catch (error) {
    if (error instanceof SplitSumMismatchError) {
      throw new ExpenseRuleError(
        'SPLIT_SUM_MISMATCH',
        { expected: error.expected, actual: error.actual },
        '份额总额与账单金额不符',
      );
    }
    throw error;
  }

  const sum = Object.values(shares).reduce((acc, value) => acc + value, 0);
  if (input.split_mode !== 'exclude_all' && sum !== total) {
    throw new ExpenseRuleError(
      'SPLIT_SUM_MISMATCH',
      { expected: total, actual: sum },
      '份额总额与账单金额不符',
    );
  }
  return shares;
}
