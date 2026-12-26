/**
 * 草稿域服务（草稿与提案）。
 *
 * 【核心不变量】草稿**永远不写真源**：
 * - 创建 / 打回都不产生 `itinerary_versions` 行 → 不进版本列表、不出现在分享页、
 * 不影响任何现有读取路径；
 * - 只有「采纳」才由行程域 `createVersion` 落一个**新版本**（`source = 'ai'`，
 * `note = 采纳自草稿（基于 vN）`），人确认才生效（规格 §2.5）。
 *
 * 【载荷口径复用】草稿的 `payload` 存行程作者态，必须通过与落版本**同一套**校验 ——
 * 这里直接复用共享的 `prepareStoredTrip`，读取时再编译成只读视图。
 *
 * 【TTL 30 天】过期不是错误状态，而是**时间推导**：
 * - 读取（GET）→ `200` + `status: 'expired'` / `expired: true`；
 * - 写入（adopt / reject）→ `410 DRAFT_EXPIRED`「草稿已过期（保留 30 天）」。
 */
import {
  DRAFT_SOURCE_CHANNELS,
  DRAFT_STATUSES,
  DRAFT_TTL_DAYS,
  buildDraftConflict,
  compileStoredTrip,
  computeDraftPlanSync,
  countDraftReviewIssues,
  isDraftExpired,
  isDraftReviewIssue,
  planDayCount,
  isTripV1,
  mergeTripIssues,
  normalizeTripCoords,
  type DraftConflict,
  type DraftGeometryOutcome,
  type DraftGeometryPlaceResult,
  type DraftGeometryReport,
  type DraftIssue,
  type DraftPlanSync,
  type DraftSourceChannel,
  type DraftStatus,
  type ResolveReportEntry,
  type StoredTripWithGeometryResult,
  type Trip,
  type TripData,
} from '@tripatlas/core';
import {
  diffTrips,
  mergeTripDraft,
  tripValuesEqual,
  unresolvedMergeConflicts,
  type TripDiff,
  type TripMergeConflict,
} from '@tripatlas/core/edit';

import type { Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { addDaysIso, newId, nowIso } from '../../lib/ids.js';
import { writeAudit } from '../../lib/audit.js';
import { runIdempotentWrite, WRITE_RECEIPT_OPERATIONS } from '../../lib/writeReceipts.js';
import {
  persistPreparedOriginCoords,
  prepareTripWithPlanGeometry,
} from '../geo/tripGeometry.js';
import {
  createAutoArchiveForCurrent,
  createSnapshotVersion,
  createVersion,
  getVersion,
  toVersionSummary,
  type ItineraryServiceDeps,
  type ItineraryVersionSummary,
  type ItineraryVersionView,
} from '../itinerary/service.js';
import type { ItineraryVersionRow } from '../itinerary/repository.js';
import type { MemberRepository } from '../members/repository.js';
import type { PlanRow } from '../plans/repository.js';
import { DraftRepository, type DraftRow } from './repository.js';

/** 对外可见的状态（含由时间推导出的 `expired`）。 */
export type DraftEffectiveStatus = DraftStatus | 'expired';

export {
  DRAFT_SOURCE_CHANNELS,
  DRAFT_STATUSES,
  DRAFT_TTL_DAYS,
  type DraftConflict,
  type DraftIssue,
  type DraftSourceChannel,
  type DraftStatus,
};

/** 草稿摘要（列表项）。 */
export interface DraftSummary {
  id: string;
  plan_id: string;
  /** 草稿行程标题（列表辨认用；没有标题时为空字符串）。 */
  title: string;
  /** 基准版本 ID（草稿基线/冲突/diff 的唯一依据；首版草稿为 null）。 */
  base_version_id: string | null;
  /** 基准版本号（仅用于展示）。 */
  base_version_no: number;
  status: DraftEffectiveStatus;
  source_channel: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  /** 是否已过期（仅 `pending` 会过期）。 */
  expired: boolean;
  adopted_version_id: string | null;
  /** 评审页可见的留意项条数（不含坐标解析类提示；列表不返回全文，详情才有）。 */
  issues_count: number;
  /** 行程内容摘要（列表卡片展示用）。 */
  trip_summary: { days: number; places: number; budget_items: number };
}

/** 草稿详情（`GET /api/drafts/:id`）。 */
export interface DraftView extends DraftSummary {
  /** 编译后的只读视图（渲染 / 对比用）。 */
  payload: TripData;
  /** 行程作者态（唯一真源）。 */
  trip: Trip;
  /** 提示项全文。 */
  issues: DraftIssue[];
  /** 打回时给 AI 的回话。 */
  reply: string | null;
  /** AI 提交草稿时附带的修改说明（评审页展示）。 */
  ai_reply: string | null;
  created_by: string | null;
  /** 基准版本落后于当前版本时的冲突信息。 */
  conflict: DraftConflict | null;
  /**
   * 与基准版本的结构化差异；首版草稿（base_version_id 为 null）或基准版本已不存在时为 `null`。
   * 首版没有“改前”，评审页不展示任何对比。
   */
  diff: TripDiff | null;
  /** 基准落后于当前版本时，当前版本与草稿的差异（用户真正会覆盖的内容）；无冲突时为 `null`。 */
  conflict_diff: TripDiff | null;
  /** 采纳后计划返回日期/天数将如何同步；无需同步时为 null。 */
  plan_sync: DraftPlanSync | null;
}

/** 创建草稿的响应（`POST /api/plans/:planId/drafts`）。 */
export interface DraftCreated {
  id: string;
  plan_id: string;
  base_version_id: string | null;
  /** 基准版本号（仅用于展示）。 */
  base_version_no: number;
  status: DraftStatus;
  created_at: string;
  updated_at: string;
  expires_at: string;
  conflict: DraftConflict | null;
}

/** 应用预览结果（`POST /api/drafts/:draftId/apply-preview`）。 */
export interface DraftApplyPreviewWire {
  draft_id: string;
  base_version_id: string | null;
  current_version_id: string | null;
  merged_trip: Trip;
  identical_to_current: boolean;
  conflicts: TripMergeConflict[];
  unresolved_paths: string[];
  no_base: boolean;
}

/** 应用结果（`POST /api/drafts/:draftId/apply`）。 */
export interface DraftApplyResultWire {
  draft: DraftView;
  version: ItineraryVersionView;
  auto_archive_id: string | null;
  conflicts: TripMergeConflict[];
  identical_to_current: boolean;
}

/** 采纳结果。 */
export interface DraftAdoption {
  /** 采纳后的草稿详情（`status = 'adopted'`）。 */
  draft: DraftView;
  /** 落成的新版本摘要。 */
  version: ItineraryVersionSummary;
}

/** 审计所需的操作者信息（与 `members` 域同形）。 */
export interface DraftActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

/** 草稿服务依赖（**包含**行程域依赖 —— 采纳走行程域落版本）。 */
export interface DraftServiceDeps extends ItineraryServiceDeps {
  /** 草稿仓储。 */
  drafts: DraftRepository;
  /** 成员仓储（已绑定计划写出发地坐标时解析命令操作者成员）。 */
  members?: Pick<MemberRepository, 'findByPlanAndUser'>;
}

/** 创建草稿入参。 */
export interface DraftCreateInput {
  /** 行程作者态（唯一真源；采纳后原样落库）。 */
  trip: Record<string, unknown>;
  /** 来源通道。 */
  source_channel: DraftSourceChannel;
  /** 基准版本 ID；省略或 null 时默认当前生效版本（无版本时为首版草稿）。 */
  base_version_id?: string | null;
  /** 导入 / 接入侧的提示项。 */
  issues?: DraftIssue[];
  /** AI 提交草稿时附带的修改说明（最多 2000 字）。 */
  ai_reply?: string;
  /** 幂等键。 */
  client_mutation_id?: string;
  /**
   * 内部：是否信任输入里已有的坐标（默认 true）。
   */
  trustExistingCoords?: boolean;
  /** 是否把模型坐标作为可用坐标保留并标记 source:'ai'（AI 生成草稿传 true）。 */
  model_coords?: boolean;
  /** 是否暂不调用地理编码服务（AI 生成草稿传 true，保留模型坐标并等待按需解析）。 */
  defer_geocoding?: boolean;
}

/** 草稿坐标补全 / 重新解析入参（与 `@tripatlas/core/contracts` 同构）。 */
export type DraftGeometryInput =
  | { action: 'resolve' }
  | { action: 'resolve_approximate' }
  | { action: 'resolve_place'; place_key: string }
  | { action: 'set_coords'; place_key: string; lat: number; lng: number }
  | { action: 'clear_coords'; place_key: string };

/** 安全解析 JSON。 */
function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 解析 `issues` 列（脏数据降级为空数组，不让读取整体失败）。 */
function parseIssues(text: string | null | undefined): DraftIssue[] {
  const parsed = parseJson<unknown>(text, []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item): DraftIssue | null => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const record = item as Record<string, unknown>;
      const severity = record['severity'] === 'blocking' || record['severity'] === 'warn' ? record['severity'] : 'warn';
      const code = typeof record['code'] === 'string' ? record['code'] : 'UNKNOWN';
      const path = typeof record['path'] === 'string' ? record['path'] : '';
      const message = typeof record['message'] === 'string' ? record['message'] : '';
      if (!message) return null;
      return { severity, code, path, message };
    })
    .filter((item): item is DraftIssue => item !== null);
}

/** 从草稿载荷里取标题（行程的 title；脏数据降级为空字符串）。 */
function draftTitleOf(row: DraftRow): string {
  const payload = parseJson<unknown>(row.payload, null);
  return isTripV1(payload) ? payload.title.trim() : '';
}

/** 从草稿载荷里取行程摘要（行程编译后统计；脏数据降级为 0）。 */
function draftTripSummaryOf(
  row: DraftRow,
  plan?: unknown,
): { days: number; places: number; budget_items: number } {
  const payload = parseJson<unknown>(row.payload, null);
  if (!isTripV1(payload)) return { days: 0, places: 0, budget_items: 0 };
  if (plan !== undefined) {
    try {
      const compiled = compileStoredTrip(payload, plan);
      return {
        days: compiled.view.days.length,
        places: compiled.view.places.length,
        budget_items: compiled.view.budget_items.length,
      };
    } catch {
      // 回退为 v1 结构统计
    }
  }
  return { days: payload.days.length, places: Object.keys(payload.places).length, budget_items: 0 };
}

/** 把存储的行程编译成只读视图。 */
function compileDraftPayload(raw: string, plan: unknown): { trip: Trip; data: TripData } {
  const parsed = parseJson<unknown>(raw, null);
  try {
    const compiled = compileStoredTrip(parsed, plan);
    return { trip: compiled.trip, data: compiled.view };
  } catch (error) {
    throw AppError.validation(
      { reason: 'draft_not_trip_v1' },
      error instanceof Error ? error.message : '草稿不是有效的行程数据',
    );
  }
}

// ── 构造响应 ───────────────────────────────────────────────────────────

/** 行 → 摘要。 */
function toSummary(row: DraftRow, at: string, plan?: unknown): DraftSummary {
  const expired = isDraftExpired(row.status, row.expires_at, at);
  return {
    id: row.id,
    plan_id: row.plan_id,
    title: draftTitleOf(row),
    base_version_id: row.base_version_id ?? null,
    base_version_no: Number(row.version_no),
    status: expired ? 'expired' : (row.status as DraftStatus),
    source_channel: row.source_channel,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
    expired,
    adopted_version_id: row.adopted_version_id ?? null,
    issues_count: countDraftReviewIssues(parseIssues(row.issues)),
    trip_summary: draftTripSummaryOf(row, plan),
  };
}

/**
 * 草稿冲突判定：按版本 ID 比较基准版本是否仍是当前生效版本；
 * 数字版本号仅随冲突返回用于展示。
 */
function draftConflictOf(
  baseVersionId: string | null,
  currentVersionId: string | null,
  baseVersionNo: number,
  currentVersionNo: number,
): DraftConflict | null {
  return buildDraftConflict(baseVersionId, currentVersionId, baseVersionNo, currentVersionNo);
}

/**
 * 行 → 详情（含 `conflict` / `diff` / `conflict_diff`）。
 *
 * 首版草稿（base_version_id 为 null）没有“改前”，差异恒为 `null`，绝不拿空行程伪造对比。
 *
 * @param deps 依赖。
 * @param row 草稿行。
 */
async function toView(deps: DraftServiceDeps, row: DraftRow): Promise<DraftView> {
  const at = nowIso();
  const plan = await deps.plans.findById(row.plan_id);
  if (!plan) throw AppError.notFound('计划不存在');
  const summary = toSummary(row, at, plan);
  const versions = await deps.itinerary.listByPlan(row.plan_id);
  const active = await deps.itinerary.findActive(row.plan_id);
  const currentRow = active ?? versions[0];
  const currentVersionNo = Number(currentRow?.version_no ?? 0);
  const currentVersionId = currentRow?.id ?? null;
  const draftCompiled = compileDraftPayload(row.payload, plan);

  let baseline: ItineraryVersionRow | undefined;
  if (summary.base_version_id) {
    // 基准版本可能已被墓碑：按 id 仍可读取历史内容用于 diff（与冻结分享口径一致）。
    baseline = await deps.itinerary.findByPlanAndId(row.plan_id, summary.base_version_id, true);
  }
  const conflict = draftConflictOf(
    summary.base_version_id,
    currentVersionId,
    summary.base_version_no,
    currentVersionNo,
  );
  const baselineData = baseline ? compileDraftPayload(baseline.data_json, plan).data : null;
  const currentData =
    conflict && currentRow ? compileDraftPayload(currentRow.data_json, plan).data : null;
  const daysBefore = currentRow
    ? compileDraftPayload(currentRow.data_json, plan).data.days.length
    : planDayCount({ start_date: plan.start_date, end_date: plan.end_date, days: plan.days });
  const planSync = computeDraftPlanSync(
    { start_date: plan.start_date, end_date: plan.end_date, days: plan.days },
    daysBefore,
    draftCompiled.trip.days.length,
  ).sync;

  return {
    ...summary,
    payload: draftCompiled.data,
    trip: draftCompiled.trip,
    issues: parseIssues(row.issues),
    reply: row.reply ?? null,
    ai_reply: row.ai_reply ?? null,
    created_by: row.created_by ?? null,
    conflict,
    diff: baselineData ? diffTrips(baselineData, draftCompiled.data) : null,
    conflict_diff: currentData ? diffTrips(currentData, draftCompiled.data) : null,
    plan_sync: planSync.will_update ? planSync : null,
  };
}

/** 过期草稿的写操作统一错误（410 + 中文提示）。 */
function expiredError(row: DraftRow): AppError {
  return AppError.gone(
    'DRAFT_EXPIRED',
    { draft_id: row.id, expires_at: row.expires_at, ttl_days: DRAFT_TTL_DAYS },
    '草稿已过期（保留 30 天）',
  );
}

/** 草稿元数据审计快照里的版本展示号（仅用于审计展示）。 */
function versionNoOf(row: ItineraryVersionRow | undefined): number {
  return row ? Number(row.version_no) : 0;
}

/**
 * 创建草稿（`POST /api/plans/:planId/drafts`）。
 *
 * **不写 `itinerary_versions`** —— 这是 的核心不变量。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param actor 操作者。
 * @param input 入参。
 * @returns 创建结果（含 `conflict`）。
 */
export async function createDraft(
  deps: DraftServiceDeps,
  planId: string,
  actor: DraftActor,
  input: DraftCreateInput,
): Promise<DraftCreated> {
  // 1) 载荷口径与落版本完全一致：行程写入前校验 → 规范化 → 编译。
  const plan = await deps.plans.findById(planId);
  if (!plan) throw AppError.notFound('计划不存在');
  let prepared: StoredTripWithGeometryResult;
  const geoBefore = deps.placeGeocoder?.getCallCount?.() ?? 0;
  const prepareDeps = input.defer_geocoding ? { ...deps, placeGeocoder: null } : deps;
  try {
    prepared = await prepareTripWithPlanGeometry(prepareDeps, plan, input.trip, {
      ...(input.trustExistingCoords !== undefined
        ? { trustExistingCoords: input.trustExistingCoords }
        : {}),
      ...(input.model_coords !== undefined ? { modelCoords: input.model_coords } : {}),
    });
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '草稿不是有效的行程',
    );
  }
  if (typeof deps.placeGeocoder?.getCallCount === 'function') {
    deps.logger.info('geo.calls', {
      scope: 'draft.create',
      calls: deps.placeGeocoder.getCallCount() - geoBefore,
    });
  }

  // 2) 基准版本：只按 base_version_id 定位；省略或 null 取当前生效版本（无版本时为首版草稿）。
  const active = await deps.itinerary.findActive(planId);
  let currentRow = active;
  if (!currentRow) {
    const versions = await deps.itinerary.listByPlan(planId);
    currentRow = versions[0];
  }
  const currentVersionId = currentRow?.id ?? null;
  const currentVersionNo = versionNoOf(currentRow);

  let baseVersionRow: ItineraryVersionRow | undefined;
  if (input.base_version_id) {
    baseVersionRow = await deps.itinerary.findByPlanAndId(planId, input.base_version_id, true);
    if (!baseVersionRow) {
      throw AppError.conflict(
        { reason: 'base_version_missing', base_version_id: input.base_version_id },
        '草稿基准版本不存在',
      );
    }
    if (baseVersionRow.deleted_at) {
      throw AppError.conflict(
        { reason: 'base_version_deleted', base_version_id: input.base_version_id },
        '草稿基准版本已删除',
      );
    }
  } else {
    baseVersionRow = currentRow;
  }
  const baseVersionId = baseVersionRow?.id ?? null;
  const baseVersionNo = versionNoOf(baseVersionRow);

  const issues: DraftIssue[] = mergeTripIssues(input.issues, prepared.diagnostics.issues);
  const payload = prepared.trip;
  const aiReply = input.ai_reply?.trim() ? input.ai_reply.trim().slice(0, 2000) : null;

  const draftId = newId('draft');
  const createdAt = nowIso();
  const expiresAt = addDaysIso(createdAt, DRAFT_TTL_DAYS);

  // 3) 草稿写入 + 统一幂等回执同事务。
  const writeDraft = async (tx: Tx): Promise<string> => {
    await persistPreparedOriginCoords(deps, plan, prepared.origin_coords, actor);
    await deps.drafts.create({
      id: draftId,
      planId,
      versionNo: baseVersionNo,
      baseVersionId,
      payloadJson: JSON.stringify(payload),
      issuesJson: issues.length > 0 ? JSON.stringify(issues) : null,
      sourceChannel: input.source_channel,
      status: 'pending',
      reply: null,
      aiReply,
      createdBy: actor.userId,
      createdAt,
      expiresAt,
      adoptedVersionId: null,
    });
    // 审计与业务写入同事务（`lib/audit.ts` 的既定用法）。
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.create',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      afterSnapshot: {
        plan_id: planId,
        source_channel: input.source_channel,
        base_version_no: baseVersionNo,
        base_version_id: baseVersionId,
        status: 'pending',
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    return draftId;
  };

  let outcome: { resultId: string; replay: boolean };
  if (input.client_mutation_id) {
    outcome = await runIdempotentWrite(
      deps.db,
      {
        idempotencyKey: input.client_mutation_id,
        ownerId: actor.userId,
        planId,
        operation: WRITE_RECEIPT_OPERATIONS.draftCreate,
      },
      writeDraft,
    );
  } else {
    await deps.db.transaction(writeDraft);
    outcome = { resultId: draftId, replay: false };
  }

  // 4) 幂等命中 → 返回首次创建的那条草稿（不重复写审计）。
  if (outcome.replay) {
    const existingRow = await deps.drafts.findById(outcome.resultId);
    if (!existingRow || existingRow.plan_id !== planId) throw AppError.notFound('草稿不存在');
    return {
      id: existingRow.id,
      plan_id: existingRow.plan_id,
      base_version_id: existingRow.base_version_id ?? null,
      base_version_no: Number(existingRow.version_no),
      status: existingRow.status as DraftStatus,
      created_at: existingRow.created_at,
      updated_at: existingRow.updated_at,
      expires_at: existingRow.expires_at,
      conflict: draftConflictOf(
        existingRow.base_version_id ?? null,
        currentVersionId,
        Number(existingRow.version_no),
        currentVersionNo,
      ),
    };
  }

  return {
    id: draftId,
    plan_id: planId,
    base_version_id: baseVersionId,
    base_version_no: baseVersionNo,
    status: 'pending',
    created_at: createdAt,
    updated_at: createdAt,
    expires_at: expiresAt,
    conflict: buildDraftConflict(baseVersionId, currentVersionId, baseVersionNo, currentVersionNo),
  };
}

const GEOMETRY_OUTCOMES: readonly DraftGeometryOutcome[] = [
  'resolved',
  'approximate',
  'unresolved',
  'ambiguous',
  'failed',
  'kept',
  'manual',
  'cleared',
];

function outcomeFromResolveEntry(entry: ResolveReportEntry | undefined): DraftGeometryOutcome {
  if (!entry) return 'unresolved';
  if (entry.providerFailed) return 'failed';
  if (entry.state === 'exact') return 'resolved';
  return entry.state;
}

interface GeometryPlaceSnapshot {
  name: string;
  validCoords: boolean;
  approximate: boolean;
  source?: string;
}

/** 按本次操作整理每个地点（不含合成地点）的真实解析结果，供界面展示与失败去重。 */
function buildDraftGeometryReport(args: {
  input: DraftGeometryInput;
  before: Map<string, GeometryPlaceSnapshot>;
  afterPlaces: Trip['places'];
  geometry: Record<string, ResolveReportEntry>;
}): DraftGeometryReport {
  const { input, before, afterPlaces, geometry } = args;
  const places: DraftGeometryPlaceResult[] = [];
  const summary = Object.fromEntries(GEOMETRY_OUTCOMES.map((key) => [key, 0])) as Record<
    DraftGeometryOutcome,
    number
  >;

  for (const [key, snapshot] of before) {
    let attempted = false;
    let outcome: DraftGeometryOutcome;
    if (input.action === 'set_coords' && input.place_key === key) {
      outcome = 'manual';
    } else if (input.action === 'clear_coords' && input.place_key === key) {
      outcome = 'cleared';
    } else if (input.action === 'resolve_place' && input.place_key === key) {
      // 手动 / 导入坐标不会被覆盖，本次没有请求地理编码。
      if (snapshot.source === 'manual' || snapshot.source === 'import') {
        outcome = 'kept';
      } else {
        attempted = true;
        outcome = outcomeFromResolveEntry(geometry[key]);
      }
    } else if (input.action === 'resolve') {
      attempted = !snapshot.validCoords;
      outcome = attempted ? outcomeFromResolveEntry(geometry[key]) : 'kept';
    } else if (input.action === 'resolve_approximate') {
      const eligible =
        snapshot.approximate &&
        snapshot.source !== 'manual' &&
        snapshot.source !== 'import';
      attempted = eligible;
      outcome = eligible ? outcomeFromResolveEntry(geometry[key]) : 'kept';
    } else {
      outcome = 'kept';
    }

    const entry = geometry[key];
    const coords = normalizeTripCoords(afterPlaces[key]?.coords);
    const candidates =
      entry?.candidates?.map((candidate) => ({
        name: candidate.name,
        lat: candidate.lat,
        lng: candidate.lng,
        precision: (candidate.precision ?? 'exact') === 'approximate' ? ('approximate' as const) : ('exact' as const),
        ...(typeof candidate.confidence === 'number' ? { confidence: candidate.confidence } : {}),
        ...(candidate.formattedAddress ? { formatted_address: candidate.formattedAddress } : {}),
      })) ?? undefined;

    const result: DraftGeometryPlaceResult = {
      place_key: key,
      place_name: snapshot.name,
      outcome,
      attempted,
      ...(coords
        ? {
            lat: coords.lat,
            lng: coords.lng,
            precision: (coords.precision ?? 'exact') === 'approximate' ? ('approximate' as const) : ('exact' as const),
            ...(coords.source ? { source: coords.source } : {}),
          }
        : {}),
      ...(entry?.candidate?.formattedAddress ? { formatted_address: entry.candidate.formattedAddress } : {}),
      ...(typeof entry?.candidate?.confidence === 'number' ? { confidence: entry.candidate.confidence } : {}),
      ...(typeof entry?.candidateCount === 'number' ? { candidate_count: entry.candidateCount } : {}),
      ...(candidates && candidates.length > 0 ? { candidates } : {}),
    };
    summary[outcome] = (summary[outcome] ?? 0) + 1;
    places.push(result);
  }

  return {
    action: input.action,
    ...(input.action === 'resolve' || input.action === 'resolve_approximate' ? {} : { place_key: input.place_key }),
    places,
    summary,
  };
}

/**
 * 补全 / 重新解析草稿坐标（`POST /api/drafts/:draftId/geocode`）。
 *
 * - `set_coords` / `clear_coords`：直接改草稿作者态里该地点的 `coords`（手动标点记为
 *   `source: 'manual'`），不调用地理编码，其余已带来源的坐标原样保留；
 * - `resolve`：保留全部已有来源坐标（包括 ai / manual / import / provider / offline_admin），
 *   只对没有坐标的地点调用地理编码，不重复消耗额度；
 * - `resolve_place`：只针对单个地点；该地点已有 manual / import 坐标时保留不覆盖，
 *   否则清除该地点坐标后只解析它（其它有来源坐标保留，其它缺失地点本次不处理）；
 * - `resolve_approximate`：只重新解析非 manual / import 的近似坐标（含近似出发地），
 *   不处理缺失坐标；解析失败或歧义时保留原近似坐标与候选列表；
 * - 只允许待确认草稿；提示项里与坐标解析相关的旧告警会被移除并按新结果重建；
 *   不写 `itinerary_versions`，采纳口径不变。
 */
export async function updateDraftGeometry(
  deps: DraftServiceDeps,
  draftId: string,
  actor: DraftActor,
  input: DraftGeometryInput,
): Promise<DraftView & { geometry_report: DraftGeometryReport }> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(row, actor.userId);
  if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);
  if (row.status !== 'pending') {
    throw AppError.conflict(
      { reason: 'not_pending', draft_id: row.id, status: row.status },
      '只有待确认的草稿可以补全坐标或重新解析',
    );
  }
  const plan = await deps.plans.findById(row.plan_id);
  if (!plan) throw AppError.notFound('计划不存在');

  const parsed = parseJson<unknown>(row.payload, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw AppError.validation({ reason: 'draft_not_trip_v1' }, '草稿内容不是有效的行程');
  }
  const rawTrip: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  const rawPlaces = rawTrip['places'];
  const places: Record<string, unknown> =
    rawPlaces && typeof rawPlaces === 'object' && !Array.isArray(rawPlaces)
      ? { ...(rawPlaces as Record<string, unknown>) }
      : {};
  // 坐标任务只覆盖行程实际引用到的地点（步骤 / move.from / 当晚住地），
  // 未列入日程的遗留地点不参与批量解析与结果报告。
  const referencedKeys = new Set<string>();
  const rawDays = Array.isArray(rawTrip['days']) ? rawTrip['days'] : [];
  for (const rawDay of rawDays) {
    if (!rawDay || typeof rawDay !== 'object' || Array.isArray(rawDay)) continue;
    const day = rawDay as Record<string, unknown>;
    const rawSteps = Array.isArray(day['steps']) ? day['steps'] : [];
    for (const rawStep of rawSteps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const step = rawStep as Record<string, unknown>;
      if (typeof step['place'] === 'string') referencedKeys.add(step['place']);
      const move = step['move'];
      if (move && typeof move === 'object' && !Array.isArray(move)) {
        const from = (move as Record<string, unknown>)['from'];
        if (typeof from === 'string') referencedKeys.add(from);
      }
    }
    const night = day['night'];
    if (night && typeof night === 'object' && !Array.isArray(night)) {
      const record = night as Record<string, unknown>;
      const stay = typeof record['hotel'] === 'string' ? record['hotel'] : record['area'];
      if (typeof stay === 'string') referencedKeys.add(stay);
    }
  }
  const beforePlaces = new Map<string, GeometryPlaceSnapshot>();
  for (const [key, value] of Object.entries(places)) {
    if (key.startsWith('__') || !referencedKeys.has(key)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const coords = normalizeTripCoords(record['coords']);
    beforePlaces.set(key, {
      name: typeof record['name'] === 'string' ? record['name'] : key,
      validCoords: coords !== null,
      approximate: coords?.precision === 'approximate',
      ...(coords?.source ? { source: coords.source } : {}),
    });
  }
  let placeName = '';
  let onlyPlaceKeys: string[] | undefined;
  let resolveOrigin: boolean | undefined;
  let reResolveApproximate: boolean | undefined;
  let reResolveOrigin: boolean | undefined;
  let keepExisting =
    input.action === 'resolve' || input.action === 'resolve_place' || input.action === 'resolve_approximate';

  if (input.action === 'set_coords' || input.action === 'clear_coords') {
    const key = input.place_key;
    const target = places[key];
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw AppError.validation({ reason: 'place_not_found', place_key: key }, `草稿里没有地点「${key}」`);
    }
    const nextPlace: Record<string, unknown> = { ...(target as Record<string, unknown>) };
    if (input.action === 'set_coords') {
      nextPlace['coords'] = {
        lat: input.lat,
        lng: input.lng,
        crs: 'gcj02',
        precision: 'exact',
        source: 'manual',
      };
    } else {
      delete nextPlace['coords'];
    }
    places[key] = nextPlace;
    rawTrip['places'] = places;
    placeName = typeof nextPlace['name'] === 'string' ? nextPlace['name'] : key;
  } else if (input.action === 'resolve_place') {
    const key = input.place_key;
    const target = places[key];
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      throw AppError.validation({ reason: 'place_not_found', place_key: key }, `草稿里没有地点「${key}」`);
    }
    const targetRecord = target as Record<string, unknown>;
    const rawCoords = targetRecord['coords'];
    const source =
      rawCoords && typeof rawCoords === 'object' && !Array.isArray(rawCoords)
        ? (rawCoords as Record<string, unknown>)['source']
        : undefined;
    placeName = typeof targetRecord['name'] === 'string' ? targetRecord['name'] : key;
    onlyPlaceKeys = [key];
    resolveOrigin = false;
    // 手动 / 导入坐标不覆盖；其余来源（ai / provider / offline_admin）清空后只重新解析该地点。
    // 近似坐标保留原值作为解析失败 / 歧义时的回退，不让用户丢失已有近似点。
    if (source !== 'manual' && source !== 'import') {
      const normalizedTarget = normalizeTripCoords(rawCoords);
      if (normalizedTarget?.precision === 'approximate') {
        reResolveApproximate = true;
      } else {
        const copy = { ...targetRecord };
        delete copy['coords'];
        places[key] = copy;
        rawTrip['places'] = places;
      }
    }
  } else if (input.action === 'resolve') {
    onlyPlaceKeys = [...beforePlaces.keys()];
  } else if (input.action === 'resolve_approximate') {
    const eligibleKeys = [...beforePlaces.entries()]
      .filter(([, snapshot]) => snapshot.approximate && snapshot.source !== 'manual' && snapshot.source !== 'import')
      .map(([key]) => key);
    onlyPlaceKeys = eligibleKeys;
    const originRaw = plan.origin_coords_json ? parseJson<unknown>(plan.origin_coords_json, null) : null;
    const originCoords = normalizeTripCoords(originRaw);
    const originApprox = originCoords?.precision === 'approximate';
    resolveOrigin = originApprox;
    reResolveApproximate = true;
    reResolveOrigin = originApprox;
    keepExisting = true;
  }
  // resolve：保留全部已有来源坐标，只对没有坐标的地点调用地理编码，不重复消耗额度。

  let prepared: StoredTripWithGeometryResult;
  const geoBefore = deps.placeGeocoder?.getCallCount?.() ?? 0;
  try {
    prepared = await prepareTripWithPlanGeometry(
      input.action === 'set_coords' || input.action === 'clear_coords'
        ? { ...deps, placeGeocoder: null }
        : deps,
      plan,
      rawTrip,
      {
        trustExistingCoords: keepExisting,
        ...(onlyPlaceKeys ? { onlyPlaceKeys } : {}),
        ...(resolveOrigin !== undefined ? { resolveOrigin } : {}),
        ...(reResolveApproximate ? { reResolveApproximate: true } : {}),
        ...(reResolveOrigin ? { reResolveOrigin: true } : {}),
      },
    );
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '草稿不是有效的行程',
    );
  }
  if (typeof deps.placeGeocoder?.getCallCount === 'function') {
    deps.logger.info('geo.calls', {
      scope: `draft.geocode.${input.action}`,
      calls: deps.placeGeocoder.getCallCount() - geoBefore,
    });
  }

  // 只重建坐标解析类告警，保留导入 / AI 附带的其它提示项。
  const carriedIssues = parseIssues(row.issues).filter(isDraftReviewIssue);
  const issues = mergeTripIssues(carriedIssues, prepared.diagnostics.issues);
  const geometry = prepared.diagnostics.geometry;

  await deps.db.transaction(async (tx) => {
    await persistPreparedOriginCoords(deps, plan, prepared.origin_coords, actor);
    const changed = await deps.drafts.updateGeometry(
      draftId,
      {
        payloadJson: JSON.stringify(prepared.trip),
        issuesJson: issues.length > 0 ? JSON.stringify(issues) : null,
      },
      { at: nowIso() },
    );
    if (!changed) {
      throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态已变化，请刷新后重试');
    }
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.geocode',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: {
        action: input.action,
        ...(input.action === 'resolve' || input.action === 'resolve_approximate'
          ? {}
          : { place_key: input.place_key }),
      },
      afterSnapshot: {
        action: input.action,
        ...(placeName ? { place_name: placeName } : {}),
        exact: geometry.exact,
        approximate: geometry.approximate,
        unresolved: geometry.unresolved,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const updated = await deps.drafts.findById(draftId);
  if (!updated) throw AppError.notFound('草稿不存在');
  const geometryReport = buildDraftGeometryReport({
    input,
    before: beforePlaces,
    afterPlaces: prepared.trip.places,
    geometry: prepared.geometry,
  });
  const view = await toView(deps, updated);
  return { ...view, geometry_report: geometryReport };
}

/**
 * 读取草稿详情（`GET /api/drafts/:id`）。
 *
 * 过期草稿**照常返回 200**，只是 `status = 'expired'` + `expired = true`
 * （「过期草稿打开显示『草稿已过期』而非报错」）。
 *
 * 草稿仅作者本人可见：非作者的账号与草稿不存在同样返回 404，不泄露草稿是否存在。
 *
 * @param deps 依赖。
 * @param draftId 草稿 id。
 * @param userId 当前账号 id。
 */
export async function getDraft(deps: DraftServiceDeps, draftId: string, userId: string): Promise<DraftView> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(row, userId);
  return toView(deps, row);
}

/** 草稿仅作者本人可见：作者不匹配时按不存在处理，不泄露存在。 */
function assertDraftAuthor(row: DraftRow, userId: string): void {
  if (row.created_by !== userId) throw AppError.notFound('草稿不存在');
}

/**
 * 列出计划的草稿（`GET /api/plans/:planId/drafts`）。
 *
 * @param deps 依赖。
 * @param planId 计划 id。
 * @param filter 状态过滤：`pending` / `adopted` / `rejected` / `expired` / `all`。
 * 默认 `pending`；`expired` 是**时间推导**出来的（只匹配未处理且已过期的草稿）。
 */
export async function listDrafts(
  deps: DraftServiceDeps,
  planId: string,
  userId: string,
  filter: DraftStatus | 'expired' | 'all' = 'pending',
): Promise<DraftSummary[]> {
  const at = nowIso();
  const plan = await deps.plans.findById(planId);
  const rows = await deps.drafts.listByPlan(
    planId,
    userId,
    filter === 'all' || filter === 'expired' ? undefined : filter,
  );
  const summaries = rows.map((row) => toSummary(row, at, plan));
  if (filter === 'expired') return summaries.filter((item) => item.expired);
  return summaries;
}

/**
 * 采纳草稿（`POST /api/drafts/:id/adopt`）—— **整份采纳**，落一个新版本。
 *
 * 采纳是本模块唯一会写 `itinerary_versions` 的路径，且**通过行程域**
 * （`createVersion`）落版本：来源 `ai`、备注记基准版本、新版本即生效。
 *
 * @param deps 依赖。
 * @param draftId 草稿 id。
 * @param actor 操作者。
 * @returns 采纳结果（草稿详情 + 新版本摘要）。
 */
export async function adoptDraft(
  deps: DraftServiceDeps,
  draftId: string,
  actor: DraftActor,
): Promise<DraftAdoption> {
  const initial = await deps.drafts.findById(draftId);
  if (!initial) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(initial, actor.userId);

  type AdoptOutcome =
    | { kind: 'existing'; versionId: string }
    | { kind: 'created'; version: ItineraryVersionSummary; conflict: DraftConflict | null };

  // 声明草稿 → 创建版本 → 生效指针 → 审计：同一事务。
  // 先锁计划行再重读草稿，使并发采纳串行化：后到的请求会看到 adopted 并返回同一版本。
  const outcome = await deps.db.transaction(async (tx): Promise<AdoptOutcome> => {
    await deps.itinerary.lockPlan(initial.plan_id);
    const row = await deps.drafts.findById(draftId);
    if (!row) throw AppError.notFound('草稿不存在');
    assertDraftAuthor(row, actor.userId);

    const baseVersionNo = Number(row.version_no);
    const baseVersionId = row.base_version_id ?? null;

    // 已采纳 → 幂等返回首次落成的版本（重复点击不会产生第二个版本）。
    if (row.status === 'adopted' && row.adopted_version_id) {
      const existing = await deps.itinerary.findByPlanAndId(row.plan_id, row.adopted_version_id);
      if (!existing) {
        throw AppError.conflict(
          { reason: 'adopted_version_missing', draft_id: row.id },
          '草稿已采纳，但对应版本已被删除',
        );
      }
      return { kind: 'existing', versionId: existing.id };
    }

    if (row.status === 'revoked') {
      throw AppError.conflict({ reason: 'draft_revoked', draft_id: row.id }, '草稿已被撤回，无法采纳');
    }
    if (row.status === 'discarded') {
      throw AppError.conflict({ reason: 'draft_discarded', draft_id: row.id }, '草稿已放弃，无法采纳');
    }
    if (row.status === 'rejected') {
      throw AppError.conflict({ reason: 'draft_rejected', draft_id: row.id }, '草稿已打回，不能再采纳');
    }
    if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);

    const active = await deps.itinerary.findActive(row.plan_id);
    const versions = await deps.itinerary.listByPlan(row.plan_id);
    const currentRow = active ?? versions[0];
    const currentVersionNo = Number(currentRow?.version_no ?? 0);
    const currentVersionId = currentRow?.id ?? null;

    // 基准落后（或基准版本 ID 已不是当前生效版本）仍允许采纳，但响应里带 `conflict`
    // （前端提示「基于 v5，当前 v7」）；版本冲突以 version_id 为唯一依据。
    const conflict = draftConflictOf(baseVersionId, currentVersionId, baseVersionNo, currentVersionNo);
    const plan = await deps.plans.findById(row.plan_id);
    if (!plan) throw AppError.notFound('计划不存在');
    const draftCompiled = compileDraftPayload(row.payload, plan);

    // 与当前生效版本内容完全一致 → 不生成新版本（避免“什么都没改也升级版本”）。
    if (currentVersionNo > 0) {
      if (currentRow) {
        const currentData = compileDraftPayload(currentRow.data_json, plan).data;
        if (!diffTrips(currentData, draftCompiled.data).has_changes) {
          throw AppError.conflict(
            { reason: 'draft_no_changes', draft_id: row.id, current_version_no: currentVersionNo },
            '内容和当前版本相同，不会生成新版本',
          );
        }
      }
    }

    // 采纳导致天数变化时同步计划日期/天数（出发日期不变，返回日期按实际天数重算）。
    const daysBefore = currentRow
      ? compileDraftPayload(currentRow.data_json, plan).data.days.length
      : planDayCount({ start_date: plan.start_date, end_date: plan.end_date, days: plan.days });
    const { patch: planPatch } = computeDraftPlanSync(
      { start_date: plan.start_date, end_date: plan.end_date, days: plan.days },
      daysBefore,
      draftCompiled.trip.days.length,
    );
    if (planPatch.end_date !== undefined || planPatch.days !== undefined) {
      const patchRecord: Record<string, unknown> = {};
      if (planPatch.end_date !== undefined) patchRecord['end_date'] = planPatch.end_date;
      if (planPatch.days !== undefined) patchRecord['days'] = planPatch.days;
      const updated = await deps.plans.update(row.plan_id, patchRecord, plan.revision);
      if (!updated) {
        throw AppError.conflict(
          { reason: 'revision_mismatch', expected_revision: plan.revision },
          '计划已被他人修改，请合并后再提交',
        );
      }
    }

    // 嵌套事务在驱动层退化为 SAVEPOINT，仍属于当前外层事务；失败会整体回滚。
    const version = await createVersion(deps, row.plan_id, actor.userId, {
      payload: draftCompiled.trip as unknown as Record<string, unknown>,
      source: row.source_channel === 'manual' ? 'manual' : 'ai',
      note: baseVersionId === null ? '采纳自草稿（首版）' : `采纳自草稿（基于 v${baseVersionNo}）`,
      base_version_id: baseVersionId,
    });

    const marked = await deps.drafts.markAdopted(draftId, version.id, { at: nowIso() });
    if (!marked) {
      throw AppError.conflict(
        { reason: 'draft_state_changed', draft_id: draftId },
        '草稿状态已变化，本次采纳已回滚，请刷新后重试',
      );
    }

    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.adopt',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: { status: row.status, base_version_no: baseVersionNo, base_version_id: baseVersionId },
      afterSnapshot: {
        status: 'adopted',
        version_id: version.id,
        version_no: version.version_no,
        base_version_no: baseVersionNo,
        base_version_id: baseVersionId,
        current_version_no: currentVersionNo,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    return { kind: 'created', version, conflict };
  });

  const adoptedRow = await deps.drafts.findById(draftId);
  if (!adoptedRow) throw AppError.notFound('草稿不存在');

  if (outcome.kind === 'existing') {
    const existing = await deps.itinerary.findByPlanAndId(adoptedRow.plan_id, outcome.versionId);
    if (!existing) {
      throw AppError.conflict({ reason: 'adopted_version_missing', draft_id: draftId }, '草稿已采纳，但对应版本已被删除');
    }
    return { draft: await toView(deps, adoptedRow), version: toVersionSummary(existing) };
  }

  const versionRow = await deps.itinerary.findByPlanAndId(adoptedRow.plan_id, outcome.version.id);
  if (!versionRow) throw AppError.notFound('行程版本不存在');
  const draft = await toView(deps, adoptedRow);
  // 【conflict 用「采纳前」算出来的那一份】采纳刚落了一个新版本，`toView` 会拿
  // 采纳后的最新版本号重新比对，于是「基准 1 / 采纳前当前 1」会变成「基准 1 / 当前 2」
  // —— 那是在向用户提示一个刚刚已经被解决掉的冲突。因此这里覆盖为采纳前的判定。
  return { draft: { ...draft, conflict: outcome.conflict }, version: toVersionSummary(versionRow) };
}

/**
 * 打回草稿（`POST /api/drafts/:id/reject`）。
 *
 * **草稿保留**（规格 §2.5「打回」）：状态置 `rejected`、可附一句回话，
 * 之后仍可采纳（人不改主意，AI 改稿后就地复活）。
 *
 * @param deps 依赖。
 * @param draftId 草稿 id。
 * @param actor 操作者。
 * @param reply 给 AI 的回话（可空）。
 * @returns 打回后的草稿详情。
 */
export async function rejectDraft(
  deps: DraftServiceDeps,
  draftId: string,
  actor: DraftActor,
  reply: string | null = null,
): Promise<DraftView> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(row, actor.userId);
  if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);
  if (row.status === 'adopted') {
    throw AppError.conflict({ reason: 'already_adopted', draft_id: row.id }, '草稿已采纳，无法打回');
  }
  if (row.status === 'revoked') {
    throw AppError.conflict({ reason: 'draft_revoked', draft_id: row.id }, '草稿已被撤回，无法打回');
  }
  if (row.status === 'discarded') {
    throw AppError.conflict({ reason: 'draft_discarded', draft_id: row.id }, '草稿已放弃，无法打回');
  }

  const trimmed = reply?.trim() ? reply.trim() : null;
  await deps.db.transaction(async (tx) => {
    await deps.drafts.markRejected(draftId, trimmed, { at: nowIso() });
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.reject',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: { status: row.status },
      // 只记「有没有回话」，不把回话原文写进审计（审计只存摘要）。
      afterSnapshot: { status: 'rejected', has_reply: trimmed !== null },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const rejectedRow = await deps.drafts.findById(draftId);
  if (!rejectedRow) throw AppError.notFound('草稿不存在');
  return toView(deps, rejectedRow);
}

/**
 * 放弃草稿（`DELETE /api/drafts/:id`）。
 *
 * 只有 `pending` 草稿可以放弃；放弃后状态置 `discarded`，不再出现在待确认列表里，
 * 也不会写入任何行程版本。已采纳 / 已打回 / 已放弃的草稿返回冲突。
 *
 * @param deps 依赖
 * @param draftId 草稿 id
 * @param actor 操作者
 * @returns 放弃后的草稿详情
 */
export async function discardDraft(
  deps: DraftServiceDeps,
  draftId: string,
  actor: DraftActor,
): Promise<DraftView> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(row, actor.userId);
  if (row.status !== 'pending') {
    throw AppError.conflict(
      { reason: 'not_pending', draft_id: row.id, status: row.status },
      '只有待确认的草稿可以放弃',
    );
  }

  await deps.db.transaction(async (tx) => {
    const changed = await deps.drafts.markDiscarded(draftId, { at: nowIso() });
    if (!changed) {
      throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态已变化，请刷新后重试');
    }
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.discard',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: { status: row.status },
      afterSnapshot: { status: 'discarded' },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const discardedRow = await deps.drafts.findById(draftId);
  if (!discardedRow) throw AppError.notFound('草稿不存在');
  return toView(deps, discardedRow);
}

// ── 草稿工作台保存、应用预览与安全应用 ───────────────────────────────

/** 更新草稿行程（`PATCH /api/drafts/:draftId`）。 */
export async function updateDraftTrip(
  deps: DraftServiceDeps,
  draftId: string,
  actor: DraftActor,
  input: { trip: Record<string, unknown>; client_mutation_id?: string },
): Promise<DraftView> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(row, actor.userId);
  const plan = await deps.plans.findById(row.plan_id);
  if (!plan) throw AppError.notFound('计划不存在');
  if (plan.deleted_at) {
    throw new AppError(410, 'PLAN_DELETED', { plan_id: plan.id }, '该旅行在回收站中');
  }
  if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);
  if (row.status !== 'pending') {
    throw AppError.conflict(
      { reason: 'not_pending', draft_id: row.id, status: row.status },
      '只有待确认的草稿可以修改',
    );
  }

  // 与创建草稿 / 落版本共用同一套校验与坐标准备。
  let prepared: StoredTripWithGeometryResult;
  try {
    prepared = await prepareTripWithPlanGeometry(deps, plan, input.trip);
  } catch (error) {
    throw AppError.validation(
      { reason: 'trip_v1_invalid' },
      error instanceof Error ? error.message : '草稿不是有效的行程',
    );
  }
  const carriedIssues = parseIssues(row.issues).filter(isDraftReviewIssue);
  const issues = mergeTripIssues(carriedIssues, prepared.diagnostics.issues);
  const at = nowIso();
  const expiresAt = addDaysIso(at, DRAFT_TTL_DAYS);

  await deps.db.transaction(async (tx) => {
    await persistPreparedOriginCoords(deps, plan, prepared.origin_coords, actor);
    const changed = await deps.drafts.updatePendingTrip(
      draftId,
      {
        payloadJson: JSON.stringify(prepared.trip),
        issuesJson: issues.length > 0 ? JSON.stringify(issues) : null,
        expiresAt,
      },
      { at },
    );
    if (!changed) {
      throw AppError.conflict({ reason: 'draft_state_changed', draft_id: draftId }, '草稿状态已变化，请刷新后重试');
    }
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.update',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: { status: row.status, base_version_id: row.base_version_id ?? null },
      afterSnapshot: { status: 'pending', base_version_id: row.base_version_id ?? null },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const updated = await deps.drafts.findById(draftId);
  if (!updated) throw AppError.notFound('草稿不存在');
  return toView(deps, updated);
}

/** 草稿应用合并结果（预览与应用共用；不写任何数据）。 */
interface DraftMergeComputation {
  currentRow: ItineraryVersionRow | undefined;
  baseRow: ItineraryVersionRow | null;
  mergedTrip: Trip;
  conflicts: TripMergeConflict[];
  unresolvedPaths: string[];
  identicalToCurrent: boolean;
  noBase: boolean;
}

/**
 * 计算草稿与当前行程的三方合并结果（预览 / 应用共用）。
 *
 * - 基准版本缺失（引用已不存在的版本）→ 409，由用户选择用草稿覆盖；
 * - 无基准或显式覆盖 → 整份采用草稿内容；
 * - 其余走核心三方合并，未解决冲突路径单独返回供调用方要求用户显式选择。
 */
async function computeDraftMerge(
  deps: DraftServiceDeps,
  plan: PlanRow,
  row: DraftRow,
  options: { overwrite?: boolean; resolutions?: Record<string, 'draft' | 'current'> } | undefined,
): Promise<DraftMergeComputation> {
  const currentRow = await deps.itinerary.findActive(row.plan_id);
  const currentTrip = currentRow ? compileDraftPayload(currentRow.data_json, plan).trip : null;

  let baseRow: ItineraryVersionRow | null = null;
  if (row.base_version_id) {
    const found = await deps.itinerary.findByPlanAndId(row.plan_id, row.base_version_id, true);
    if (!found) {
      throw AppError.conflict(
        { reason: 'base_version_missing', base_version_id: row.base_version_id, draft_id: row.id },
        '草稿的基准内容已不可用，无法合并；可选择用草稿覆盖当前',
      );
    }
    baseRow = found;
  }
  const draftTrip = compileDraftPayload(row.payload, plan).trip;
  const resolutions = options?.resolutions ?? {};
  const overwrite = options?.overwrite === true;
  const noBase = baseRow === null;

  if (!currentTrip) {
    return {
      currentRow,
      baseRow,
      mergedTrip: draftTrip,
      conflicts: [],
      unresolvedPaths: [],
      identicalToCurrent: false,
      noBase,
    };
  }
  if (overwrite || noBase) {
    return {
      currentRow,
      baseRow,
      mergedTrip: draftTrip,
      conflicts: [],
      unresolvedPaths: [],
      identicalToCurrent: tripValuesEqual(currentTrip, draftTrip),
      noBase,
    };
  }
  const result = mergeTripDraft({
    base: compileDraftPayload(baseRow!.data_json, plan).trip,
    current: currentTrip,
    draft: draftTrip,
    resolutions,
  });
  return {
    currentRow,
    baseRow,
    mergedTrip: result.merged,
    conflicts: result.conflicts,
    unresolvedPaths: unresolvedMergeConflicts(result.conflicts, resolutions).map((item) => item.path),
    identicalToCurrent: result.identicalToCurrent,
    noBase: false,
  };
}

/**
 * 预览草稿应用结果（`POST /api/drafts/:draftId/apply-preview`）：只读，不写任何数据。
 */
export async function previewDraftApply(
  deps: DraftServiceDeps,
  draftId: string,
  userId: string,
  options?: { overwrite?: boolean; resolutions?: Record<string, 'draft' | 'current'> },
): Promise<DraftApplyPreviewWire> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(row, userId);
  const plan = await deps.plans.findById(row.plan_id);
  if (!plan) throw AppError.notFound('计划不存在');
  if (plan.deleted_at) {
    throw new AppError(410, 'PLAN_DELETED', { plan_id: plan.id }, '该旅行在回收站中');
  }
  if (row.status === 'pending' && isDraftExpired(row.status, row.expires_at, nowIso())) {
    throw expiredError(row);
  }
  const merge = await computeDraftMerge(deps, plan, row, options);
  return {
    draft_id: row.id,
    base_version_id: row.base_version_id ?? null,
    current_version_id: merge.currentRow?.id ?? null,
    merged_trip: merge.mergedTrip,
    identical_to_current: merge.identicalToCurrent,
    conflicts: merge.conflicts,
    unresolved_paths: merge.unresolvedPaths,
    no_base: merge.noBase,
  };
}

/**
 * 安全应用草稿（`POST /api/drafts/:draftId/apply`）。
 *
 * 单事务：合并校验（未解决冲突 409 / 无差异拒绝）→ 自动存档当前内容 → 以合并结果
 * 创建新的当前快照 → 同步计划日期并递增 revision → 标记草稿已采纳。
 */
export async function applyDraft(
  deps: DraftServiceDeps,
  draftId: string,
  actor: DraftActor,
  options?: { overwrite?: boolean; resolutions?: Record<string, 'draft' | 'current'> },
): Promise<DraftApplyResultWire> {
  const initial = await deps.drafts.findById(draftId);
  if (!initial) throw AppError.notFound('草稿不存在');
  assertDraftAuthor(initial, actor.userId);

  type ApplyOutcome =
    | { kind: 'existing'; versionId: string }
    | { kind: 'applied'; versionId: string; autoArchiveId: string | null; conflicts: TripMergeConflict[] };

  const outcome = await deps.db.transaction(async (tx): Promise<ApplyOutcome> => {
    await deps.itinerary.lockPlan(initial.plan_id);
    const row = await deps.drafts.findById(draftId);
    if (!row) throw AppError.notFound('草稿不存在');
    assertDraftAuthor(row, actor.userId);
    const plan = await deps.plans.findById(row.plan_id);
    if (!plan) throw AppError.notFound('计划不存在');
    if (plan.deleted_at) {
      throw new AppError(410, 'PLAN_DELETED', { plan_id: plan.id }, '该旅行在回收站中');
    }

    // 已采纳：幂等返回首次落成的版本，不重复写版本或自动存档。
    if (row.status === 'adopted' && row.adopted_version_id) {
      const existing = await deps.itinerary.findByPlanAndId(row.plan_id, row.adopted_version_id);
      if (!existing) {
        throw AppError.conflict(
          { reason: 'adopted_version_missing', draft_id: row.id },
          '草稿已采纳，但对应版本已被删除',
        );
      }
      return { kind: 'existing', versionId: existing.id };
    }
    if (row.status === 'revoked') {
      throw AppError.conflict({ reason: 'draft_revoked', draft_id: row.id }, '草稿已被撤回，无法应用');
    }
    if (row.status === 'discarded') {
      throw AppError.conflict({ reason: 'draft_discarded', draft_id: row.id }, '草稿已放弃，无法应用');
    }
    if (row.status === 'rejected') {
      throw AppError.conflict({ reason: 'draft_rejected', draft_id: row.id }, '草稿已打回，不能应用');
    }
    if (row.status !== 'pending') {
      throw AppError.conflict(
        { reason: 'not_pending', draft_id: row.id, status: row.status },
        '只有待确认的草稿可以应用',
      );
    }
    if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);

    const merge = await computeDraftMerge(deps, plan, row, options);
    if (merge.unresolvedPaths.length > 0) {
      throw AppError.conflict(
        { conflicts: merge.conflicts, unresolvedPaths: merge.unresolvedPaths },
        '草稿与当前行程有冲突，请先选择保留草稿还是当前内容',
      );
    }
    if (merge.identicalToCurrent) {
      throw AppError.validation(
        { reason: 'draft_no_changes', draft_id: row.id },
        '草稿与当前行程没有差异',
      );
    }

    // 应用前自动存档当前内容（非空时）；保留规则由行程域统一处理。
    const autoArchiveId = await createAutoArchiveForCurrent(deps, row.plan_id, actor.userId, 'draft_apply');

    // 以合并结果创建新的当前快照（不产生编号版本）。
    let baseForSnapshot: string | null = row.base_version_id ?? merge.currentRow?.id ?? null;
    if (row.base_version_id && merge.baseRow?.deleted_at) {
      baseForSnapshot = merge.currentRow?.id ?? null;
    }
    let derivedFromVersionId: string | null = null;
    if (baseForSnapshot) {
      const refRow = await deps.itinerary.findByPlanAndId(row.plan_id, baseForSnapshot, true);
      if (refRow) {
        derivedFromVersionId =
          refRow.kind === 'snapshot' ? (refRow.derived_from_version_id ?? null) : refRow.id;
      } else {
        derivedFromVersionId = baseForSnapshot;
      }
    }
    if (!derivedFromVersionId && merge.currentRow) {
      derivedFromVersionId =
        merge.currentRow.kind === 'snapshot'
          ? (merge.currentRow.derived_from_version_id ?? null)
          : merge.currentRow.id;
    }
    const version = await createSnapshotVersion(deps, row.plan_id, actor.userId, {
      trip: merge.mergedTrip,
      source: row.source_channel === 'manual' ? 'manual' : 'ai',
      note: '应用草稿',
      derivedFromVersionId,
      importLevel: 'L0',
    });

    // 计划日期/天数同步与 revision 递增（与采纳保持一致口径）。
    const freshPlan = (await deps.plans.findById(row.plan_id)) ?? plan;
    const daysBefore = merge.currentRow
      ? compileDraftPayload(merge.currentRow.data_json, freshPlan).trip.days.length
      : planDayCount({ start_date: freshPlan.start_date, end_date: freshPlan.end_date, days: freshPlan.days });
    const daysAfter = version.trip.days.length;
    const { patch } = computeDraftPlanSync(
      { start_date: freshPlan.start_date, end_date: freshPlan.end_date, days: freshPlan.days },
      daysBefore,
      daysAfter,
    );
    let bumped = false;
    if (patch.end_date !== undefined || patch.days !== undefined) {
      const patchRecord: Record<string, unknown> = {};
      if (patch.end_date !== undefined) patchRecord['end_date'] = patch.end_date;
      if (patch.days !== undefined) patchRecord['days'] = patch.days;
      const updated = await deps.plans.update(row.plan_id, patchRecord, freshPlan.revision);
      if (!updated) {
        throw AppError.conflict(
          { reason: 'revision_mismatch', expected_revision: freshPlan.revision },
          '计划已被他人修改，请合并后再提交',
        );
      }
      bumped = true;
    }
    if (!bumped) await deps.itinerary.bumpPlanRevision(row.plan_id, null);

    const marked = await deps.drafts.markAdopted(draftId, version.id, { at: nowIso() });
    if (!marked) {
      throw AppError.conflict(
        { reason: 'draft_state_changed', draft_id: draftId },
        '草稿状态已变化，本次应用已回滚，请刷新后重试',
      );
    }

    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.apply',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: {
        status: row.status,
        base_version_id: row.base_version_id ?? null,
        current_version_id: merge.currentRow?.id ?? null,
      },
      afterSnapshot: {
        status: 'adopted',
        version_id: version.id,
        auto_archive_id: autoArchiveId,
        conflicts_resolved: merge.conflicts.length,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    return { kind: 'applied', versionId: version.id, autoArchiveId, conflicts: merge.conflicts };
  });

  const updatedRow = await deps.drafts.findById(draftId);
  if (!updatedRow) throw AppError.notFound('草稿不存在');
  const version = await getVersion(deps, updatedRow.plan_id, outcome.versionId);
  if (outcome.kind === 'existing') {
    return {
      draft: await toView(deps, updatedRow),
      version,
      auto_archive_id: null,
      conflicts: [],
      identical_to_current: false,
    };
  }
  return {
    draft: await toView(deps, updatedRow),
    version,
    auto_archive_id: outcome.autoArchiveId,
    conflicts: outcome.conflicts,
    identical_to_current: false,
  };
}
