/**
 * 日期工具（Web 适配层）。
 * ---------------------------------------------------------------
 * 实现本体在共享包 `@tripatlas/core/format`（**唯一实现**，App 端同一份）。
 * 行程的阶段推导、跨阶段日归属等业务推导仍走 `@tripatlas/core/phase`。
 */

export {
  daysBetween,
  formatDateTime,
  formatMonthDay,
  formatRelative,
  formatRemaining,
  parseIsoDate,
  toIsoDate,
  todayIso,
} from '@tripatlas/core/format';
