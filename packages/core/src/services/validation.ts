import { isValidExpenseDate } from '@tripatlas/shared/expenses';
import { AppError } from '../errors.js';

export function isValidDateString(value: string): boolean {
  return isValidExpenseDate(value);
}

export function requireNonEmpty(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AppError('VALIDATION', message);
  }
  return value.trim();
}

export function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function requireSafeInteger(value: unknown, message: string, options?: { min?: number }): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new AppError('VALIDATION', message);
  }
  if (options?.min !== undefined && value < options.min) {
    throw new AppError('VALIDATION', message);
  }
  return value;
}

export function requireNonNegativeNumber(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new AppError('VALIDATION', message);
  }
  return value;
}

export function planDaysFromDates(dateFrom?: string, dateTo?: string): number | undefined {
  if (!dateFrom || !dateTo) return undefined;
  if (!isValidDateString(dateFrom) || !isValidDateString(dateTo)) return undefined;
  const start = Date.parse(`${dateFrom}T00:00:00Z`);
  const end = Date.parse(`${dateTo}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const days = Math.floor((end - start) / 86_400_000) + 1;
  return days >= 1 && days <= 60 ? days : undefined;
}

/** 校验计划日期：格式合法且结束日期不早于出发日期（缺失时跳过）。 */
export function validatePlanDateRange(dateFrom?: string | null, dateTo?: string | null): void {
  const from = dateFrom?.trim();
  const to = dateTo?.trim();
  if (from && !isValidDateString(from)) {
    throw new AppError('VALIDATION', '出发日期格式应为 YYYY-MM-DD');
  }
  if (to && !isValidDateString(to)) {
    throw new AppError('VALIDATION', '结束日期格式应为 YYYY-MM-DD');
  }
  if (from && to && to < from) {
    throw new AppError('VALIDATION', '结束日期不能早于出发日期');
  }
}

/** 校验预算上下限：非负安全整数且上限不低于下限（缺失时跳过）。 */
export function validateBudgetRange(low?: number | null, high?: number | null): void {
  if (low !== undefined && low !== null && (!Number.isSafeInteger(low) || low < 0)) {
    throw new AppError('VALIDATION', '预算下限必须为非负整数');
  }
  if (high !== undefined && high !== null && (!Number.isSafeInteger(high) || high < 0)) {
    throw new AppError('VALIDATION', '预算上限必须为非负整数');
  }
  if (low !== undefined && low !== null && high !== undefined && high !== null && high < low) {
    throw new AppError('VALIDATION', '预算上限不能低于预算下限');
  }
}
