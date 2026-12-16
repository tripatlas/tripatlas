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
import { diffTrips, type TripDiff } from '@tripatlas/shared/edit';

import { AppError } from '../../lib/errors.js';
import { addDaysIso, newId, nowIso } from '../../lib/ids.js';
import { findIdempotentResult, recordIdempotentResult } from '../../lib/idempotency.js';
import { writeAudit } from '../../lib/audit.js';
import {
  createVersion,
  normalizeTripPayloadCrs,
  sanitizeTripPayload,
  toVersionSummary,
  type ItineraryServiceDeps,
  type ItineraryVersionSummary,
} from '../itinerary/service.js';
import type { ItineraryVersionRow } from '../itinerary/repository.js';
import { DraftRepository, type DraftRow } from './repository.js';

/** 草稿保留期（天）。 */
export const DRAFT_TTL_DAYS = 30;

/** 草稿状态（**过期不落库**，由 `expires_at` 推导）。 */
export const DRAFT_STATUSES = ['pending', 'adopted', 'rejected'] as const;

/** 草稿状态字面量联合。 */
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/** 对外可见的状态（含由时间推导出的 `expired`）。 */
export type DraftEffectiveStatus = DraftStatus | 'expired';

/** 草稿来源通道。 */
export const DRAFT_SOURCE_CHANNELS = ['inbox_html', 'inbox_json', 'inbox_text', 'ai_mcp', 'platform_ai', 'manual'] as const;

/** 草稿来源通道字面量联合。 */
export type DraftSourceChannel = (typeof DRAFT_SOURCE_CHANNELS)[number];

/** 草稿提示项（导入 / 接入侧的说明，展示给用户）。 */
export interface DraftIssue {
  /** 机器可读码，如 `LEDGER_FIELD_STRIPPED`。 */
  code: string;
  /** 中文提示。 */
  message: string;
  /** 相关字段名。 */
  fields?: string[];
}

/** 基准版本冲突（前端提示「基于 v5，当前 v7」）。 */
export interface DraftConflict {
  /** 草稿基于的版本号。 */
  base_version_no: number;
  /** 当前最新版本号。 */
  current_version_no: number;
}

/** 草稿摘要（列表项）。 */
export interface DraftSummary {
  id: string;
  plan_id: string;
  base_version_no: number;
  status: DraftEffectiveStatus;
  source_channel: string;
  created_at: string;
  expires_at: string;
  /** 是否已过期（仅 `pending` 会过期）。 */
  expired: boolean;
  adopted_version_id: string | null;
  /** 提示项条数（列表不返回全文，详情才有）。 */
  issues_count: number;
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
  /** 基准版本号；缺省 = 当前最新版本号。 */
  base_version_no?: number;
  /** 导入 / 接入侧的提示项。 */
  issues?: DraftIssue[];
  /** 幂等键。 */
  client_mutation_id?: string;
}

/** 记账域字段被剥离时记入 `issues` 的那一条（R-3）。 */
function ledgerIssue(fields: readonly string[]): DraftIssue {
  return {
    code: 'LEDGER_FIELD_STRIPPED',
    message: `已忽略记账域字段（${fields.join('、')}）：账单永不被行程草稿影响`,
    fields: [...fields],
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
      return fields ? { code, message, fields } : { code, message };
    })
    .filter((item): item is DraftIssue => item !== null);
}

/** 判断一条草稿行是否「按时间已过期」。 */
function isRowExpired(row: DraftRow, at: string): boolean {
  // 【只有 pending 会过期】已采纳 / 已打回是终态 —— 30 天后打开仍应显示「已采纳」，
  // 而不是把终态改写成一个看起来像失败的「已过期」。
  if (row.status !== 'pending') return false;
  return Date.parse(row.expires_at) <= Date.parse(at);
}

/** 计算基准版本冲突（`base < current` 才有冲突；`base > current` 属数据异常）。 */
function buildConflict(baseVersionNo: number, currentVersionNo: number): DraftConflict | null {
  if (baseVersionNo < currentVersionNo) {
    return { base_version_no: baseVersionNo, current_version_no: currentVersionNo };
  }
  return null;
}

// ── 构造响应 ───────────────────────────────────────────────────────────

/** 行 → 摘要。 */
function toSummary(row: DraftRow, at: string): DraftSummary {
  const expired = isRowExpired(row, at);
  return {
    id: row.id,
    plan_id: row.plan_id,
    base_version_no: Number(row.base_version_no),
    status: expired ? 'expired' : (row.status as DraftStatus),
    source_channel: row.source_channel,
    created_at: row.created_at,
    expires_at: row.expires_at,
    expired,
    adopted_version_id: row.adopted_version_id ?? null,
    issues_count: parseIssues(row.issues).length,
  };
}

/** 找到基准版本行（版本列表已按 `version_no` 倒序）。 */
function findBaseVersion(versions: readonly ItineraryVersionRow[], baseVersionNo: number): ItineraryVersionRow | undefined {
  return versions.find((row) => Number(row.version_no) === baseVersionNo);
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
  const currentRow = versions[0];
  const currentVersionNo = Number(currentRow?.version_no ?? 0);
  const payload = parseJson<Record<string, unknown>>(row.payload, {});
  const conflict = buildConflict(summary.base_version_no, currentVersionNo);

  const baseline = summary.base_version_no > 0 ? findBaseVersion(versions, summary.base_version_no) : undefined;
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
  // 1) 载荷口径与落版本完全一致（R-2 / R-3）：记账域字段剥离，其余未知字段拒绝。
  const sanitized = sanitizeTripPayload(input.payload);
  if (sanitized.unknownFields.length > 0) {
    throw AppError.validation(
      { unknown_fields: sanitized.unknownFields },
      `草稿载荷包含未知字段：${sanitized.unknownFields.join(', ')}`,
    );
  }

  // 2) 基准版本：缺省 = 当前最新；高于当前 → 数据异常，直接拒绝（不留脏数据）。
  const currentVersionNo = await deps.itinerary.currentVersionNo(planId);
  const baseVersionNo = input.base_version_no ?? currentVersionNo;
  if (baseVersionNo > currentVersionNo) throw baseAheadError(baseVersionNo, currentVersionNo);

  const issues: DraftIssue[] = [...(input.issues ?? [])];
  if (sanitized.ledgerFields.length > 0) issues.push(ledgerIssue(sanitized.ledgerFields));

  // 入口一次 CRS 归一化：显式 WGS-84 的坐标转成 GCJ-02，其余原样（不按范围猜测）。
  const payload = normalizeTripPayloadCrs(sanitized.payload);

  const draftId = newId('draft');
  const createdAt = nowIso();
  const expiresAt = addDaysIso(createdAt, DRAFT_TTL_DAYS);

  // 3) 草稿写入 + 幂等记录同事务（与 `itinerary/service.ts` 的写法一致）。
  const resolvedId = await deps.db.transaction(async (tx) => {
    if (input.client_mutation_id) {
      const existing = await findIdempotentResult(tx, input.client_mutation_id);
      if (existing) return existing;
    }
    await deps.drafts.create({
      id: draftId,
      planId,
      baseVersionNo,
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
    if (input.client_mutation_id) {
      await recordIdempotentResult(tx, input.client_mutation_id, actor.userId, planId, draftId);
    }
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
        status: 'pending',
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    return draftId;
  });

  // 4) 幂等命中 → 返回首次创建的那条草稿（不重复写审计）。
  if (resolvedId !== draftId) {
    const existingRow = await deps.drafts.findById(resolvedId);
    if (!existingRow) throw AppError.notFound('草稿不存在');
    return {
      id: existingRow.id,
      plan_id: existingRow.plan_id,
      base_version_no: Number(existingRow.base_version_no),
      status: existingRow.status as DraftStatus,
      created_at: existingRow.created_at,
      expires_at: existingRow.expires_at,
      conflict: buildConflict(Number(existingRow.base_version_no), currentVersionNo),
    };
  }

  return {
    id: draftId,
    plan_id: planId,
    base_version_no: baseVersionNo,
    status: 'pending',
    created_at: createdAt,
    expires_at: expiresAt,
    conflict: buildConflict(baseVersionNo, currentVersionNo),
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
  const row = await deps.drafts.findById(draftId);
  if (!row) throw AppError.notFound('草稿不存在');

  const baseVersionNo = Number(row.base_version_no);

  // 已采纳 → 幂等返回首次落成的版本（重复点击不会产生第二个版本）。
  if (row.status === 'adopted' && row.adopted_version_id) {
    const existing = await deps.itinerary.findByPlanAndId(row.plan_id, row.adopted_version_id);
    if (!existing) {
      throw AppError.conflict({ reason: 'adopted_version_missing', draft_id: row.id }, '草稿已采纳，但对应版本已被删除');
    }
    return { draft: await toView(deps, row), version: toVersionSummary(existing) };
  }

  if (isRowExpired(row, nowIso())) throw expiredError(row);

  const currentVersionNo = await deps.itinerary.currentVersionNo(row.plan_id);
  if (baseVersionNo > currentVersionNo) throw baseAheadError(baseVersionNo, currentVersionNo);

  // 基准落后仍允许采纳，但响应里带 `conflict`（前端提示「基于 v5，当前 v7」）。
  const conflict = buildConflict(baseVersionNo, currentVersionNo);
  const payload = parseJson<Record<string, unknown>>(row.payload, {});

  const version = await createVersion(deps, row.plan_id, actor.userId, {
    payload,
    source: 'ai',
    note: baseVersionNo === 0 ? '采纳自草稿（首版）' : `采纳自草稿（基于 v${baseVersionNo}）`,
  });

  await deps.db.transaction(async (tx) => {
    await deps.drafts.markAdopted(draftId, version.id);
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'draft.adopt',
      targetType: 'draft',
      targetId: draftId,
      result: 'success',
      beforeSnapshot: { status: row.status, base_version_no: baseVersionNo },
      afterSnapshot: {
        status: 'adopted',
        version_id: version.id,
        version_no: version.version_no,
        base_version_no: baseVersionNo,
        current_version_no: currentVersionNo,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const adoptedRow = await deps.drafts.findById(draftId);
  if (!adoptedRow) throw AppError.notFound('草稿不存在');
  const versionRow = await deps.itinerary.findByPlanAndId(row.plan_id, version.id);
  if (!versionRow) throw AppError.notFound('行程版本不存在');
  const draft = await toView(deps, adoptedRow);
  // 【conflict 用「采纳前」算出来的那一份】采纳刚落了一个新版本，`toView` 会拿
  // 采纳后的最新版本号重新比对，于是「基准 1 / 采纳前当前 1」会变成「基准 1 / 当前 2」
  // —— 那是在向用户提示一个刚刚已经被解决掉的冲突。因此这里覆盖为采纳前的判定。
  return { draft: { ...draft, conflict }, version: toVersionSummary(versionRow) };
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
  if (isRowExpired(row, nowIso())) throw expiredError(row);
  if (row.status === 'adopted') {
    throw AppError.conflict({ reason: 'already_adopted', draft_id: row.id }, '草稿已采纳，无法打回');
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
