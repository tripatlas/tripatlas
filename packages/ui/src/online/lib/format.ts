/**
 * 通用工具函数（展示层）。
 * ---------------------------------------------------------------
 * **金额计算一律走 `@tripatlas/core/money`**，本文件只做「格式化」，
 * 不做任何加减乘除，避免在前端重新实现业务口径。
 */

import { formatCents, formatYuan } from '@tripatlas/core/money';

// 纯函数本体在共享包；这里保留 Web 的既有函数名，避免大面积改调用点。
export { newId, percentText, truncate } from '@tripatlas/core/format';

/** 分 → 展示文本（¥1,234.56）。 */
export function money(cents: number): string {
  return formatCents(cents);
}

/** 账单使用固定两位小数，整数金额也显示角分。 */
export function billMoney(cents: number): string {
  const text = money(cents);
  return text.includes('.') ? text : `${text}.00`;
}

/** 快记与详细表单均以写入结果确认金额和类别。 */
export function recordedMessage(expense: { amount: number; amount_cny?: number | null; category: string }): string {
  return `已记 ${billMoney(expense.amount_cny ?? expense.amount)} · ${expense.category}`;
}

/** 元 → 展示文本（¥1,234）。 */
export function yuan(value: number): string {
  return formatYuan(value);
}
