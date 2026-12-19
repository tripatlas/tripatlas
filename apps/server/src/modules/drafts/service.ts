/**
 * 草稿域服务（草稿与提案）。
 *
 * 【核心不变量】草稿**永远不写真源**：
 * - 创建 / 打回都不产生 `itinerary_versions` 行 → 不进版本列表、不出现在分享页、
 * 不影响任何现有读取路径；
 * - 只有「采纳」才由行程域 `createVersion` 落一个**新版本**（`source = 'ai'`，
 * `note = 采纳自草稿（基于 vN）`），人确认才生效（规格 §2.5）。
 *
 * 【载荷口径复用】草稿的 `payload` 必须能通过与落版本**同一套**校验 ——
 * 因此这里直接复用 `itinerary/service.ts` 的 `sanitizeTripPayload`（R-2 / R-3），
 * 绝不新写一份字段口径。
 *
 * 【TTL 30 天】过期不是错误状态，而是**时间推导**：
 * - 读取（GET）→ `200` + `status: 'expired'` / `expired: true`；
 * - 写入（adopt / reject）→ `410 DRAFT_EXPIRED`「草稿已过期（保留 30 天）」。
 */
import {
  DRAFT_SOURCE_CHANNELS,
  DRAFT_STATUSES,
  DRAFT_TTL_DAYS,
  IMPORT_DRAFT_NOT_ADOPTABLE_CODE,
  buildDraftConflict,
  isDraftExpired,
  ledgerStrippedIssue,
  prepareTripPayload,
  type DraftConflict,
  type DraftIssue,
  type DraftSourceChannel,
  type DraftStatus,
} from '@tripatlas/core';
import { diffTrips, type TripDiff } from '@tripatlas/core/edit';

import type { Tx } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { addDaysIso, newId, nowIso } from '../../lib/ids.js';
import { writeAudit } from '../../lib/audit.js';
import { runIdempotentWrite, WRITE_RECEIPT_OPERATIONS } from '../../lib/writeReceipts.js';
import {
  createVersion,
  toVersionSummary,
  type ItineraryServiceDeps,
  type ItineraryVersionSummary,
} from '../itinerary/service.js';
import type { ItineraryVersionRow } from '../itinerary/repository.js';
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
  base_version_no: number;
  /** 基准版本 ID（草稿基线/冲突/diff 的唯一依据；数字版本号仅展示与兼容）。 */
  base_version_id: string | null;
  status: DraftEffectiveStatus;
  source_channel: string;
  created_at: string;
  expires_at: string;
  /** 是否已过期（仅 `pending` 会过期）。 */
  expired: boolean;
  adopted_version_id: string | null;
  /** 提示项条数（列表不返回全文，详情才有）。 */
  issues_count: number;
  /** 行程内容摘要（列表卡片展示用）。 */
  trip_summary: { days: number; places: number; budget_items: number };
}

/** 草稿详情（`GET /api/drafts/:id`）。 */
export interface DraftView extends DraftSummary {
  /** 完整 `TripData`（与真源同构）。 */
  payload: Record<string, unknown>;
  /** 提示项全文。 */
  issues: DraftIssue[];
  /** 打回时给 AI 的回话。 */
  reply: string | null;
  created_by: string | null;
  /** 基准版本落后于当前版本时的冲突信息。 */
  conflict: DraftConflict | null;
  /**
   * 与基准版本的结构化差异；首版草稿（base_version_no = 0）或基准版本已不存在时为 `null`。
   * 首版没有“改前”，评审页不展示任何对比。
   */
  diff: TripDiff | null;
  /** 基准落后于当前版本时，当前版本与草稿的差异（用户真正会覆盖的内容）；无冲突时为 `null`。 */
  conflict_diff: TripDiff | null;
}

/** 创建草稿的响应（`POST /api/plans/:planId/drafts`）。 */
export interface DraftCreated {
  id: string;
  plan_id: string;
  base_version_no: number;
  base_version_id: string | null;
  status: DraftStatus;
  created_at: string;
  expires_at: string;
  conflict: DraftConflict | null;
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
}

/** 创建草稿入参。 */
export interface DraftCreateInput {
  /** 完整行程载荷（可含记账域字段 → 会被剥离）。 */
  payload: Record<string, unknown>;
  /** 来源通道。 */
  source_channel: DraftSourceChannel;
  /** 基准版本 ID（优先；提供时校验属于该计划且未删除）。 */
  base_version_id?: string | null;
  /** 基准版本号（兼容字段；缺省 = 当前最新版本号；与 base_version_id 同时提供时必须一致）。 */
  base_version_no?: number;
  /** 导入 / 接入侧的提示项。 */
  issues?: DraftIssue[];
  /** 幂等键。 */
  client_mutation_id?: string;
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

/** 解析 `issues` 列（脏数据降级为空数组，不让读取整体失败）。 */
function parseIssues(text: string | null | undefined): DraftIssue[] {
  const parsed = parseJson<unknown>(text, []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item): DraftIssue | null => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const record = item as Record<string, unknown>;
      const code = typeof record['code'] === 'string' ? record['code'] : 'UNKNOWN';
      const message = typeof record['message'] === 'string' ? record['message'] : '';
      const fields = Array.isArray(record['fields'])
        ? record['fields'].filter((field): field is string => typeof field === 'string')
        : undefined;
      const kept = record['kept'] === true ? true : undefined;
      if (kept) return fields ? { code, message, fields, kept } : { code, message, kept };
      return fields ? { code, message, fields } : { code, message };
    })
    .filter((item): item is DraftIssue => item !== null);
}

/** 从草稿载荷里取标题（脏数据降级为空字符串）。 */
function draftTitleOf(row: DraftRow): string {
  const payload = parseJson<Record<string, unknown>>(row.payload, {});
  return typeof payload['title'] === 'string' ? payload['title'].trim() : '';
}

/** 从草稿载荷里取行程摘要（脏数据降级为 0）。 */
function draftTripSummaryOf(row: DraftRow): { days: number; places: number; budget_items: number } {
  const payload = parseJson<Record<string, unknown>>(row.payload, {});
  const count = (key: string): number => {
    const value = payload[key];
    return Array.isArray(value) ? value.length : 0;
  };
  return { days: count('days'), places: count('places'), budget_items: count('budget_items') };
}

// ── 构造响应 ───────────────────────────────────────────────────────────

/** 行 → 摘要。 */
function toSummary(row: DraftRow, at: string): DraftSummary {
  const expired = isDraftExpired(row.status, row.expires_at, at);
  return {
    id: row.id,
    plan_id: row.plan_id,
    title: draftTitleOf(row),
    base_version_no: Number(row.base_version_no),
    base_version_id: row.base_version_id ?? null,
    status: expired ? 'expired' : (row.status as DraftStatus),
    source_channel: row.source_channel,
    created_at: row.created_at,
    expires_at: row.expires_at,
    expired,
    adopted_version_id: row.adopted_version_id ?? null,
    issues_count: parseIssues(row.issues).length,
    trip_summary: draftTripSummaryOf(row),
  };
}

/** 找到基准版本行（版本列表已按 `version_no` 倒序；仅用于历史无 base_version_id 数据的兼容映射）。 */
function findBaseVersion(versions: readonly ItineraryVersionRow[], baseVersionNo: number): ItineraryVersionRow | undefined {
  return versions.find((row) => Number(row.version_no) === baseVersionNo);
}

/**
 * 草稿冲突判定：优先比较版本 ID（基准版本是否仍是当前生效版本）；
 * 兼容旧数据时回退数字版本号比较。返回结构保持旧的兼容字段形状。
 */
function draftConflictOf(
  baseVersionNo: number,
  currentVersionNo: number,
  baseVersionId: string | null,
  currentVersionId: string | null,
): DraftConflict | null {
  const numeric = buildDraftConflict(baseVersionNo, currentVersionNo);
  if (numeric) return numeric;
  if (baseVersionId !== null && currentVersionId !== null && baseVersionId !== currentVersionId) {
    return { base_version_no: baseVersionNo, current_version_no: currentVersionNo };
  }
  return null;
}

/**
 * 行 → 详情（含 `conflict` / `diff` / `conflict_diff`）。
 *
 * 首版草稿（base_version_no = 0）没有“改前”，差异恒为 `null`，绝不拿空行程伪造对比。
 *
 * @param deps 依赖。
 * @param row 草稿行。
 */
async function toView(deps: DraftServiceDeps, row: DraftRow): Promise<DraftView> {
  const at = nowIso();
  const summary = toSummary(row, at);
  const versions = await deps.itinerary.listByPlan(row.plan_id);
  const active = await deps.itinerary.findActive(row.plan_id);
  const currentRow = active ?? versions[0];
  const currentVersionNo = Number(currentRow?.version_no ?? 0);
  const payload = parseJson<Record<string, unknown>>(row.payload, {});

  let baseline: ItineraryVersionRow | undefined;
  if (summary.base_version_id) {
    // 基准版本可能已被墓碑：按 id 仍可读取历史内容用于 diff（与冻结分享口径一致）。
    baseline = await deps.itinerary.findByPlanAndId(row.plan_id, summary.base_version_id, true);
  }
  if (!baseline && summary.base_version_no > 0) {
    baseline = findBaseVersion(versions, summary.base_version_no);
  }
  const conflict = draftConflictOf(
    summary.base_version_no,
    currentVersionNo,
    baseline?.id ?? summary.base_version_id,
    currentRow?.id ?? null,
  );
  const baselineData = baseline ? parseJson<Record<string, unknown> | null>(baseline.data_json, null) : null;
  const currentData =
    conflict && currentRow ? parseJson<Record<string, unknown> | null>(currentRow.data_json, null) : null;

  return {
    ...summary,
    payload,
    issues: parseIssues(row.issues),
    reply: row.reply ?? null,
    created_by: row.created_by ?? null,
    conflict,
    diff: baselineData ? diffTrips(baselineData, payload) : null,
    conflict_diff: currentData ? diffTrips(currentData, payload) : null,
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

/** 基准版本高于当前版本 → 数据异常（409）。 */
function baseAheadError(baseVersionNo: number, currentVersionNo: number): AppError {
  return AppError.conflict(
    { reason: 'base_version_ahead', base_version_no: baseVersionNo, current_version_no: currentVersionNo },
    '数据异常：草稿基准版本高于当前版本',
  );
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
  // 1) 载荷口径与落版本完全一致：复用共享核心的净化与 CRS 归一化规则。
  const prepared = prepareTripPayload(input.payload, { derivePhases: false });
  if (prepared.unknownFields.length > 0) {
    throw AppError.validation(
      { unknown_fields: prepared.unknownFields },
      `草稿载荷包含未知字段：${prepared.unknownFields.join(', ')}`,
    );
  }

  // 2) 基准版本：优先使用 base_version_id（唯一事实）；兼容 base_version_no 映射。
  const currentVersionNo = await deps.itinerary.currentVersionNo(planId);
  let baseVersionNo: number;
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
    baseVersionNo = Number(baseVersionRow.version_no);
    if (input.base_version_no !== undefined && input.base_version_no !== baseVersionNo) {
      throw AppError.validation(
        { fields: { base_version_no: '与 base_version_id 对应的版本号不一致' } },
        '草稿基准版本号与版本 ID 不一致',
      );
    }
  } else {
    baseVersionNo = input.base_version_no ?? currentVersionNo;
    if (baseVersionNo > currentVersionNo) throw baseAheadError(baseVersionNo, currentVersionNo);
    if (baseVersionNo > 0) {
      const versions = await deps.itinerary.listByPlan(planId);
      baseVersionRow = versions.find((row) => Number(row.version_no) === baseVersionNo);
      const active = await deps.itinerary.findActive(planId);
      if (active && Number(active.version_no) === baseVersionNo) baseVersionRow = active;
    }
  }
  const baseVersionId = baseVersionRow?.id ?? null;

  const issues: DraftIssue[] = [...(input.issues ?? [])];
  if (prepared.ledgerFields.length > 0) issues.push(ledgerStrippedIssue(prepared.ledgerFields));
  const payload = prepared.payload;

  const draftId = newId('draft');
  const createdAt = nowIso();
  const expiresAt = addDaysIso(createdAt, DRAFT_TTL_DAYS);

  // 3) 草稿写入 + 统一幂等回执同事务。
  const writeDraft = async (tx: Tx): Promise<string> => {
    await deps.drafts.create({
      id: draftId,
      planId,
      baseVersionNo,
      baseVersionId,
      payloadJson: JSON.stringify(payload),
      issuesJson: issues.length > 0 ? JSON.stringify(issues) : null,
      sourceChannel: input.source_channel,
      status: 'pending',
      reply: null,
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
      base_version_no: Number(existingRow.base_version_no),
      base_version_id: existingRow.base_version_id ?? null,
      status: existingRow.status as DraftStatus,
      created_at: existingRow.created_at,
      expires_at: existingRow.expires_at,
      conflict: draftConflictOf(
        Number(existingRow.base_version_no),
        currentVersionNo,
        existingRow.base_version_id ?? null,
        (await deps.itinerary.findActive(planId))?.id ?? null,
      ),
    };
  }

  return {
    id: draftId,
    plan_id: planId,
    base_version_no: baseVersionNo,
    base_version_id: baseVersionId,
    status: 'pending',
    created_at: createdAt,
    expires_at: expiresAt,
    conflict: buildDraftConflict(baseVersionNo, currentVersionNo),
  };
}

/**
 * 读取草稿详情（`GET /api/drafts/:id`）。
 *
 * 过期草稿**照常返回 200**，只是 `status = 'expired'` + `expired = true`
 * （「过期草稿打开显示『草稿已过期』而非报错」）。
 *
 * @param deps 依赖。
 * @param draftId 草稿 id。
 */
export async function getDraft(deps: DraftServiceDeps, draftId: string): Promise<DraftView> {
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');
  return toView(deps, row);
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
  filter: DraftStatus | 'expired' | 'all' = 'pending',
): Promise<DraftSummary[]> {
  const at = nowIso();
  const rows = await deps.drafts.listByPlan(planId, filter === 'all' || filter === 'expired' ? undefined : filter);
  const summaries = rows.map((row) => toSummary(row, at));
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

  type AdoptOutcome =
    | { kind: 'existing'; versionId: string }
    | { kind: 'created'; version: ItineraryVersionSummary; conflict: DraftConflict | null };

  // 声明草稿 → 创建版本 → 生效指针 → 审计：同一事务。
  // 先锁计划行再重读草稿，使并发采纳串行化：后到的请求会看到 adopted 并返回同一版本。
  const outcome = await deps.db.transaction(async (tx): Promise<AdoptOutcome> => {
    await deps.itinerary.lockPlan(initial.plan_id);
    const row = await deps.drafts.findById(draftId);
    if (!row) throw AppError.notFound('草稿不存在');

    const baseVersionNo = Number(row.base_version_no);
    let baseVersionId = row.base_version_id ?? null;
    if (!baseVersionId && baseVersionNo > 0) {
      const versions = await deps.itinerary.listByPlan(row.plan_id);
      baseVersionId = versions.find((version) => Number(version.version_no) === baseVersionNo)?.id ?? null;
    }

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

    if (row.status === 'discarded') {
      throw AppError.conflict({ reason: 'draft_discarded', draft_id: row.id }, '草稿已放弃，无法采纳');
    }
    if (row.status === 'rejected') {
      throw AppError.conflict({ reason: 'draft_rejected', draft_id: row.id }, '草稿已打回，不能再采纳');
    }
    if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);

    // 导入草稿的内容门禁：只保留文字 / 空行程 / 用户未处理完的草稿不能写成正式版本。
    const lockedIssues = parseIssues(row.issues);
    if (
      row.source_channel.startsWith('inbox_') &&
      lockedIssues.some((issue) => issue.code === IMPORT_DRAFT_NOT_ADOPTABLE_CODE)
    ) {
      throw AppError.conflict(
        { reason: 'draft_not_adoptable', draft_id: row.id },
        '这份导入草稿内容不完整，只能查看，不能采纳为正式行程',
      );
    }

    const currentVersionNo = await deps.itinerary.currentVersionNo(row.plan_id);
    if (baseVersionNo > currentVersionNo) throw baseAheadError(baseVersionNo, currentVersionNo);
    const active = await deps.itinerary.findActive(row.plan_id);

    // 基准落后（或基准版本 ID 已不是当前生效版本）仍允许采纳，但响应里带 `conflict`
    // （前端提示「基于 v5，当前 v7」）；版本冲突以 version_id 为唯一依据。
    const conflict = draftConflictOf(baseVersionNo, currentVersionNo, baseVersionId, active?.id ?? null);
    const payload = parseJson<Record<string, unknown>>(row.payload, {});
    if (row.source_channel.startsWith('inbox_')) {
      const days = payload['days'];
      if (!Array.isArray(days) || days.length === 0) {
        throw AppError.conflict(
          { reason: 'draft_empty_itinerary', draft_id: row.id },
          '这份导入草稿没有每日安排，不能采纳为正式行程',
        );
      }
    }

    // 与当前生效版本内容完全一致 → 不生成新版本（避免“什么都没改也升级版本”）。
    if (currentVersionNo > 0) {
      const versions = await deps.itinerary.listByPlan(row.plan_id);
      const currentRow = active ?? versions[0];
      if (currentRow) {
        const currentData = parseJson<Record<string, unknown>>(currentRow.data_json, {});
        if (!diffTrips(currentData, payload).has_changes) {
          throw AppError.conflict(
            { reason: 'draft_no_changes', draft_id: row.id, current_version_no: currentVersionNo },
            '内容和当前版本相同，不会生成新版本',
          );
        }
      }
    }

    // 嵌套事务在驱动层退化为 SAVEPOINT，仍属于当前外层事务；失败会整体回滚。
    const version = await createVersion(deps, row.plan_id, actor.userId, {
      payload,
      source: 'ai',
      note: baseVersionNo === 0 ? '采纳自草稿（首版）' : `采纳自草稿（基于 v${baseVersionNo}）`,
      base_version_id: baseVersionId,
    });

    const marked = await deps.drafts.markAdopted(draftId, version.id);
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
  if (isDraftExpired(row.status, row.expires_at, nowIso())) throw expiredError(row);
  if (row.status === 'adopted') {
    throw AppError.conflict({ reason: 'already_adopted', draft_id: row.id }, '草稿已采纳，无法打回');
  }
  if (row.status === 'discarded') {
    throw AppError.conflict({ reason: 'draft_discarded', draft_id: row.id }, '草稿已放弃，无法打回');
  }

  const trimmed = reply?.trim() ? reply.trim() : null;
  await deps.db.transaction(async (tx) => {
    await deps.drafts.markRejected(draftId, trimmed);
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
  if (row.status !== 'pending') {
    throw AppError.conflict(
      { reason: 'not_pending', draft_id: row.id, status: row.status },
      '只有待确认的草稿可以放弃',
    );
  }

  await deps.db.transaction(async (tx) => {
    const changed = await deps.drafts.markDiscarded(draftId);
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
