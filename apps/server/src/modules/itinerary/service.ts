/**
 * 行程域服务。
 *
 * 【行程域 ≠ 记账域】导入只覆盖行程域；账单永不被导入影响（上传 HTML 与 App 数据的双向同步（谁是真源））。
 * 【幂等】 接受 `client_mutation_id`，重复提交返回首次结果。
 */
import { CONTRACT_VERSION, RENDERER_VERSION, upgradeTripData } from '@tripatlas/shared';
import { normalizeTripCrs, type CrsPlaceLike } from '@tripatlas/shared/geo';
import { derivePhasesForTrip } from '@tripatlas/shared/parser';
import type { Phase, TripData } from '@tripatlas/shared';

import type { Database } from '../../db/driver/types.js';
import { canonicalJson } from '../../lib/canonical.js';
import { sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { findIdempotentResult, recordIdempotentResult } from '../../lib/idempotency.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { PlanRepository } from '../plans/repository.js';
import { ItineraryRepository, type ItineraryVersionRow } from './repository.js';

/** 行程服务依赖。 */
export interface ItineraryServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 行程仓储。 */
  itinerary: ItineraryRepository;
  /** 计划仓储。 */
  plans: PlanRepository;
  /** 日志器。 */
  logger: Logger;
}

/** 行程版本摘要。 */
export interface ItineraryVersionSummary {
  id: string;
  version_no: number;
  source: string;
  import_level: string | null;
  /** 版本备注（如「回退自 v3」）。 */
  note: string | null;
  fingerprint: string;
  contract_version: string;
  renderer_version: string;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
}

/** 行程版本详情。 */
export interface ItineraryVersionView extends ItineraryVersionSummary {
  data: TripData | Record<string, unknown>;
  phases: Phase[];
  import_report: unknown;
}

/** 行程读取结果。 */
export interface ItineraryView {
  versions: ItineraryVersionSummary[];
  active: ItineraryVersionSummary | null;
  data: TripData | Record<string, unknown> | null;
  phases: Phase[];
}

/**
 * 记账域字段黑名单 —— 出现在导入载荷里时**剥离**并记录 `UNKNOWN_FIELD_IGNORED`，
 * 而不是直接拒绝整个导入（服务端接口清单「 的入参」说明）。
 */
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

/**
 * 行程版本行 → 摘要（**对外复用**：草稿域采纳后返回的「新版本摘要」用它，
 * 保证两个模块的版本摘要字段集合永远一致）。
 *
 * @param row 版本行。
 */
export function toVersionSummary(row: ItineraryVersionRow): ItineraryVersionSummary {
  return {
    id: row.id,
    version_no: row.version_no,
    source: row.source,
    import_level: row.import_level,
    note: row.note ?? null,
    fingerprint: row.fingerprint,
    contract_version: row.contract_version,
    renderer_version: row.renderer_version,
    is_active: row.is_active === 1,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

/** 安全解析 JSON。 */
function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * 读取行程。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 */
export async function getItinerary(deps: ItineraryServiceDeps, planId: string): Promise<ItineraryView> {
  const rows = await deps.itinerary.listByPlan(planId);
  const versions = rows.map(toVersionSummary);
  const activeRow = rows.find((row) => row.is_active === 1);
  return {
    versions,
    active: activeRow ? toVersionSummary(activeRow) : null,
    data: activeRow
      ? upgradeTripData(parseJson<Record<string, unknown>>(activeRow.data_json, {}))
      : null,
    phases: activeRow ? parseJson<Phase[]>(activeRow.phases_json, []) : [],
  };
}

/**
 * 读取指定版本。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param versionId 版本 id。
 */
export async function getVersion(
  deps: ItineraryServiceDeps,
  planId: string,
  versionId: string,
): Promise<ItineraryVersionView> {
  const row = await deps.itinerary.findByPlanAndId(planId, versionId);
  if (!row) throw AppError.notFound('行程版本不存在');
  return {
    ...toVersionSummary(row),
    data: upgradeTripData(parseJson<Record<string, unknown>>(row.data_json, {})),
    phases: parseJson<Phase[]>(row.phases_json, []),
    import_report: parseJson<unknown>(row.import_report_json, null),
  };
}

/**
 * 创建行程版本。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 操作者。
 * @param input 入参。
 */
export async function createVersion(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  input: {
    payload: Record<string, unknown>;
    source?: string;
    import_level?: string | null;
    import_report?: unknown;
    note?: string | null;
    client_mutation_id?: string;
  },
): Promise<ItineraryVersionView> {
  // 未知字段里若混入了记账域字段 → 剥离并记录；其余未知字段 → 严格拒绝（R-3）。
  const { payload: sanitized, ledgerFields, unknownFields: fatalFields } = sanitizeTripPayload(input.payload);
  if (fatalFields.length > 0) {
    throw AppError.validation(
      { unknown_fields: fatalFields },
      `导入载荷包含未知字段：${fatalFields.join(', ')}`,
    );
  }

  // 入口一次 CRS 归一化：显式 WGS-84 的坐标转成 GCJ-02，其余原样（不按范围猜测）；
  // 同步升级到当前数据契约（补预算项 id、对齐版本号）。
  const payload = upgradeTripData(normalizeTripPayloadCrs(sanitized));
  const data = payload as unknown as TripData;
  const phases = safeDerivePhases(data);
  const fingerprint = `sha256:${sha256(canonicalJson(payload))}`;

  const reportInput =
    typeof input.import_report === 'object' && input.import_report !== null
      ? (input.import_report as Record<string, unknown>)
      : {};
  const existingIssues = Array.isArray(reportInput['issues']) ? (reportInput['issues'] as unknown[]) : [];
  const importReport: Record<string, unknown> = {
    ...reportInput,
    issues: [
      ...existingIssues,
      ...(ledgerFields.length > 0 ? [{ code: 'UNKNOWN_FIELD_IGNORED', fields: ledgerFields }] : []),
    ],
  };

  const versionId = newId('itin');
  const createdAt = nowIso();

  const result = await deps.db.transaction(async (tx) => {
    if (input.client_mutation_id) {
      // 幂等：命中已执行的键 → 直接返回首次执行的结果，不重复创建。
      const existing = await findIdempotentResult(tx, input.client_mutation_id);
      if (existing) return existing;
    }
    const versionNo = await deps.itinerary.nextVersionNo(planId);
    await deps.itinerary.create({
      id: versionId,
      planId,
      versionNo,
      dataJson: JSON.stringify(payload),
      phasesJson: JSON.stringify(phases),
      fingerprint,
      contractVersion: typeof payload['contract_version'] === 'string' ? (payload['contract_version'] as string) : CONTRACT_VERSION,
      rendererVersion: typeof payload['renderer_version'] === 'string' ? (payload['renderer_version'] as string) : RENDERER_VERSION,
      source: input.source ?? 'import',
      importLevel: input.import_level ?? null,
      importReportJson: JSON.stringify(importReport),
      note: input.note?.trim() ? input.note.trim() : null,
      createdBy: userId,
      createdAt,
      isActive: false,
    });
    // 【新版本即生效】导入 / 手改 / AI 采纳 / 回退都产生新版本，而「当前行程」
    // 永远是最新版本 —— 「查看历史」与「生效」因此天然分离，回退也不必原地
    // 改标记。分享页读的就是这条 is_active，所以这一步不能省。
    await deps.itinerary.clearActive(planId);
    await deps.itinerary.markActive(versionId);
    await deps.plans.setActiveVersion(planId, versionId);
    if (input.client_mutation_id) {
      await recordIdempotentResult(tx, input.client_mutation_id, userId, planId, versionId);
    }
    return versionId;
  });

  const resolvedId = result ?? versionId;
  const row = await deps.itinerary.findByPlanAndId(planId, resolvedId);
  if (!row) throw AppError.notFound('行程版本不存在');
  return {
    ...toVersionSummary(row),
    data: parseJson<Record<string, unknown>>(row.data_json, {}),
    phases: parseJson<Phase[]>(row.phases_json, []),
    import_report: parseJson<unknown>(row.import_report_json, null),
  };
}

/**
 * 删除版本。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param versionId 版本 id。
 */
export async function deleteVersion(deps: ItineraryServiceDeps, planId: string, versionId: string): Promise<void> {
  const row = await deps.itinerary.findByPlanAndId(planId, versionId);
  if (!row) return; // 幂等：不存在即视为已删除
  await deps.db.transaction(async () => {
    await deps.itinerary.delete(versionId);
    // 【生效版本必须一直有】删掉的正好是当前版本时，把剩下的最新版本顶上来；
    // 一条都不剩才清空指针 —— 否则分享页会读不到行程（它按 is_active 取）。
    const remaining = await deps.itinerary.listByPlan(planId);
    const next = remaining[0];
    if (next) {
      await deps.itinerary.clearActive(planId);
      await deps.itinerary.markActive(next.id);
      await deps.plans.setActiveVersion(planId, next.id);
    } else {
      await deps.plans.setActiveVersion(planId, null);
    }
  });
}

/**
 * 覆盖阶段定义（乐观锁）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param phases 阶段数组。
 * @param revision 乐观锁版本。
 */
export async function setPhases(
  deps: ItineraryServiceDeps,
  planId: string,
  phases: Phase[],
  revision: number | null,
): Promise<Phase[]> {
  const active = await deps.itinerary.findActive(planId);
  if (!active) throw AppError.notFound('当前计划没有生效的行程版本，无法设置阶段');

  const ok = await deps.itinerary.bumpPlanRevision(planId, revision);
  if (!ok) {
    const plan = await deps.plans.findById(planId);
    throw AppError.conflict(
      { reason: 'revision_mismatch', expected_revision: revision, server_revision: plan?.revision ?? null },
      '计划已被他人修改，请合并后再提交',
    );
  }
  await deps.itinerary.updatePhases(active.id, JSON.stringify(phases));
  return phases;
}

/** 行程载荷的合法顶层字段白名单。 */
const TRIP_TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set([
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

/** 判断字段是否为行程域合法顶层字段。 */
function isKnownTripField(key: string): boolean {
  return TRIP_TOP_LEVEL_FIELDS.has(key);
}

/** 行程载荷净化结果。 */
export interface TripPayloadSanitization {
  /** 已剥离记账域字段的载荷（可直接入库）。 */
  payload: Record<string, unknown>;
  /** 被剥离的记账域字段名（调用方负责记入 `issues` / `import_report`）。 */
  ledgerFields: string[];
  /** 无法识别的**致命**未知字段（调用方应拒绝整个载荷）。 */
  unknownFields: string[];
}

/**
 * 净化一份行程载荷（**行程域载荷口径的唯一实现**）。
 *
 * 【为什么导出】草稿域必须与落版本走**同一套**口径 ——
 * 否则「草稿能建、采纳时被拒」这种割裂会变成线上事故。任何新增的
 * 行程域顶层字段只改这里（`TRIP_TOP_LEVEL_FIELDS`），草稿域自动跟随。
 *
 * 规则（R-3 / 服务端接口清单「 的入参」）：
 * - 记账域字段（`LEDGER_DOMAIN_FIELDS`）→ **剥离**并回报字段名，绝不入库；
 * - 其余未知顶层字段 → 留在 `unknownFields` 里，由调用方拒绝。
 *
 * @param payload 原始载荷。
 * @returns 净化结果。
 */
export function sanitizeTripPayload(payload: Record<string, unknown>): TripPayloadSanitization {
  const unknownFields = Object.keys(payload).filter((key) => !isKnownTripField(key));
  const ledgerFields = unknownFields.filter((key) => LEDGER_DOMAIN_FIELDS.has(key));
  const fatalFields = unknownFields.filter((key) => !LEDGER_DOMAIN_FIELDS.has(key));

  const sanitized: Record<string, unknown> = { ...payload };
  for (const key of ledgerFields) delete sanitized[key];

  return { payload: sanitized, ledgerFields, unknownFields: fatalFields };
}

/**
 * 对行程载荷做入口 CRS 归一化（**不可变**，只处理 `places` 数组）。
 *
 * 上游（AI 生成 / 客户端 / MCP）可能返回显式声明 WGS-84 的坐标；
 * 入口转成 GCJ-02 后全链路不做坐标系换算。未标记 / unknown 一律原样保留。
 *
 * @param payload 已净化的行程载荷。
 * @returns 归一化后的载荷（原对象不被修改）。
 */
export function normalizeTripPayloadCrs(payload: Record<string, unknown>): Record<string, unknown> {
  const places = payload['places'];
  if (!Array.isArray(places)) return payload;
  const normalized = normalizeTripCrs({ places: places as CrsPlaceLike[] });
  return { ...payload, places: normalized.places };
}

/** 安全推导阶段（数据不完整时降级为空数组，不让导入整体失败）。 */
function safeDerivePhases(data: TripData): Phase[] {
  try {
    return derivePhasesForTrip(data);
  } catch {
    return [];
  }
}
