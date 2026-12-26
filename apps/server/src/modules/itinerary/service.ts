/**
 * 行程域服务。
 *
 * 【行程域 ≠ 记账域】导入只覆盖行程域；账单永不被导入影响（上传 HTML 与 App 数据的双向同步（谁是真源））。
 * 【幂等】 接受 `client_mutation_id`，重复提交返回首次结果。
 */
import {
  applyTripOps,
  compileStoredTrip,
  computeDraftPlanSync,
  fingerprintTripData,
  isTripV1,
  mergeTripIssues,
  planDayCount,
  TripOpError,
  CONTRACT_VERSION,
  RENDERER_VERSION,
  type PlaceGeocoderPort,
  type StoredTripWithGeometryResult,
  type TripIssue,
} from '@tripatlas/core';
import type { Phase, Trip, TripData, TripOp } from '@tripatlas/core';

import type { Database, Row } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { runIdempotentWrite, WRITE_RECEIPT_OPERATIONS } from '../../lib/writeReceipts.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { persistPreparedOriginCoords, prepareTripWithPlanGeometry } from '../geo/tripGeometry.js';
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
  /** 可选地理编码器（服务端按配置装配；未配置离线降级）。 */
  placeGeocoder?: PlaceGeocoderPort | null;
  /** 候选最低置信度配置。 */
  geocodingMinConfidence?: number;
}

/** 行程存档种类。 */
export type ItineraryArchiveKind = 'named' | 'auto';

/** 自动存档触发原因。 */
export type ItineraryArchiveTrigger =
  | 'draft_apply'
  | 'archive_restore'
  | 'import_overwrite'
  | 'ai_direct_write'
  | 'mcp_direct_write';

/** 自动存档保留上限（最新 10 条）与最长保留期（30 天）。 */
export const AUTO_ARCHIVE_KEEP_LATEST = 10;
export const AUTO_ARCHIVE_MAX_AGE_DAYS = 30;

/** 自动存档触发原因对应的缺省存档名。 */
export const ARCHIVE_TRIGGER_LABELS: Readonly<Record<ItineraryArchiveTrigger, string>> = {
  draft_apply: '应用草稿前',
  archive_restore: '恢复存档前',
  import_overwrite: '导入覆盖前',
  ai_direct_write: 'AI 改写前',
  mcp_direct_write: 'MCP 修改前',
};

/** 行程版本摘要。 */
export interface ItineraryVersionSummary {
  id: string;
  /** 行种类；缺省视为编号版本（兼容旧 fixture）。 */
  kind?: 'version' | 'snapshot';
  /** 存档种类；非存档版本为 null。 */
  archive_kind?: ItineraryArchiveKind | null;
  /** 存档名称；非存档版本为 null。 */
  archive_name?: string | null;
  /** 自动存档触发原因；命名存档与非存档版本为 null。 */
  archive_trigger?: ItineraryArchiveTrigger | null;
  /** 编号版本号；快照不占编号，固定为 0。 */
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
  /** 行程作者态（唯一真源，编辑操作作用于它）。 */
  trip: Trip;
  /** 编译后的只读视图（渲染 / 分享用）。 */
  data: TripData;
  phases: Phase[];
  import_report: unknown;
}

/** 行程读取结果。 */
export interface ItineraryView {
  versions: ItineraryVersionSummary[];
  active: ItineraryVersionSummary | null;
  /** 行程作者态；无生效版本时为 null。 */
  trip: Trip | null;
  /** 编译后的只读视图；无生效版本时为 null。 */
  data: TripData | null;
  phases: Phase[];
}

/**
 * 行程版本行 → 摘要（**对外复用**：草稿域采纳后返回的「新版本摘要」用它，
 * 保证两个模块的版本摘要字段集合永远一致）。
 *
 * @param row 版本行。
 */
function asArchiveKind(value: string | null | undefined): ItineraryArchiveKind | null {
  return value === 'named' || value === 'auto' ? value : null;
}

function asArchiveTrigger(value: string | null | undefined): ItineraryArchiveTrigger | null {
  return value === 'draft_apply' ||
    value === 'archive_restore' ||
    value === 'import_overwrite' ||
    value === 'ai_direct_write' ||
    value === 'mcp_direct_write'
    ? value
    : null;
}

export function toVersionSummary(row: ItineraryVersionRow): ItineraryVersionSummary {
  return {
    id: row.id,
    kind: row.kind ?? 'version',
    archive_kind: asArchiveKind(row.archive_kind),
    archive_name: row.archive_name ?? null,
    archive_trigger: asArchiveTrigger(row.archive_trigger),
    version_no: row.version_no ?? 0,
    display_order: row.display_order ?? row.version_no ?? 0,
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

/** 把存储的行程编译成只读视图；损坏或旧格式数据直接报错。 */
function compileStoredRow(
  row: Pick<ItineraryVersionRow, 'data_json'>,
  plan: unknown,
): { trip: Trip; data: TripData; phases: Phase[] } {
  const raw = parseJson<unknown>(row.data_json, null);
  try {
    const compiled = compileStoredTrip(raw, plan);
    return { trip: compiled.trip, data: compiled.view, phases: compiled.phases };
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_compile_failed' },
      error instanceof Error ? error.message : '行程版本数据无法编译',
    );
  }
}

/** 读取阶段：优先保留版本上显式覆盖的阶段，否则用编译结果。 */
function resolvePhases(row: Pick<ItineraryVersionRow, 'phases_json'>, compiled: Phase[]): Phase[] {
  const stored = parseJson<Phase[]>(row.phases_json, []);
  return stored.length > 0 ? stored : compiled;
}

/**
 * 读取行程。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 */
export async function getItinerary(deps: ItineraryServiceDeps, planId: string): Promise<ItineraryView> {
  const plan = await deps.plans.findById(planId);
  if (!plan) throw AppError.notFound('计划不存在');
  const rows = await deps.itinerary.listByPlan(planId);
  const versions = rows.map(toVersionSummary);
  // 生效指针可能指向未封存快照；快照不出现在版本列表里，但它是当前内容。
  const activeRow = await deps.itinerary.findActive(planId);
  if (!activeRow) {
    return { versions, active: null, trip: null, data: null, phases: [] };
  }
  const compiled = compileStoredRow(activeRow, plan);
  return {
    versions,
    active: toVersionSummary(activeRow),
    trip: compiled.trip,
    data: compiled.data,
    phases: resolvePhases(activeRow, compiled.phases),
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
  const plan = await deps.plans.findById(planId);
  if (!plan) throw AppError.notFound('计划不存在');
  const compiled = compileStoredRow(row, plan);
  return {
    ...toVersionSummary(row),
    trip: compiled.trip,
    data: compiled.data,
    phases: resolvePhases(row, compiled.phases),
    import_report: parseJson<unknown>(row.import_report_json, null),
  };
}

/**
 * 回收未被引用的快照：保留当前生效快照与最新 1 条未被引用的快照；
 * 被引用（草稿基线/采纳、冻结分享、派生关系）的快照保留。存档不属于快照查询范围。
 */
async function gcUnreferencedSnapshots(
  deps: ItineraryServiceDeps,
  planId: string,
  activeId: string,
): Promise<void> {
  const snapshots = await deps.itinerary.listSnapshots(planId);
  if (snapshots.length === 0) return;
  const referenced = await deps.itinerary.listReferencedVersionIds(planId);
  let keptUnreferenced = false;
  for (const snapshot of snapshots) {
    if (snapshot.id === activeId || referenced.has(snapshot.id)) continue;
    if (!keptUnreferenced) {
      keptUnreferenced = true;
      continue;
    }
    await deps.itinerary.delete(snapshot.id);
  }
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
    /** 行程作者态整份（导入 / 恢复 / AI 采纳）。 */
    payload?: Record<string, unknown>;
    /** 相对基准版本的语义操作（就地编辑 / AI 补丁）。 */
    ops?: Record<string, unknown>[];
    source?: string;
    import_level?: string | null;
    import_report?: unknown;
    note?: string | null;
    client_mutation_id?: string;
    /** 基准 / 派生来源版本（ID）；与 expected_active_version_id 一起构成版本写入的版本标识。 */
    base_version_id?: string | null;
    /** 仅当当前生效指针等于该值时才允许写入（乐观并发校验；空值表示要求当前没有生效版本）。 */
    expected_active_version_id?: string | null;
    /** 写入种类：缺省 version 生成编号版本；snapshot 只更新未封存的当前内容。 */
    kind?: 'version' | 'snapshot';
  },
): Promise<ItineraryVersionView> {
  const hasOps = Array.isArray(input.ops);
  if (hasOps === (input.payload !== undefined)) {
    throw AppError.validation(
      { reason: 'payload_or_ops_required' },
      '创建版本必须且只能提供 payload（行程）或 ops 之一',
    );
  }
  const planRow = await deps.plans.findById(planId);
  if (!planRow) throw AppError.notFound('计划不存在');

  const kind: 'version' | 'snapshot' = input.kind === 'snapshot' ? 'snapshot' : 'version';
  let rawTrip: unknown;
  let derivedFrom = input.base_version_id ?? null;
  if (hasOps) {
    const baseRow = input.base_version_id
      ? await deps.itinerary.findByPlanAndId(planId, input.base_version_id, true)
      : await deps.itinerary.findActive(planId);
    if (!baseRow) {
      throw AppError.conflict(
        { reason: 'base_version_missing', base_version_id: input.base_version_id ?? null },
        input.base_version_id ? '基准行程版本不存在' : '当前计划还没有行程版本，无法应用编辑操作',
      );
    }
    // 派生关系只指向编号版本：基于快照的编辑归一到该快照的基线版本。
    derivedFrom =
      baseRow.kind === 'snapshot' ? (baseRow.derived_from_version_id ?? null) : baseRow.id;
    const baseTrip = parseJson<unknown>(baseRow.data_json, null);
    if (!isTripV1(baseTrip)) {
      throw AppError.validation({ reason: 'base_not_trip_v1' }, '基准版本不是行程作者态');
    }
    try {
      rawTrip = applyTripOps(baseTrip, input.ops as unknown as TripOp[]);
    } catch (error) {
      if (error instanceof TripOpError) {
        throw AppError.validation({ reason: 'trip_op_invalid' }, error.message);
      }
      throw error;
    }
  } else {
    rawTrip = input.payload;
    if (input.base_version_id) {
      const baseRow = await deps.itinerary.findByPlanAndId(planId, input.base_version_id, true);
      if (baseRow) {
        derivedFrom =
          baseRow.kind === 'snapshot' ? (baseRow.derived_from_version_id ?? null) : baseRow.id;
      }
    }
  }

  let prepared: StoredTripWithGeometryResult;
  try {
    prepared = await prepareTripWithPlanGeometry(deps, planRow, rawTrip);
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '行程校验未通过',
    );
  }
  const trip = prepared.trip;
  const view = prepared.view;
  const phases = prepared.phases;
  const fingerprint = fingerprintTripData(view);

  const reportInput =
    typeof input.import_report === 'object' && input.import_report !== null
      ? (input.import_report as Record<string, unknown>)
      : {};
  const existingIssues = Array.isArray(reportInput['issues']) ? (reportInput['issues'] as TripIssue[]) : [];
  const importReport: Record<string, unknown> = {
    ...reportInput,
    issues: mergeTripIssues(existingIssues, prepared.diagnostics.issues),
    geometry: prepared.diagnostics.geometry,
    origin_state: prepared.diagnostics.origin_state,
  };

  const versionId = newId('itin');
  const createdAt = nowIso();

  const writeVersion = async (): Promise<string> => {
    if (input.expected_active_version_id !== undefined) {
      const planRowNow = await deps.plans.findById(planId);
      const currentActiveId = planRowNow?.active_version_id ?? null;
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
    const currentActive = await deps.itinerary.findActive(planId);
    const gcSnapshots = (activeId: string): Promise<void> => gcUnreferencedSnapshots(deps, planId, activeId);
    // 导入覆盖与 AI/MCP 直接改写不经过草稿流程：覆盖当前有效内容前自动存档一份。
    const autoArchiveBeforeOverwrite = async (): Promise<void> => {
      const source = input.source ?? 'manual';
      const trigger: ItineraryArchiveTrigger | null =
        source === 'import'
          ? 'import_overwrite'
          : source === 'ai'
            ? 'ai_direct_write'
            : null;
      if (!trigger || !currentActive || currentActive.fingerprint === fingerprint) return;
      if (!isNonEmptyTripRow(currentActive)) return;
      await createAutoArchiveForCurrent(deps, planId, userId, trigger);
    };

    if (kind === 'snapshot') {
      if (!derivedFrom) {
        throw AppError.validation(
          { reason: 'snapshot_requires_version' },
          '当前还没有编号版本，无法保存未封存的修改',
        );
      }
      const baseline = await deps.itinerary.findByPlanAndId(planId, derivedFrom);
      if (!baseline) {
        throw AppError.conflict(
          { reason: 'base_version_missing', base_version_id: derivedFrom },
          '基线行程版本不存在，无法保存未封存的修改',
        );
      }
      // 改回基线内容：不新增快照，直接回到基线版本。
      if (fingerprint === baseline.fingerprint) {
        await deps.plans.setActiveVersion(planId, baseline.id);
        await gcSnapshots(baseline.id);
        return baseline.id;
      }
      if (currentActive?.kind === 'snapshot' && currentActive.fingerprint === fingerprint) {
        return currentActive.id;
      }
      await autoArchiveBeforeOverwrite();
      await persistPreparedOriginCoords(deps, planRow, prepared.origin_coords, {
        userId,
        platformRole: 'user',
        ip: 'system',
        userAgent: null,
        requestId: null,
      });
      await deps.itinerary.create({
        id: versionId,
        planId,
        kind: 'snapshot',
        versionNo: null,
        displayOrder: 0,
        dataJson: JSON.stringify(trip),
        phasesJson: JSON.stringify(phases),
        fingerprint,
        contractVersion: view.contract_version ?? CONTRACT_VERSION,
        rendererVersion: view.renderer_version ?? RENDERER_VERSION,
        source: input.source ?? 'manual',
        importLevel: normalizeImportLevel(input.import_level),
        importReportJson: JSON.stringify(importReport),
        derivedFromVersionId: derivedFrom,
        note: null,
        createdBy: userId,
        createdAt,
      });
      await deps.plans.setActiveVersion(planId, versionId);
      await gcSnapshots(versionId);
      return versionId;
    }

    // 编号版本：当前生效的已是同内容的编号版本时视为无变化，不生成新版本；
    // 若当前生效的是同内容快照，则把它封存成编号版本（里程碑）。
    if (currentActive?.kind !== 'snapshot' && currentActive?.fingerprint === fingerprint) {
      return currentActive.id;
    }
    await autoArchiveBeforeOverwrite();
    const versionNo = await deps.itinerary.nextVersionNo(planId);
    await persistPreparedOriginCoords(deps, planRow, prepared.origin_coords, {
      userId,
      platformRole: 'user',
      ip: 'system',
      userAgent: null,
      requestId: null,
    });
    await deps.itinerary.create({
      id: versionId,
      planId,
      kind: 'version',
      versionNo,
      dataJson: JSON.stringify(trip),
      phasesJson: JSON.stringify(phases),
      fingerprint,
      contractVersion: view.contract_version ?? CONTRACT_VERSION,
      rendererVersion: view.renderer_version ?? RENDERER_VERSION,
      source: input.source ?? 'import',
      // 规范寄存器要求 importLevel 显式非空；缺省时按 L0 固化。
      importLevel: normalizeImportLevel(input.import_level),
      importReportJson: JSON.stringify(importReport),
      derivedFromVersionId: derivedFrom,
      note: input.note?.trim() ? input.note.trim() : null,
      createdBy: userId,
      createdAt,
    });
    // 【新版本即生效】导入 / 手改 / AI 采纳 / 回退都产生新版本，通过唯一切换点
    // plans.active_version_id 指向新版本；版本内容本身不可变。
    await deps.plans.setActiveVersion(planId, versionId);
    await gcSnapshots(versionId);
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
    resolvedId = await deps.db.transaction(async () => {
      // 先锁计划行，再算 MAX(version_no)+1：并发创建版本时不会分到同一个版本号。
      await deps.itinerary.lockPlan(planId);
      return writeVersion();
    });
  }

  const row = await deps.itinerary.findByPlanAndId(planId, resolvedId);
  if (!row) throw AppError.notFound('行程版本不存在');
  // 出发地坐标已在本函数内持久化到 plans；重新读取计划上下文，返回视图也使用同一坐标。
  const freshPlan = (await deps.plans.findById(planId)) ?? planRow;
  const compiled = compileStoredRow(row, freshPlan);
  return {
    ...toVersionSummary(row),
    trip: compiled.trip,
    data: compiled.data,
    phases: resolvePhases(row, compiled.phases),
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
    if (row.kind === 'snapshot') {
      throw AppError.validation(
        { reason: 'snapshot_not_deletable' },
        '未封存的当前内容不是历史版本，不能删除',
      );
    }
    const activeRow = await deps.itinerary.findActive(planId);
    if (activeRow?.kind === 'snapshot' && activeRow.derived_from_version_id === versionId) {
      throw AppError.conflict(
        { reason: 'snapshot_baseline_in_use', version_id: versionId },
        '当前未封存内容基于该版本，不能删除',
      );
    }
    const wasActive = activeRow?.id === versionId || row.is_active === 1;
    await deps.itinerary.delete(versionId);
    if (!wasActive) return; // 删除非生效历史版本不移动指针（尤其当前生效的是未封存快照时）。
    // 【生效版本必须一直有】删掉的正好是当前版本时，把剩下的最新编号版本顶上来；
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
    // 生效的是快照时，派生版本归一到快照的基线编号版本（派生关系只指向编号版本）。
    const baseline =
      active.kind === 'snapshot' && active.derived_from_version_id
        ? await deps.itinerary.findByPlanAndId(planId, active.derived_from_version_id)
        : active;
    const derivedFromVersionId = baseline?.id ?? active.derived_from_version_id ?? null;
    await deps.itinerary.create({
      id: versionId,
      planId,
      kind: 'version',
      versionNo,
      dataJson: active.data_json,
      phasesJson: JSON.stringify(phases),
      fingerprint: active.fingerprint,
      contractVersion: active.contract_version,
      rendererVersion: active.renderer_version,
      source: active.source,
      importLevel: active.import_level,
      importReportJson: active.import_report_json,
      derivedFromVersionId,
      note: `阶段更新（派生自 v${baseline?.version_no ?? ''}）`,
      createdBy: userId,
      createdAt,
    });
    await deps.plans.setActiveVersion(planId, versionId);
  });
  return phases;
}



// ── 存档（命名 / 自动）、快照与派生存档元数据辅助 ──────────────────────

/** 操作者在计划内的成员身份（成员 id + 角色）。 */
interface OperatorMemberRow extends Row {
  member_id: string;
  role: string;
}

/** 解析当前账号在计划内的成员身份；缺省回退为账号 id 本身。 */
async function resolveOperatorMember(
  deps: Pick<ItineraryServiceDeps, 'db'>,
  planId: string,
  userId: string,
): Promise<{ memberId: string; role: string }> {
  const { rows } = await deps.db.query<OperatorMemberRow>(
    `SELECT m.member_id, m.role
       FROM plan_members m
       JOIN plan_member_accounts a
         ON a.plan_id = m.plan_id AND a.member_id = m.member_id
      WHERE m.plan_id = ? AND a.user_id = ? AND m.status = 'active'
      LIMIT 1`,
    [planId, userId],
  );
  const row = rows[0];
  return row ? { memberId: row.member_id, role: row.role } : { memberId: userId, role: 'participant' };
}

/** 读取计划行；不存在 404，回收站中 410。 */
async function requirePlanForItinerary(
  deps: Pick<ItineraryServiceDeps, 'plans'>,
  planId: string,
  allowDeleted = false,
): Promise<NonNullable<Awaited<ReturnType<PlanRepository['findById']>>>> {
  const plan = await deps.plans.findById(planId);
  if (!plan) throw AppError.notFound('计划不存在');
  if (plan.deleted_at && !allowDeleted) {
    throw new AppError(410, 'PLAN_DELETED', { plan_id: planId }, '该旅行在回收站中');
  }
  return plan;
}

/** 行程作者态是否非空：有任意一天或标题非空。 */
function isNonEmptyTripRow(row: Pick<ItineraryVersionRow, 'data_json'>): boolean {
  const parsed = parseJson<unknown>(row.data_json, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  const days = Array.isArray(record['days']) ? record['days'] : [];
  const title = typeof record['title'] === 'string' ? record['title'].trim() : '';
  return days.length > 0 || title.length > 0;
}

/** 插入一条存档副本行（不改生效指针与计划）。 */
async function insertArchiveRow(
  deps: Pick<ItineraryServiceDeps, 'itinerary' | 'db'>,
  planId: string,
  active: ItineraryVersionRow,
  options: {
    archiveKind: ItineraryArchiveKind;
    archiveName: string;
    archiveTrigger: ItineraryArchiveTrigger | null;
    source: string;
    note: string | null;
    createdBy: string;
    createdAt: string;
  },
): Promise<string> {
  const id = newId('itin');
  await deps.itinerary.create({
    id,
    planId,
    kind: 'snapshot',
    archiveKind: options.archiveKind,
    archiveName: options.archiveName,
    archiveTrigger: options.archiveTrigger,
    versionNo: null,
    displayOrder: 0,
    dataJson: active.data_json,
    phasesJson: active.phases_json,
    fingerprint: active.fingerprint,
    contractVersion: active.contract_version,
    rendererVersion: active.renderer_version,
    source: options.source,
    importLevel: active.import_level,
    importReportJson: active.import_report_json,
    derivedFromVersionId: active.derived_from_version_id ?? null,
    note: options.note,
    createdBy: options.createdBy,
    createdAt: options.createdAt,
  });
  return id;
}

/**
 * 自动存档折叠：插入自动存档后，删除超出最新 10 条以及早于 30 天的自动存档。
 * 命名存档不受影响；删除走墓碑（deleted_at）。
 */
async function pruneAutoArchives(
  deps: Pick<ItineraryServiceDeps, 'itinerary'>,
  planId: string,
  now: string,
): Promise<void> {
  const cutoff = Date.parse(now) - AUTO_ARCHIVE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const autos = (await deps.itinerary.listArchives(planId))
    .filter((row) => row.archive_kind === 'auto')
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  for (let index = 0; index < autos.length; index += 1) {
    const row = autos[index]!;
    if (index >= AUTO_ARCHIVE_KEEP_LATEST || Date.parse(row.created_at) < cutoff) {
      await deps.itinerary.delete(row.id);
    }
  }
}

/**
 * 将当前生效内容自动存档（调用方事务内执行；不改变当前生效指针与计划）。
 *
 * @returns 新自动存档行 id；当前无生效版本或内容为空时返回 null。
 */
export async function createAutoArchiveForCurrent(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  trigger: ItineraryArchiveTrigger,
): Promise<string | null> {
  const active = await deps.itinerary.findActive(planId);
  if (!active || !isNonEmptyTripRow(active)) return null;
  const operator = await resolveOperatorMember(deps, planId, userId);
  const now = nowIso();
  const id = await insertArchiveRow(deps, planId, active, {
    archiveKind: 'auto',
    archiveName: ARCHIVE_TRIGGER_LABELS[trigger],
    archiveTrigger: trigger,
    source: active.source,
    note: active.note ?? null,
    createdBy: operator.memberId,
    createdAt: now,
  });
  await pruneAutoArchives(deps, planId, now);
  return id;
}

/** 计划天数同步补丁（天数变化时返回 end_date / days，否则空对象）。 */
async function applyPlanDaySync(
  deps: ItineraryServiceDeps,
  planId: string,
  daysBefore: number,
  daysAfter: number,
): Promise<void> {
  const plan = await deps.plans.findById(planId);
  if (!plan) throw AppError.notFound('计划不存在');
  const { patch } = computeDraftPlanSync(
    { start_date: plan.start_date, end_date: plan.end_date, days: plan.days },
    daysBefore,
    daysAfter,
  );
  if (patch.end_date !== undefined || patch.days !== undefined) {
    const patchRecord: Record<string, unknown> = {};
    if (patch.end_date !== undefined) patchRecord['end_date'] = patch.end_date;
    if (patch.days !== undefined) patchRecord['days'] = patch.days;
    const updated = await deps.plans.update(planId, patchRecord, plan.revision);
    if (!updated) {
      throw AppError.conflict(
        { reason: 'revision_mismatch', expected_revision: plan.revision },
        '计划已被他人修改，请合并后再提交',
      );
    }
    return;
  }
  await deps.itinerary.bumpPlanRevision(planId, null);
}

/**
 * 列出计划的存档（命名与自动，最新在前）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 */
export async function listArchives(
  deps: ItineraryServiceDeps,
  planId: string,
): Promise<ItineraryVersionSummary[]> {
  await requirePlanForItinerary(deps, planId);
  const rows = await deps.itinerary.listArchives(planId);
  return rows.map(toVersionSummary);
}

/**
 * 创建命名存档：复制当前生效内容为不可变存档行，不改变当前行程与计划。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 操作者账号 id。
 * @param input 存档名称 / 备注 / 可选幂等键。
 */
export async function createArchive(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  input: { name: string; note?: string | null; client_mutation_id?: string },
): Promise<ItineraryVersionView> {
  const name = input.name?.trim();
  if (!name) throw AppError.validation({ reason: 'archive_name_required' }, '请填写存档名称');
  await requirePlanForItinerary(deps, planId);

  const writeArchive = async (): Promise<string> => {
    const active = await deps.itinerary.findActive(planId);
    if (!active) {
      throw AppError.validation({ reason: 'no_active_version' }, '当前还没有行程内容，无法创建存档');
    }
    const operator = await resolveOperatorMember(deps, planId, userId);
    const note = input.note?.trim() ? input.note.trim() : (active.note ?? null);
    return insertArchiveRow(deps, planId, active, {
      archiveKind: 'named',
      archiveName: name,
      archiveTrigger: null,
      source: 'manual',
      note,
      createdBy: operator.memberId,
      createdAt: nowIso(),
    });
  };

  let archiveId: string;
  if (input.client_mutation_id) {
    const outcome = await runIdempotentWrite(
      deps.db,
      {
        idempotencyKey: input.client_mutation_id,
        ownerId: userId,
        planId,
        operation: 'itinerary.create_archive',
      },
      writeArchive,
      { lock: async () => { await deps.itinerary.lockPlan(planId); } },
    );
    archiveId = outcome.resultId;
  } else {
    archiveId = await deps.db.transaction(async () => {
      await deps.itinerary.lockPlan(planId);
      return writeArchive();
    });
  }
  return getVersion(deps, planId, archiveId);
}

/**
 * 恢复存档：先自动存档当前内容（非空时），再把存档内容落为新的当前快照。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 操作者账号 id。
 * @param archiveId 存档 id。
 * @param input 可选幂等键。
 * @returns 新当前内容详情与恢复前自动存档 id。
 */
export async function restoreArchive(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  archiveId: string,
  input: { client_mutation_id?: string } = {},
): Promise<{ version: ItineraryVersionView; auto_archive_id: string | null }> {
  await requirePlanForItinerary(deps, planId);
  let autoArchiveId: string | null = null;

  const writeRestore = async (): Promise<string> => {
    autoArchiveId = null;
    await requirePlanForItinerary(deps, planId);
    const archive = await deps.itinerary.findByPlanAndId(planId, archiveId);
    if (!archive || !archive.archive_kind) throw AppError.notFound('存档不存在');
    const active = await deps.itinerary.findActive(planId);
    if (active && active.fingerprint === archive.fingerprint) {
      return active.id;
    }

    // 先自动存档当前内容（非空时），再以存档内容创建新的当前快照。
    if (active && isNonEmptyTripRow(active)) {
      const operator = await resolveOperatorMember(deps, planId, userId);
      const now = nowIso();
      autoArchiveId = await insertArchiveRow(deps, planId, active, {
        archiveKind: 'auto',
        archiveName: ARCHIVE_TRIGGER_LABELS.archive_restore,
        archiveTrigger: 'archive_restore',
        source: active.source,
        note: active.note ?? null,
        createdBy: operator.memberId,
        createdAt: now,
      });
      await pruneAutoArchives(deps, planId, now);
    }

    const operator = await resolveOperatorMember(deps, planId, userId);
    const versionId = newId('itin');
    await deps.itinerary.create({
      id: versionId,
      planId,
      kind: 'snapshot',
      archiveKind: null,
      archiveName: null,
      archiveTrigger: null,
      versionNo: null,
      displayOrder: 0,
      dataJson: archive.data_json,
      phasesJson: archive.phases_json,
      fingerprint: archive.fingerprint,
      contractVersion: archive.contract_version,
      rendererVersion: archive.renderer_version,
      source: 'restore',
      importLevel: archive.import_level,
      importReportJson: archive.import_report_json,
      derivedFromVersionId: active?.id ?? null,
      note: `恢复存档「${archive.archive_name ?? '存档'}」`,
      createdBy: operator.memberId,
      createdAt: nowIso(),
    });
    await deps.plans.setActiveVersion(planId, versionId);

    const freshPlan = await requirePlanForItinerary(deps, planId);
    const daysBefore = active
      ? compileStoredRow(active, freshPlan).trip.days.length
      : planDayCount({ start_date: freshPlan.start_date, end_date: freshPlan.end_date, days: freshPlan.days });
    const daysAfter = compileStoredRow(archive, freshPlan).trip.days.length;
    await applyPlanDaySync(deps, planId, daysBefore, daysAfter);
    return versionId;
  };

  let versionId: string;
  if (input.client_mutation_id) {
    const outcome = await runIdempotentWrite(
      deps.db,
      {
        idempotencyKey: input.client_mutation_id,
        ownerId: userId,
        planId,
        operation: 'itinerary.restore_archive',
      },
      writeRestore,
      { lock: async () => { await deps.itinerary.lockPlan(planId); } },
    );
    versionId = outcome.resultId;
    if (outcome.replay) autoArchiveId = null;
  } else {
    versionId = await deps.db.transaction(async () => {
      await deps.itinerary.lockPlan(planId);
      return writeRestore();
    });
  }
  const version = await getVersion(deps, planId, versionId);
  return { version, auto_archive_id: autoArchiveId };
}

/**
 * 将自动存档保留为命名存档（永久保留，不再被自动清理）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 操作者账号 id。
 * @param archiveId 自动存档 id。
 * @param input 新存档名。
 */
export async function promoteArchive(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  archiveId: string,
  input: { name: string },
): Promise<ItineraryVersionView> {
  const name = input.name?.trim();
  if (!name) throw AppError.validation({ reason: 'archive_name_required' }, '请填写存档名称');
  await requirePlanForItinerary(deps, planId);
  await deps.db.transaction(async () => {
    await deps.itinerary.lockPlan(planId);
    const archive = await deps.itinerary.findByPlanAndId(planId, archiveId);
    if (!archive || !archive.archive_kind) throw AppError.notFound('存档不存在');
    if (archive.archive_kind !== 'auto') {
      throw AppError.validation({ reason: 'not_auto_archive' }, '只有自动存档可以保留为命名存档');
    }
    await deps.itinerary.updateArchive(archiveId, {
      archiveKind: 'named',
      archiveName: name,
      archiveTrigger: null,
    });
  });
  return getVersion(deps, planId, archiveId);
}

/**
 * 删除存档（墓碑）：仅存档创建者或计划所有者/管理员可删除。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 操作者账号 id。
 * @param archiveId 存档 id。
 */
export async function deleteArchive(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  archiveId: string,
): Promise<void> {
  await requirePlanForItinerary(deps, planId);
  await deps.db.transaction(async () => {
    await deps.itinerary.lockPlan(planId);
    const archive = await deps.itinerary.findByPlanAndId(planId, archiveId);
    if (!archive || !archive.archive_kind) throw AppError.notFound('存档不存在');
    const operator = await resolveOperatorMember(deps, planId, userId);
    const isOwnerOrAdmin = operator.role === 'owner' || operator.role === 'admin';
    const isCreator =
      archive.created_by !== null &&
      (archive.created_by === operator.memberId || archive.created_by === userId);
    if (!isOwnerOrAdmin && !isCreator) {
      throw AppError.forbidden(
        { reason: 'archive_delete_forbidden', archive_id: archiveId },
        '只有存档创建者或计划所有者/管理员可以删除存档',
      );
    }
    await deps.itinerary.delete(archiveId);
  });
}

/**
 * 从行程作者态创建新的当前快照（不产生编号版本）。
 *
 * 草稿应用使用：预置校验/坐标解析与编号版本一致，写入 kind='snapshot' 行并把生效指针
 * 指向它，再回收未引用快照；计划日期同步与 revision 递增由调用方在同一事务内完成。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param userId 操作者账号 id。
 * @param input 行程作者态、来源、备注、派生基线与导入级别。
 */
export async function createSnapshotVersion(
  deps: ItineraryServiceDeps,
  planId: string,
  userId: string,
  input: {
    trip: unknown;
    source?: string;
    note?: string | null;
    derivedFromVersionId?: string | null;
    importLevel?: string | null;
    importReport?: unknown;
  },
): Promise<ItineraryVersionView> {
  const planRow = await deps.plans.findById(planId);
  if (!planRow) throw AppError.notFound('计划不存在');

  let prepared: StoredTripWithGeometryResult;
  try {
    prepared = await prepareTripWithPlanGeometry(deps, planRow, input.trip);
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '行程校验未通过',
    );
  }
  const trip = prepared.trip;
  const view = prepared.view;
  const phases = prepared.phases;
  const fingerprint = fingerprintTripData(view);
  const reportInput =
    typeof input.importReport === 'object' && input.importReport !== null
      ? (input.importReport as Record<string, unknown>)
      : {};
  const existingIssues = Array.isArray(reportInput['issues']) ? (reportInput['issues'] as TripIssue[]) : [];
  const importReport: Record<string, unknown> = {
    ...reportInput,
    issues: mergeTripIssues(existingIssues, prepared.diagnostics.issues),
    geometry: prepared.diagnostics.geometry,
    origin_state: prepared.diagnostics.origin_state,
  };
  const versionId = newId('itin');
  const createdAt = nowIso();
  const note = input.note?.trim() ? input.note.trim() : null;

  await deps.db.transaction(async () => {
    await deps.itinerary.lockPlan(planId);
    await persistPreparedOriginCoords(deps, planRow, prepared.origin_coords, {
      userId,
      platformRole: 'user',
      ip: 'system',
      userAgent: null,
      requestId: null,
    });
    await deps.itinerary.create({
      id: versionId,
      planId,
      kind: 'snapshot',
      archiveKind: null,
      archiveName: null,
      archiveTrigger: null,
      versionNo: null,
      displayOrder: 0,
      dataJson: JSON.stringify(trip),
      phasesJson: JSON.stringify(phases),
      fingerprint,
      contractVersion: view.contract_version ?? CONTRACT_VERSION,
      rendererVersion: view.renderer_version ?? RENDERER_VERSION,
      source: input.source ?? 'manual',
      importLevel: normalizeImportLevel(input.importLevel),
      importReportJson: JSON.stringify(importReport),
      derivedFromVersionId: input.derivedFromVersionId ?? null,
      note,
      createdBy: userId,
      createdAt,
    });
    await deps.plans.setActiveVersion(planId, versionId);
    await gcUnreferencedSnapshots(deps, planId, versionId);
  });

  return getVersion(deps, planId, versionId);
}

