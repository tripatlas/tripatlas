/**
 * 行程载荷入口规则（本地与在线共用的纯用例）。
 *
 * 顺序固定：净化未知/记账域字段 → 入口 CRS 归一化 → 推导阶段。
 */
import { normalizeTripPayloadCrs, sanitizeTripPayload } from '@tripatlas/shared/itinerary';
import { derivePhasesForTrip } from '@tripatlas/shared/parser';
import type { Phase, TripData } from '@tripatlas/shared/types';

/** 入口规则选项。 */
export interface PrepareTripPayloadOptions {
  /** 是否推导阶段（默认 true；失败时降级为空数组）。 */
  derivePhases?: boolean;
}

/** 行程载荷入口产物。 */
export interface PreparedTripPayload {
  /** 已剥离记账域字段并完成 CRS 归一化的载荷。 */
  payload: Record<string, unknown>;
  /** 由载荷推导的阶段（失败时为空数组）。 */
  phases: Phase[];
  /** 被剥离的记账域字段名。 */
  ledgerFields: string[];
  /** 无法识别的致命未知字段（调用方必须拒绝）。 */
  unknownFields: string[];
}

/** 归一化并推导行程载荷；不直接抛出 AppError，由调用方决定错误模型。 */
export function prepareTripPayload(
  raw: Record<string, unknown>,
  options: PrepareTripPayloadOptions = {},
): PreparedTripPayload {
  const sanitized = sanitizeTripPayload(raw);
  const payload = normalizeTripPayloadCrs(sanitized.payload);
  let phases: Phase[] = [];
  if (options.derivePhases !== false) {
    try {
      phases = derivePhasesForTrip(payload as unknown as TripData);
    } catch {
      phases = [];
    }
  }
  return {
    payload,
    phases,
    ledgerFields: sanitized.ledgerFields,
    unknownFields: sanitized.unknownFields,
  };
}
