/**
 * 行程域服务。
 *
 * 【行程域 ≠ 记账域】导入只覆盖行程域；账单永不被导入影响（上传 HTML 与 App 数据的双向同步（谁是真源））。
 * 【幂等】 接受 `client_mutation_id`，重复提交返回首次结果。
 */
import { derivePhasesFromStays, fingerprintTripData, prepareTripPayload, validateTripShape } from '@tripatlas/core';
import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core';
import type { Phase, StayCard, TripData } from '@tripatlas/core';

import type { Database } from '../../db/driver/types.js';
import { runCore } from '../../lib/coreErrors.js';
import { AppError } from '../../lib/errors.js';
import { runIdempotentWrite, WRITE_RECEIPT_OPERATIONS } from '../../lib/writeReceipts.js';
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
 * 在线 HTTP 写入的 importLevel 缺省归一：未提供时固定为 `L0`。
 *
 * 同步命令层按规范寄存器严格校验（缺失或非 L0–L3 拒绝），
 * 在线 HTTP 路由保持表单缺省时的写入行为。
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
    /** Trip v3 作者态（AI 生成/采纳/编辑时随编译视图一起落库）。 */
    author_v3?: Record<string, unknown> | null;
    source?: string;
    import_level?: string | null;
    import_report?: unknown;
    note?: string | null;
    client_mutation_id?: string;
    /** 基准 / 派生来源版本（ID）；与 expected_active_version_id 一起构成版本写入的版本标识。 */
    base_version_id?: string | null;
    /** 仅当当前生效指针等于该值时才允许写入（乐观并发校验；空值表示要求当前没有生效版本）。 */
    expected_active_version_id?: string | null;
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
  // Trip v3 编译视图：阶段直接由住宿分站卡（stays）推导，与卡片晚数一一对应；
  // 不再用旧版「扫描 segments 猜住宿基地」去覆盖编译结果。
  const storedPhases: Phase[] =
    input.author_v3 && Array.isArray((payload as { stays?: unknown }).stays)
      ? derivePhasesFromStays(
          (payload as { stays: StayCard[] }).stays,
          Array.isArray((payload as { days?: unknown }).days) ? (payload as { days: unknown[] }).days.length : 0,
        )
      : phases;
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

  const writeVersion = async (): Promise<string> => {
    if (input.expected_active_version_id !== undefined) {
      const planRow = await deps.plans.findById(planId);
      const currentActiveId = planRow?.active_version_id ?? null;
      const expected = input.expected_active_version_id ?? null;
      if (currentActiveId !== expected) {
        throw AppError.conflict(
          {
            reason: 'active_version_mismatch',
            expected_active_version_id: expected,
            current_active_version_id: currentActiveId,
          },
          '当前生效行程版本已变化，请刷新后重试',
        );
      }
    }
    if (input.base_version_id) {
      const baseRow = await deps.itinerary.findByPlanAndId(planId, input.base_version_id, true);
      if (!baseRow) {
        throw AppError.conflict(
          { reason: 'base_version_missing', base_version_id: input.base_version_id },
          '基准行程版本不存在',
        );
      }
    }
    const versionNo = await deps.itinerary.nextVersionNo(planId);
    await deps.itinerary.create({
      id: versionId,
      planId,
      versionNo,
      dataJson: JSON.stringify(payload),
      authorJson: input.author_v3 ? JSON.stringify(input.author_v3) : null,
      phasesJson: JSON.stringify(storedPhases),
      fingerprint,
      contractVersion: typeof payload['contract_version'] === 'string' ? (payload['contract_version'] as string) : CONTRACT_VERSION,
      rendererVersion: typeof payload['renderer_version'] === 'string' ? (payload['renderer_version'] as string) : RENDERER_VERSION,
      source: input.source ?? 'import',
      // 规范寄存器要求 importLevel 显式非空；在线 HTTP 写入缺省时按 L0 固化（结构与数据完整）。
      importLevel: normalizeImportLevel(input.import_level),
      importReportJson: JSON.stringify(importReport),
      derivedFromVersionId: input.base_version_id ?? null,
      note: input.note?.trim() ? input.note.trim() : null,
      createdBy: userId,
      createdAt,
    });
    // 【新版本即生效】导入 / 手改 / AI 采纳 / 回退都产生新版本，通过唯一切换点
    // plans.active_version_id 指向新版本；版本内容本身不可变。
    await deps.plans.setActiveVersion(planId, versionId);
    return versionId;
  };

  let resolvedId = versionId;
  if (input.client_mutation_id) {
    const outcome = await runIdempotentWrite(
      deps.db,
      {
        idempotencyKey: input.client_mutation_id,
        ownerId: userId,
        planId,
        operation: WRITE_RECEIPT_OPERATIONS.itineraryCreateVersion,
      },
      writeVersion,
      // 先锁计划行再确认回执：并发创建版本时不会分到同一个版本号，也不会重复落库。
      { lock: async () => { await deps.itinerary.lockPlan(planId); } },
    );
    resolvedId = outcome.resultId;
  } else {
    await deps.db.transaction(async () => {
      // 先锁计划行，再算 MAX(version_no)+1：并发创建版本时不会分到同一个版本号。
      await deps.itinerary.lockPlan(planId);
      await writeVersion();
    });
  }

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
 * 更新阶段定义（乐观锁）—— **不原地修改旧版本**。
 *
 * 阶段更新会创建一个新的派生版本（`derived_from_version_id = 旧生效版本 id`），
 * 复制当前生效版本的数据与其他元数据并写入新的阶段，然后通过唯一的
 * `plans.active_version_id` 指针切换到新版本；旧版本内容保持不变（冻结分享、
 * 草稿基线与历史版本读取都不受影响）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param phases 阶段数组。
 * @param revision 乐观锁版本。
 * @param userId 操作者用户 id（写入新版本 created_by；可空以兼容内部调用）。
 */
export async function setPhases(
  deps: ItineraryServiceDeps,
  planId: string,
  phases: Phase[],
  revision: number | null,
  userId: string | null = null,
): Promise<Phase[]> {
  const versionId = newId('itin');
  const createdAt = nowIso();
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
    const versionNo = await deps.itinerary.nextVersionNo(planId);
    await deps.itinerary.create({
      id: versionId,
      planId,
      versionNo,
      dataJson: active.data_json,
      authorJson: active.author_json ?? null,
      phasesJson: JSON.stringify(phases),
      fingerprint: active.fingerprint,
      contractVersion: active.contract_version,
      rendererVersion: active.renderer_version,
      source: active.source,
      importLevel: active.import_level,
      importReportJson: active.import_report_json,
      derivedFromVersionId: active.id,
      note: `阶段更新（派生自 v${active.version_no}）`,
      createdBy: userId,
      createdAt,
    });
    await deps.plans.setActiveVersion(planId, versionId);
  });
  return phases;
}


