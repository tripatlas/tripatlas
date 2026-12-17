/**
 * 行程域服务。
 *
 * 【行程域 ≠ 记账域】导入只覆盖行程域；账单永不被导入影响（上传 HTML 与 App 数据的双向同步（谁是真源））。
 * 【幂等】 接受 `client_mutation_id`，重复提交返回首次结果。
 */
import { fingerprintTripData, prepareTripPayload, validateTripShape } from '@tripatlas/core';
import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core';
import type { Phase, TripData } from '@tripatlas/core';

import type { Database } from '../../db/driver/types.js';
import { runCore } from '../../lib/coreErrors.js';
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
  display_order: number;
  source: string;
  import_level: string;
  derived_from_version_id: string | null;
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

export {
  LEDGER_DOMAIN_FIELDS,
  normalizeTripPayloadCrs,
  sanitizeTripPayload,
  type TripPayloadSanitization,
} from '@tripatlas/core/itinerary';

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
    display_order: row.display_order ?? row.version_no,
    source: row.source,
    import_level: row.import_level,
    derived_from_version_id: row.derived_from_version_id ?? null,
    note: row.note ?? null,
    fingerprint: row.fingerprint,
    contract_version: row.contract_version,
    renderer_version: row.renderer_version,
    is_active: row.is_active === 1,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

/**
 * 旧在线写入的 importLevel 缺省映射：空值统一回填为 `L0`。
 *
 * 新同步命令层仍按规范寄存器严格校验（缺失或非 L0–L3 拒绝），
 * 此处只服务旧 HTTP 路由与历史数据的兼容归一。
 */
function normalizeImportLevel(value: string | null | undefined): string {
  const normalized = typeof value === 'string' ? value.trim() : '';
  return normalized.length > 0 ? normalized : 'L0';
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
    data: activeRow ? parseJson<Record<string, unknown>>(activeRow.data_json, {}) : null,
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
    data: parseJson<Record<string, unknown>>(row.data_json, {}),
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
  // 共享核心入口规则：净化未知/记账域字段 → CRS 归一化 → 推导阶段。
  const { payload, phases, ledgerFields, unknownFields: fatalFields } = prepareTripPayload(
    input.payload,
  );
  if (fatalFields.length > 0) {
    throw AppError.validation(
      { unknown_fields: fatalFields },
      `导入载荷包含未知字段：${fatalFields.join(', ')}`,
    );
  }
  runCore(() => validateTripShape(payload));
  const fingerprint = fingerprintTripData(payload);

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
    // 先锁计划行，再算 MAX(version_no)+1：并发创建版本时不会分到同一个版本号。
    await deps.itinerary.lockPlan(planId);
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
      // 规范寄存器要求 importLevel 显式非空；旧 HTTP 写入缺省时按 L0 处理（结构与数据完整）。
      importLevel: normalizeImportLevel(input.import_level),
      importReportJson: JSON.stringify(importReport),
      derivedFromVersionId: null,
      note: input.note?.trim() ? input.note.trim() : null,
      createdBy: userId,
      createdAt,
    });
    // 【新版本即生效】导入 / 手改 / AI 采纳 / 回退都产生新版本，通过唯一切换点
    // plans.active_version_id 指向新版本；版本内容本身不可变。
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
  await deps.db.transaction(async () => {
    // 与版本创建 / 阶段更新共用同一计划行锁，避免删除与新建交错破坏「生效版本」。
    await deps.itinerary.lockPlan(planId);
    const row = await deps.itinerary.findByPlanAndId(planId, versionId, true);
    if (!row || row.deleted_at) return; // 幂等：不存在或已墓碑即视为已删除
    await deps.itinerary.delete(versionId);
    // 【生效版本必须一直有】删掉的正好是当前版本时，把剩下的最新版本顶上来；
    // 一条都不剩才清空指针 —— 否则分享页会读不到行程。
    const remaining = await deps.itinerary.listByPlan(planId);
    const next = remaining[0];
    if (next) {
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
  await deps.db.transaction(async () => {
    await deps.itinerary.lockPlan(planId);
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
  });
  return phases;
}


