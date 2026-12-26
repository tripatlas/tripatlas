/**
 * 金额引擎（纯函数，无 UI / 无 DOM 依赖）。
 * ---------------------------------------------------------------
 * 【硬性口径】
 * 1. **禁止浮点金额**：所有金额运算都基于**整数**（分或元，见各函数注释），
 * 任何非整数输入都会抛错，避免 0.1 + 0.2 类误差进入账本。
 * 整数还必须是**安全整数**（`Number.isSafeInteger`）—— 超过 `Number.MAX_SAFE_INTEGER`
 * 的整数虽然 `Number.isInteger` 为真，但加减已经会静默丢失精度；
 * 同理，**运算的中间结果**（和、积）也必须留在安全范围内，否则误差会在取整时进账本。
 * 宁可抛错，也不让失真的金额进账本。
 * 2. **均价 avg = (low + high) / 2，四舍五入，恰为 .5 时取偶**（round half to even）。
 * 这条口径必须与参考模板逐位一致（参考实现：
 * `const s=low+high,q=Math.floor(s/2); return s%2===0?q:(q%2===0?q:q+1)`）。
 * 3. **「×人数」只在录入时发生一次**：`computeTotal` 是全系统**唯一**做乘法的地方；
 * 汇总阶段一律不乘人数（否则 ¥1200×3 会被二次相乘成 ¥10800）。
 * 4. **per_group 不随人数翻倍**：整间房 / 整桌的总额与人数无关；
 * 人数只影响"房内如何分摊"，由 `../split` 负责。
 *
 * 【单位约定】
 * - 记账域（`Expense.amount` 等）单位为**分**（账单 Expense 明确标注"金额（分）"）。
 * - 行程域（`BudgetItem.low/high`）单位为**元**（预算估算项 BudgetItem 未标注分，且均价口径的
 * ".5 取偶"只在元粒度上成立）。
 * 本模块的函数对"整数金额单位"是通用的，调用方必须自行保证单位一致。
 */

import type { UnitBasis } from '../types/index.js';
import { decimalFraction } from './decimal.js';

/** 整数「分」。 */
export type Cents = number;

/** 整数「元」。 */
export type Yuan = number;

/**
 * 断言输入是整数金额（非负由调用方按业务判断）。
 *
 * 除「有限数」与「整数」两道检查外，还要求**安全整数**（`Number.isSafeInteger`）：
 * 超过 `Number.MAX_SAFE_INTEGER` 的整数虽然 `Number.isInteger` 为真，但加减已经会**静默丢失精度**
 * （`v === v + 1`），金额一旦进入这种状态就再也无法还原。宁可抛错，也不让失真的金额进账本。
 *
 * @throws Error 当传入非整数、非有限数或超出安全整数范围时。
 */
export function assertIntegerAmount(value: number, label = 'amount'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 必须是有限数字，收到 ${String(value)}`);
  }
  if (!Number.isInteger(value)) {
    throw new Error(`${label} 必须是整数（禁止浮点金额），收到 ${value}`);
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `${label} 超出安全整数范围（MAX_SAFE_INTEGER = ${Number.MAX_SAFE_INTEGER}），收到 ${value}`,
    );
  }
  return value;
}

/** 元 → 分。 */
export function yuanToCents(yuan: Yuan): Cents {
  assertIntegerAmount(yuan, 'yuan');
  // 乘法本身也可能越界：入参合法不代表 ×100 之后仍在安全整数范围内。
  const cents = yuan * 100;
  assertIntegerAmount(cents, 'cents（元 × 100）');
  return cents;
}

/** 分 → 元（仅用于展示，不参与运算）。 */
export function centsToYuan(cents: Cents): Yuan {
  assertIntegerAmount(cents, 'cents');
  return cents / 100;
}

/**
 * 四舍五入，**恰为 .5 时取偶**（round half to even / 银行家舍入）。
 * 使用整数等价实现，避免浮点比较误差。
 *
 * @param value 待舍入的数
 * @returns 舍入后的整数
 */
export function roundHalfEven(value: number): number {
  if (!Number.isFinite(value)) throw new Error(`roundHalfEven 收到非有限数 ${String(value)}`);
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return assertIntegerAmount(floor + 1, 'roundHalfEven');
  if (diff < 0.5) return floor;
  // 恰好 .5：取偶数
  return floor % 2 === 0 ? floor : assertIntegerAmount(floor + 1, 'roundHalfEven');
}

/**
 * 均价：`avg = (low + high) / 2`，四舍五入，**.5 取偶**。
 *
 * 边界（必须与参考模板一致）：
 * - avgOf(1, 2) = 1.5 → **2**
 * - avgOf(3, 4) = 3.5 → **4**
 * - avgOf(0, 1) = 0.5 → **0**
 */
export function avgOf(low: number, high: number): number {
  assertIntegerAmount(low, 'low');
  assertIntegerAmount(high, 'high');
  // low + high 也可能越界：两个安全整数相加未必还是安全整数。
  // 【为什么用 assertIntegerAmount 而不是私有 helper】渲染器运行时会把
  // 本模块的函数**按源码**内联（`Function.prototype.toString`），运行时作用域里
  // 只声明了 INLINE_ENGINE 里的那几个名字 —— 私有 helper 不在其中，浏览器里会直接
  // 抛 "ReferenceError: xxx is not defined"。assertIntegerAmount 已在 INLINE_ENGINE 里 ✓
  const sum = low + high;
  assertIntegerAmount(sum, 'low + high');
  const quotient = Math.floor(sum / 2);
  if (sum % 2 === 0) return quotient;
  return quotient % 2 === 0 ? quotient : quotient + 1;
}

/**
 * 人均：`人均 = 合计 ÷ 出行人数`，四舍五入（.5 取偶）。
 *
 * @param total 合计金额
 * @param travelers 出行人数（必须 ≥ 1 的整数）
 */
export function perPerson(total: number, travelers: number): number {
  assertIntegerAmount(total, 'total');
  if (!Number.isSafeInteger(travelers) || travelers <= 0) {
    throw new Error(`出行人数必须是 ≥ 1 的安全整数，收到 ${travelers}`);
  }
  const quotient = Math.floor(total / travelers);
  const remainder = total - quotient * travelers; // 0 <= remainder < travelers
  const twice = remainder * 2;
  assertIntegerAmount(twice, 'remainder × 2');
  if (twice > travelers) return quotient + 1;
  if (twice < travelers) return quotient;
  return quotient % 2 === 0 ? quotient : quotient + 1;
}

/**
 * 按口径计算**总额** —— 全系统唯一允许做「单价 × 数量」的地方（只在录入时发生一次）。
 *
 * - `per_person`：unit_price × quantity（人数），如城际交通 ¥1200 × 3 = ¥3600；
 * - `per_item`：unit_price × quantity（件数）；
 * - `per_group`：**不随人数翻倍**，总额就是 unit_price（如整间房一晚价）。
 *
 * 因此 `computeTotal('per_person', 1200, 3)` 与 `computeTotal('per_group', 3600, 3)`
 * **完全等价**（均为 3600），满足 的口径一致性要求。
 */
export function computeTotal(basis: UnitBasis, unitPrice: number, quantity: number): number {
  assertIntegerAmount(unitPrice, 'unitPrice');
  if (basis === 'per_group') {
    // 整组计价：人数不改变总额；quantity 仅作记录，不参与运算。
    return unitPrice;
  }
  if (!Number.isInteger(quantity) || quantity < 0) {
    throw new Error(`数量必须是 ≥ 0 的整数，收到 ${quantity}`);
  }
  // 单价 × 数量同样可能越界（两个安全整数的乘积未必是安全整数）。
  const total = unitPrice * quantity;
  assertIntegerAmount(total, 'unitPrice × quantity');
  return total;
}

/**
 * 按比例分摊总额。
 *
 * - 比例以任意有限正小数给出（可传百分比，如 30 表示 30%），按十进制精确分数换算，避免浮点误差；
 * - 使用 BigInt 有理数分配，**除不尽时按 `order` 给定的固定顺序**把余数依次 +1 分；
 * - 保证 `Σ 份额 === total`（`total` 为负时按 floor 语义分配）。
 *
 * @param total 待分摊总额
 * @param ratios 成员 id → 比例
 * @param order 成员顺序（决定余数分配顺序，保证确定性可复现）
 */
export function ratioShares(
  total: number,
  ratios: Record<string, number>,
  order?: readonly string[],
): Record<string, number> {
  assertIntegerAmount(total, 'total');
  const ids = order ?? Object.keys(ratios);
  const ordered = ids.filter((id) => Object.prototype.hasOwnProperty.call(ratios, id));
  if (ordered.length === 0) return {};

  const fractions: Array<{ memberId: string; numerator: bigint; denominator: bigint }> = [];
  for (const id of ordered) {
    const ratio = ratios[id] ?? 0;
    if (!Number.isFinite(ratio) || ratio <= 0) {
      throw new Error(`比例必须为正数：${id} = ${ratio}`);
    }
    const fraction = decimalFraction(ratio);
    if (!fraction) throw new Error(`比例必须为正数：${id} = ${ratio}`);
    fractions.push({ memberId: id, numerator: fraction.numerator, denominator: fraction.denominator });
  }

  let commonDenominator = 1n;
  for (const item of fractions) commonDenominator *= item.denominator;
  const weights = fractions.map((item) => item.numerator * (commonDenominator / item.denominator));
  const weightSum = weights.reduce((acc, value) => acc + value, 0n);
  if (weightSum <= 0n) throw new Error('比例之和必须为正');

  const floorDiv = (numerator: bigint, denominator: bigint): bigint => {
    let quotient = numerator / denominator;
    if (numerator < 0n && numerator % denominator !== 0n) quotient -= 1n;
    return quotient;
  };

  const totalBig = BigInt(total);
  const shares: Record<string, number> = {};
  let distributed = 0n;
  fractions.forEach((item, index) => {
    const weight = weights[index];
    if (weight === undefined) return;
    const floored = floorDiv(totalBig * weight, weightSum);
    shares[item.memberId] = Number(floored);
    distributed += floored;
  });
  let remainder = totalBig - distributed;
  // 余数按固定顺序依次 +1 分（确定性可复现）。
  let index = 0;
  while (remainder > 0n && fractions.length > 0) {
    const item = fractions[index % fractions.length];
    if (!item) break;
    shares[item.memberId] = (shares[item.memberId] ?? 0) + 1;
    remainder -= 1n;
    index += 1;
  }
  return shares;
}

/**
 * 百分比金额：`total × percent / 100`，四舍五入（.5 取偶）。
 */
export function percentOf(total: number, percent: number): number {
  assertIntegerAmount(total, 'total');
  if (!Number.isFinite(percent)) throw new Error(`百分比必须为有限数，收到 ${percent}`);
  // total × percent 是中间结果，可能越界 —— 同 ratioShares：越界即失真，当场拒绝。
  const scaled = total * percent;
  assertIntegerAmount(scaled, 'total × percent');
  return roundHalfEven(scaled / 100);
}

/**
 * 金额展示：整数元 → `¥1,234`。
 * 纯整数 + Intl，无浮点累加。
 */
export function formatYuan(amount: number): string {
  return `¥${amount.toLocaleString('zh-CN')}`;
}

/**
 * 金额展示：整数分 → `¥12.34`。
 */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const remainder = abs % 100;
  const yuanText = yuan.toLocaleString('zh-CN');
  return remainder === 0 ? `${sign}¥${yuanText}` : `${sign}¥${yuanText}.${String(remainder).padStart(2, '0')}`;
}
