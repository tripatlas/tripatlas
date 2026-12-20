/**
 * 存储层 Trip v1 → 只读视图的统一编译入口。
 *
 * 版本 / 草稿 / 分享快照的 `data_json` 只保存 Trip v1 作者态；所有读路径
 * （行程接口、分享页、AI 取材、同步投影、管理端）都通过这里编译成 TripData 视图。
 */
import { compileStoredTrip, type Phase, type Trip, type TripData } from '@tripatlas/core';

import { AppError } from './errors.js';

export interface CompiledStoredTrip {
  trip: Trip;
  data: TripData;
  phases: Phase[];
}

/** 解析存储的 JSON 文本（空值返回 null）。 */
export function parseStoredJson(text: string | null | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** 编译存储的 Trip v1 文本（供只读展示 / 导出 / 分享使用）。 */
export function compileStoredTripText(text: string | null | undefined, plan: unknown): CompiledStoredTrip {
  const raw = parseStoredJson(text);
  try {
    const compiled = compileStoredTrip(raw, plan);
    return { trip: compiled.trip, data: compiled.view, phases: compiled.phases };
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_compile_failed' },
      error instanceof Error ? error.message : '行程数据无法编译',
    );
  }
}
