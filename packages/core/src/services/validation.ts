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
