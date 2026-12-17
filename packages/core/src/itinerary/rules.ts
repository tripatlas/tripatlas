/**
 * 行程域共享规则（服务端与本地端唯一实现）。
 *
 * 负责行程载荷的顶层字段白名单、记账域字段剥离与入口 CRS 归一化，
 * 防止行程版本、草稿与本地导入各自维护一套口径。
 */
import { normalizeTripCrs, type CrsPlaceLike } from '../geo/crs.js';

/** 记账域字段黑名单：出现在行程载荷中时剥离而不是拒绝整个导入。 */
export const LEDGER_DOMAIN_FIELDS: ReadonlySet<string> = new Set([
  'amount',
  'amount_cny',
  'balances',
  'due',
  'expenses',
  'members',
  'net',
  'paid',
  'payer',
  'payer_id',
  'participants',
  'receipts',
  'settlement',
  'settlements',
  'shares',
  'split_mode',
  'transfers',
]);

/** 行程载荷的合法顶层字段白名单。 */
export const TRIP_TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set([
  'contract_version',
  'renderer_version',
  'title',
  'subtitle',
  'meta',
  'overview',
  'stays',
  'reminders',
  'days',
  'places',
  'place_infos',
  'ratings',
  'meals',
  'segments',
  'transit_details',
  'budget_items',
]);

/** 行程载荷净化结果。 */
export interface TripPayloadSanitization {
  /** 已剥离记账域字段的载荷（可直接入库）。 */
  payload: Record<string, unknown>;
  /** 被剥离的记账域字段名（调用方负责记入 issues / import_report）。 */
  ledgerFields: string[];
  /** 无法识别的致命未知字段（调用方应拒绝整个载荷）。 */
  unknownFields: string[];
}

/**
 * 净化一份行程载荷。
 *
 * - 记账域字段（`LEDGER_DOMAIN_FIELDS`）→ 剥离并回报字段名，绝不入库；
 * - 其余未知顶层字段 → 留在 `unknownFields` 里，由调用方拒绝。
 */
export function sanitizeTripPayload(payload: Record<string, unknown>): TripPayloadSanitization {
  const unknownFields = Object.keys(payload).filter((key) => !TRIP_TOP_LEVEL_FIELDS.has(key));
  const ledgerFields = unknownFields.filter((key) => LEDGER_DOMAIN_FIELDS.has(key));
  const fatalFields = unknownFields.filter((key) => !LEDGER_DOMAIN_FIELDS.has(key));

  const sanitized: Record<string, unknown> = { ...payload };
  for (const key of ledgerFields) delete sanitized[key];

  return { payload: sanitized, ledgerFields, unknownFields: fatalFields };
}

/**
 * 对行程载荷做入口 CRS 归一化（不可变，只处理 `places` 数组）。
 * 显式声明 WGS-84 的坐标转成 GCJ-02，未标记或 unknown 原样保留。
 */
export function normalizeTripPayloadCrs(payload: Record<string, unknown>): Record<string, unknown> {
  const places = payload['places'];
  if (!Array.isArray(places)) return payload;
  const normalized = normalizeTripCrs({ places: places as CrsPlaceLike[] });
  return { ...payload, places: normalized.places };
}
