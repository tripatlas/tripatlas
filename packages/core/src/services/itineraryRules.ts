/**
 * 行程编译视图的顶层结构校验（渲染/导出入口复用）。
 * Trip v1 作者态的校验与编译见 `trip/stored.ts`。
 */
import type { TripData } from '@tripatlas/core/types';
import { AppError } from '../errors.js';

/** 校验行程数据的顶层结构（标题、天列表与地点列表）供各端入口复用。 */
export function validateTripShape(trip: unknown): asserts trip is TripData {
  if (!trip || typeof trip !== 'object') throw new AppError('VALIDATION', '行程数据格式不合法');
  const data = trip as Partial<TripData>;
  if (typeof data.title !== 'string') throw new AppError('VALIDATION', '行程数据缺少标题');
  if (!Array.isArray(data.days)) throw new AppError('VALIDATION', '行程数据缺少每日安排');
  if (!Array.isArray(data.places)) throw new AppError('VALIDATION', '行程数据缺少地点列表');
  if (data.days.length > 60) throw new AppError('VALIDATION', '行程天数不能超过 60 天');
  if (data.days.some((day) => !day || typeof day !== 'object' || typeof day.day_no !== 'number')) {
    throw new AppError('VALIDATION', '行程每日安排格式不合法');
  }
}

