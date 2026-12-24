/**
 * 平台内 AI 生成：任务提交、后台执行、取消与选项查询。
 *
 * 【不变量】
 * - 生成成功只创建待审草稿，不写行程真源；
 * - 提示词只含计划资料与补充要求，不含账单 / 结算 / 成员身份；
 * - 个人与平台来源不静默回退；同一来源并发受限，平台来源另有每日次数上限；
 * - 同一 `client_mutation_id` 重复提交返回同一任务，不重复调用模型。
 */
import {
  AI_GENERATION_LIMITS,
  type AiGenerationSource,
  type PlatformPromptPlan,
} from '@tripatlas/core/ai';
import {
  AI_MAX_TOKENS_LIMIT,
  PLACE_LIST_JSON_SCHEMA,
  TRIP_JSON_SCHEMA,
  TRIP_PATCH_JSON_SCHEMA,
  buildTripGenerationLayeredPrompt,
  buildTripPatchLayeredPrompt,
  buildTripPlaceListLayeredPrompt,
  buildTripValidationRepairPrompt,
  extractJsonObject,
  isTripV1,
  normalizeTripCoords,
  normalizeTripEditScope,
  parseTripOutput,
  parseTripPatchOutput,
  resolveAiGenerationLimits,
  selectClearGeocodeCandidate,
  type AiLayeredPrompt,
  type AiPromptMessage,
  type AiProviderUsage,
  type GeocodeCandidate,
  type GeocodeQuery,
  type PlaceGeocoderPort,
  type Trip,
  type TripEditScope,
  type TripIssue,
  type TripPlaceType,
  type TripPromptInput,
  type TripPlaceListEntry,
} from '@tripatlas/core';

import type { Config } from '../../config.js';
import type { Database } from '../../db/driver/types.js';
import type { Logger } from '../../logger.js';
import { hasCapability, type PlanRole } from '../../lib/capabilities.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { UserRepository } from '../auth/repository.js';
import {
  adoptDraft,
  createDraft,
  getDraft,
  type DraftActor,
  type DraftServiceDeps,
  type DraftView,
} from '../drafts/service.js';
import { getVersion, type ItineraryVersionView } from '../itinerary/service.js';
import type { MemberRepository } from '../members/repository.js';
import type { PlanRow } from '../plans/repository.js';
import { executeBoundDraftAdoptForMember } from '../syncLibrary/commandRoutes.js';
import { SyncLibraryRepository } from '../syncLibrary/repository.js';
import type { AiCatalogService } from './catalogService.js';
import type { AiProviderClient } from './providers.js';
import { AiRepository, type AiJobRow } from './repository.js';
import {
  DEFAULT_PLATFORM_DAILY_LIMIT,
  DEFAULT_PLATFORM_MAX_CONCURRENCY,
  loadPlatformRuntimeConfig,
  loadUserRuntimeConfig,
} from './settingsService.js';

/** 生成服务依赖（含草稿域与成员 / 用户仓储）。 */
export interface AiGenerationDeps extends DraftServiceDeps {
  config: Config;
  ai: AiRepository;
  provider: AiProviderClient;
  secretKey: string;
  members: MemberRepository;
  users: UserRepository;
  /** 当前生效的 AI 模型目录（解析思考强度目录能力与输出上限）。 */
  catalog: AiCatalogService;
}

/** 任务对外状态（`finalizing` 对内不暴露，统一显示为生成中）。 */
export type AiJobPublicStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** 任务视图。 */
export interface AiJobView {
  id: string;
  plan_id: string;
  status: AiJobPublicStatus;
  source: AiGenerationSource;
  /** 个人任务返回本人模型；平台任务不向普通用户暴露具体模型。 */
  model: string | null;
  draft_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** 累计 token 用量（prompt / completion / reasoning / total / calls），未产生调用时为 null。 */
  usage: Record<string, unknown> | null;
  /** 每次模型调用的阶段、耗时与校验问题摘要。 */
  attempts: unknown[] | null;
}

/** 生成入口选项。 */
export interface AiGenerationOptionsView {
  personal_configured: boolean;
  personal_model: string | null;
  platform_available: boolean;
  platform_remaining: number | null;
  default_source: AiGenerationSource | null;
  can_generate: boolean;
  max_days: number;
  max_extra_requirements: number;
  /** 服务端坐标解析是否启用（未配置 key 时为 false）。 */
  geocoding_enabled: boolean;
}

/** 创建任务入参。 */
export interface CreateGenerationInput {
  source: string;
  mode?: 'create' | 'edit';
  /** 基准版本 ID（编辑模式必须等于当前生效版本 id）。 */
  base_version_id?: string;
  extra_requirements?: string;
  days?: number;
  /** 编辑范围：整份或按天；默认整份。 */
  scope?: TripEditScope;
  client_mutation_id: string;
}

/** 任务快照（存入 request_json，执行时不再读取最新计划资料）。 */
interface RequestSnapshot {
  plan: PlatformPromptPlan;
  extra_requirements: string;
  mode?: 'create' | 'edit';
  base_version_id?: string;
  /** 基准版本号（仅用于提示词展示）。 */
  version_no?: number;
  /** 基准版本的行程作者态（编辑补丁的基准）。 */
  base_trip?: Trip;
  /** 编辑范围（仅编辑模式）。 */
  scope?: TripEditScope;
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

/** 取字符串数组。 */
function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : [];
}

/** 行 → 任务视图。 */
function toJobView(row: AiJobRow): AiJobView {
  const status: AiJobPublicStatus =
    row.status === 'finalizing' ? 'running' : (row.status as AiJobPublicStatus);
  return {
    id: row.id,
    plan_id: row.plan_id,
    status,
    source: row.source === 'platform' ? 'platform' : 'personal',
    model: row.source === 'platform' ? null : row.model,
    draft_id: row.draft_id ?? null,
    error_code: row.error_code ?? null,
    error_message: row.error_message ?? null,
    created_at: row.created_at,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    usage: parseJson<Record<string, unknown> | null>(row.usage_json, null),
    attempts: parseJson<unknown[] | null>(row.attempts_json, null),
  };
}

/**
 * 构造计划提示词快照（不含任何账目或成员身份）。
 *
 * @param plan 计划行。
 * @param requestedDays 用户在天数待定场景填写的天数。
 */
export function buildPlanSnapshot(
  plan: PlanRow,
  requestedDays?: number,
): PlatformPromptPlan {
  const destinations = stringArray(parseJson<unknown>(plan.destinations_json, []));
  if (destinations.length === 0) {
    throw new AppError(
      400,
      'PLAN_INFO_INCOMPLETE',
      { fields: ['destinations'] },
      '请先在计划资料中填写至少一个目的地',
    );
  }

  let days: number;
  let dateFrom: string | null = null;
  let dateTo: string | null = null;
  if (plan.start_date && plan.end_date) {
    dateFrom = plan.start_date;
    dateTo = plan.end_date;
    const start = Date.parse(`${plan.start_date}T00:00:00Z`);
    const end = Date.parse(`${plan.end_date}T00:00:00Z`);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      throw new AppError(400, 'PLAN_INFO_INCOMPLETE', { fields: ['start_date', 'end_date'] }, '计划的出发 / 返回日期不合法');
    }
    days = Math.floor((end - start) / 86_400_000) + 1;
  } else if (plan.start_date || plan.end_date) {
    throw new AppError(
      400,
      'PLAN_INFO_INCOMPLETE',
      { fields: ['start_date', 'end_date'] },
      '请补齐出发和返回日期，或在生成页填写行程天数',
    );
  } else {
    const fallback = requestedDays ?? (plan.days ?? undefined);
    if (typeof fallback !== 'number' || !Number.isInteger(fallback)) {
      throw new AppError(400, 'PLAN_INFO_INCOMPLETE', { fields: ['days'] }, '请填写行程天数（1–30 天）');
    }
    days = fallback;
  }
  if (days < 1 || days > AI_GENERATION_LIMITS.maxDays) {
    throw new AppError(
      400,
      'PLAN_INFO_INCOMPLETE',
      { fields: ['days'] },
      `行程天数需在 1–${AI_GENERATION_LIMITS.maxDays} 天之间`,
    );
  }

  const preferences = parseJson<Record<string, unknown>>(plan.preferences_json, {});
  const budgetMinCents = plan.budget_low_cents;
  const budgetMaxCents = plan.budget_high_cents;
  return {
    title: plan.name,
    origin: plan.origin ?? '',
    destinations,
    date_from: dateFrom,
    date_to: dateTo,
    days,
    travelers:
      typeof plan.headcount === 'number' && Number.isInteger(plan.headcount) && plan.headcount > 0
        ? plan.headcount
        : 1,
    budget_min_yuan:
      typeof budgetMinCents === 'number' && Number.isFinite(budgetMinCents) ? Math.round(budgetMinCents / 100) : null,
    budget_max_yuan:
      typeof budgetMaxCents === 'number' && Number.isFinite(budgetMaxCents) ? Math.round(budgetMaxCents / 100) : null,
    preferences: stringArray(preferences['tags']),
    member_roles: stringArray(preferences['member_roles']),
    accommodation_standard:
      typeof preferences['accommodation_standard'] === 'string' ? preferences['accommodation_standard'] : '',
    must_visit: stringArray(parseJson<unknown>(plan.must_visit_json, [])),
    avoid: stringArray(parseJson<unknown>(plan.avoid_json, [])),
    special_needs: plan.special_needs ?? '',
    notes: plan.notes ?? '',
  };
}

/** 查询生成入口选项（个人 / 平台可用性与今日剩余次数）。 */
export async function getGenerationOptions(
  deps: Pick<AiGenerationDeps, 'ai' | 'placeGeocoder'>,
  userId: string,
  canGenerate: boolean,
): Promise<AiGenerationOptionsView> {
  const personal = await deps.ai.getUserConfig(userId);
  const platform = await deps.ai.getPlatformConfig();
  const platformAvailable = Boolean(platform && Number(platform.enabled) === 1);
  let platformRemaining: number | null = null;
  if (platformAvailable) {
    const settings = await deps.ai.getPlatformSettings();
    const dailyLimit = settings ? Number(settings.daily_limit) : DEFAULT_PLATFORM_DAILY_LIMIT;
    const used = await deps.ai.countPlatformJobsSince(userId, utcDayStartIso());
    platformRemaining = Math.max(0, dailyLimit - used);
  }
  return {
    personal_configured: Boolean(personal),
    personal_model: personal?.model ?? null,
    platform_available: platformAvailable,
    platform_remaining: platformRemaining,
    default_source: personal ? 'personal' : platformAvailable ? 'platform' : null,
    can_generate: canGenerate,
    max_days: AI_GENERATION_LIMITS.maxDays,
    max_extra_requirements: AI_GENERATION_LIMITS.maxExtraRequirements,
    geocoding_enabled: Boolean(deps.placeGeocoder),
  };
}

/** 当前 UTC 日起点（每日额度按 UTC 日切分）。 */
function utcDayStartIso(at: Date = new Date()): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())).toISOString();
}

/**
 * 提交生成任务。
 *
 * @returns 任务视图与是否新建（幂等命中时 `created = false`）。
 */
export async function createGenerationJob(
  deps: AiGenerationDeps,
  planId: string,
  userId: string,
  input: CreateGenerationInput,
  runner: { kick: () => void },
): Promise<{ job: AiJobView; created: boolean }> {
  if (input.source !== 'personal' && input.source !== 'platform') {
    throw AppError.validation({ source: '可选值：personal / platform' }, '生成来源不合法');
  }
  const source = input.source as AiGenerationSource;
  const extra = (input.extra_requirements ?? '').trim();
  if (extra.length > AI_GENERATION_LIMITS.maxExtraRequirements) {
    throw AppError.validation(
      { extra_requirements: `最多 ${AI_GENERATION_LIMITS.maxExtraRequirements} 字` },
      '补充要求过长',
    );
  }
  const mutationId = input.client_mutation_id.trim();
  if (!mutationId || mutationId.length > 128) {
    throw AppError.validation({ client_mutation_id: '长度 1–128' }, '幂等键不合法');
  }
  const mode = input.mode ?? 'create';
  if (mode !== 'create' && mode !== 'edit') {
    throw AppError.validation({ mode: '可选值：create / edit' }, '生成模式不合法');
  }

  const existing = await deps.ai.findJobByMutation(userId, mutationId);
  if (existing) return { job: toJobView(existing), created: false };

  const plan = await deps.plans.findById(planId);
  if (!plan) throw AppError.notFound('计划不存在');
  if (plan.deleted_at) throw new AppError(410, 'PLAN_DELETED', { plan_id: planId }, '该旅行在回收站中');
  const snapshotPlan = buildPlanSnapshot(plan, input.days);
  const snapshot: RequestSnapshot = { plan: snapshotPlan, extra_requirements: extra };
  if (mode === 'edit') {
    const active = await deps.itinerary.findActive(planId);
    if (!active) {
      throw AppError.conflict({ reason: 'no_itinerary' }, '该旅行还没有可修改的行程版本');
    }
    const baseVersionId = active.id;
    if (input.base_version_id !== undefined && input.base_version_id !== baseVersionId) {
      throw AppError.conflict(
        { reason: 'version_mismatch', base_version_id: input.base_version_id, current_version_id: baseVersionId },
        '行程已更新，请刷新后重试',
      );
    }
    let baseTrip: Trip;
    try {
      // 版本 data_json 只存行程作者态。
      const parsed = JSON.parse(active.data_json) as unknown;
      if (!isTripV1(parsed)) throw new Error('invalid');
      baseTrip = parsed;
    } catch {
      throw new AppError(500, 'INTERNAL_ERROR', {}, '当前行程数据损坏，无法发起改写');
    }
    if (input.scope !== undefined) {
      const scope = normalizeTripEditScope(input.scope);
      if (scope.kind === 'days') {
        const maxDay = baseTrip.days.length;
        if (scope.day_nos.some((dayNo) => dayNo > maxDay)) {
          throw AppError.validation(
            { scope: `day_nos 必须在 1–${maxDay} 之间` },
            '修改范围超出行程天数',
          );
        }
      }
      snapshot.scope = scope;
    }
    snapshot.mode = 'edit';
    snapshot.base_version_id = baseVersionId;
    snapshot.version_no = Number(active.version_no);
    snapshot.base_trip = baseTrip;
  }

  const jobId = newId('aigen');
  const createdAt = nowIso();
  let settled: AiJobRow | null = null;
  let created = false;

  // 并发上限与每日配额都在同一事务内计数并写入任务，避免并发提交同时通过检查后超额。
  for (let attempt = 0; attempt < 2 && settled === null; attempt += 1) {
    try {
      await deps.db.transaction(
        async (tx) => {
          const ai = new AiRepository(tx as unknown as Database);
          const raced = await ai.findJobByMutation(userId, mutationId);
          if (raced) {
            settled = raced;
            return;
          }

          let configId: string;
          let protocol: string;
          let baseUrl: string;
          let model: string;
          if (source === 'personal') {
            const config = await ai.getUserConfig(userId);
            if (!config) {
              throw new AppError(409, 'AI_NOT_CONFIGURED', { source }, '尚未启用个人 AI 配置，请先到个人管理启用');
            }
            const active = await ai.countActiveJobs(userId, 'personal');
            if (active >= 1) {
              throw new AppError(409, 'AI_BUSY', { source }, '你还有生成任务在进行中，请等它结束');
            }
            configId = config.id;
            protocol = config.protocol;
            baseUrl = config.base_url;
            model = config.model;
          } else {
            const config = await ai.getPlatformConfig();
            if (!config || Number(config.enabled) !== 1) {
              throw new AppError(409, 'AI_NOT_CONFIGURED', { source }, '平台 AI 生成暂未开放');
            }
            const settings = await ai.getPlatformSettings();
            const dailyLimit = settings ? Number(settings.daily_limit) : DEFAULT_PLATFORM_DAILY_LIMIT;
            const used = await ai.countPlatformJobsSince(userId, utcDayStartIso());
            if (used >= dailyLimit) {
              throw new AppError(
                429,
                'AI_QUOTA_EXCEEDED',
                { limit: dailyLimit, used },
                `今日平台生成次数已用完（每人每天 ${dailyLimit} 次）`,
              );
            }
            const maxConcurrency = settings
              ? Math.max(1, Number(settings.max_concurrency))
              : DEFAULT_PLATFORM_MAX_CONCURRENCY;
            const active = await ai.countActiveJobs(userId, 'platform');
            if (active >= maxConcurrency) {
              throw new AppError(409, 'AI_BUSY', { source }, '你还有平台生成任务在进行中，请等它结束');
            }
            configId = config.id;
            protocol = config.protocol;
            baseUrl = config.base_url;
            model = config.model;
          }

          await ai.createJob({
            id: jobId,
            planId,
            userId,
            source,
            configId,
            protocol,
            baseUrl,
            model,
            requestJson: JSON.stringify(snapshot),
            clientMutationId: mutationId,
            createdAt,
          });
          created = true;
        },
        { isolation: 'serializable' },
      );
      break;
    } catch (error) {
      const raced = await deps.ai.findJobByMutation(userId, mutationId);
      if (raced) {
        settled = raced;
        break;
      }
      if (error instanceof AppError || attempt > 0) throw error;
    }
  }

  if (settled !== null) return { job: toJobView(settled), created: false };
  if (!created) throw AppError.conflict({ reason: 'generation_job_not_created' }, '生成任务提交失败，请重试');
  const row = await deps.ai.findJobById(jobId);
  if (!row) throw AppError.notFound('生成任务不存在');
  runner.kick();
  return { job: toJobView(row), created: true };
}

/** 读取任务（仅发起人可见；不可见按不存在处理）。 */
export async function getGenerationJob(
  deps: Pick<AiGenerationDeps, 'ai'>,
  jobId: string,
  userId: string,
): Promise<AiJobView> {
  const row = await deps.ai.findJobById(jobId);
  if (!row || row.user_id !== userId) throw AppError.notFound('生成任务不存在');
  return toJobView(row);
}

/** 读取当前用户在某计划上进行中的生成任务（用于跨页面/设备接续展示）。 */
export async function getActiveGenerationJob(
  deps: Pick<AiGenerationDeps, 'ai'>,
  planId: string,
  userId: string,
): Promise<AiJobView | null> {
  const row = await deps.ai.findActiveJob(userId, planId);
  return row ? toJobView(row) : null;
}

/** 平台 AI 生成结果正式写回入参。 */
export interface AdoptGenerationInput {
  expected_active_version_id?: string | null;
  client_mutation_id?: string;
}

/** 平台 AI 正式写回：把成功任务的草稿采纳为新版本（已绑定计划经命令层）。 */
export async function adoptGenerationDraft(
  deps: AiGenerationDeps,
  jobId: string,
  user: { id: string; platform_role?: string | null },
  context: {
    ip: string;
    userAgent: string | null;
    requestId: string | null;
    idempotencyKey?: string;
  },
  input: AdoptGenerationInput,
): Promise<{
  job: AiJobView;
  draft: DraftView;
  version: ItineraryVersionView;
  write_path: 'bound_command' | 'online';
}> {
  const job = await deps.ai.findJobById(jobId);
  if (!job || job.user_id !== user.id) throw AppError.notFound('生成任务不存在');
  if (job.status !== 'succeeded' || !job.draft_id) {
    throw AppError.conflict(
      { reason: 'ai_job_not_succeeded', status: job.status },
      '生成任务尚未成功完成，无法写回',
    );
  }
  const plan = await deps.plans.findById(job.plan_id);
  if (!plan) throw AppError.notFound('计划不存在');
  if (plan.deleted_at) {
    throw new AppError(410, 'PLAN_DELETED', { plan_id: job.plan_id }, '该旅行在回收站中');
  }
  const member = await deps.members.findByPlanAndUser(job.plan_id, user.id);
  if (!member || member.status !== 'active' || !hasCapability(member.role as PlanRole, 'itinerary:write')) {
    throw AppError.forbidden(
      { capability: 'itinerary:write', plan_id: job.plan_id },
      '当前账号在该旅行中没有执行此操作的权限',
    );
  }
  const draft = await getDraft(deps, job.draft_id, user.id);
  if (draft.plan_id !== job.plan_id) {
    throw AppError.conflict({ reason: 'draft_plan_mismatch', draft_id: draft.id }, '草稿所属计划与生成任务不一致');
  }
  const platformRole = String(user.platform_role ?? 'user');
  const payload = {
    draft_id: draft.id,
    ...(input.expected_active_version_id !== undefined
      ? { expected_active_version_id: input.expected_active_version_id }
      : {}),
  };

  const binding = await new SyncLibraryRepository(deps.db).findBindingByPlan(job.plan_id);
  let version: ItineraryVersionView;
  let draftView: DraftView;
  let writePath: 'bound_command' | 'online';
  if (binding) {
    const result = await executeBoundDraftAdoptForMember(
      { db: deps.db, config: deps.config, logger: deps.logger, members: deps.members },
      {
        planId: job.plan_id,
        userId: user.id,
        platformRole,
        ip: context.ip,
        userAgent: context.userAgent,
        requestId: context.requestId,
        idempotencyKey: context.idempotencyKey || `aigen-adopt:${jobId}`,
        payload,
      },
    );
    const versionId = String(result['version_id'] ?? '');
    if (!versionId) throw AppError.conflict({ reason: 'adopt_result_missing' }, '采纳结果缺少版本 ID');
    version = await getVersion(deps, job.plan_id, versionId);
    draftView = await getDraft(deps, draft.id, user.id);
    writePath = 'bound_command';
  } else {
    if (input.expected_active_version_id !== undefined) {
      const active = await deps.itinerary.findActive(job.plan_id);
      const currentActiveId = active?.id ?? null;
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
    const adopted = await adoptDraft(deps, draft.id, {
      userId: user.id,
      platformRole,
      ip: context.ip,
      userAgent: context.userAgent,
      requestId: context.requestId,
    });
    version = await getVersion(deps, job.plan_id, adopted.version.id);
    draftView = adopted.draft;
    writePath = 'online';
  }
  const freshJob = await deps.ai.findJobById(jobId);
  return { job: toJobView(freshJob ?? job), draft: draftView, version, write_path: writePath };
}

/**
 * 后台任务执行器：进程内认领排队任务，按用户来源并发上限并行执行。
 */
export class AiGenerationRunner {
  private readonly controllers = new Map<string, AbortController>();
  private readonly active = new Set<Promise<void>>();
  private draining = false;
  private kickAgain = false;

  constructor(private readonly deps: AiGenerationDeps) {}

  /** 启动恢复：上次运行中 / 保存中的任务标记中断，排队任务继续执行。 */
  async start(): Promise<void> {
    try {
      const interrupted = await this.deps.ai.failInterrupted(nowIso());
      if (interrupted > 0) {
        this.deps.logger.warn('ai.generation.interrupted', { count: interrupted });
      }
    } catch (error) {
      this.deps.logger.error('ai.generation.recover_failed', {
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    this.kick();
  }

  /** 唤醒调度循环（幂等；没有可执行任务时自然退出）。 */
  kick(): void {
    if (this.draining) {
      // 调度循环可能刚好查到「没有任务」而准备退出；记下这次唤醒，退出前再扫一遍。
      this.kickAgain = true;
      return;
    }
    this.draining = true;
    this.kickAgain = false;
    void this.drain()
      .catch((error: unknown) => {
        this.deps.logger.error('ai.generation.drain_failed', {
          detail: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.draining = false;
        if (this.kickAgain) {
          this.kickAgain = false;
          this.kick();
        }
      });
  }

  /** 取消任务：先落取消状态，再中止正在进行的出站请求。 */
  async cancel(jobId: string, userId: string): Promise<AiJobView> {
    const row = await this.deps.ai.findJobById(jobId);
    if (!row || row.user_id !== userId) throw AppError.notFound('生成任务不存在');
    if (row.status === 'cancelled') return toJobView(row);
    if (row.status === 'finalizing') {
      throw new AppError(409, 'AI_JOB_FINISHED', { status: row.status }, '生成结果正在保存，无法取消');
    }
    if (row.status === 'succeeded' || row.status === 'failed') {
      throw new AppError(409, 'AI_JOB_FINISHED', { status: row.status }, '任务已结束，无法取消');
    }
    const ok = await this.deps.ai.cancelJob(jobId, userId, nowIso());
    if (ok) this.controllers.get(jobId)?.abort();
    const current = await this.deps.ai.findJobById(jobId);
    if (!current) throw AppError.notFound('生成任务不存在');
    if (!ok && current.status !== 'cancelled') {
      throw new AppError(409, 'AI_JOB_FINISHED', { status: current.status }, '任务已结束，无法取消');
    }
    return toJobView(current);
  }

  private async drain(): Promise<void> {
    for (;;) {
      let job: AiJobRow | undefined;
      try {
        const settings = await this.deps.ai.getPlatformSettings();
        const maxPlatformConcurrency = settings
          ? Math.max(1, Number(settings.max_concurrency))
          : DEFAULT_PLATFORM_MAX_CONCURRENCY;
        job = await this.deps.ai.claimNextQueued(maxPlatformConcurrency, nowIso());
      } catch (error) {
        this.deps.logger.error('ai.generation.claim_failed', {
          detail: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (!job) return;
      const controller = new AbortController();
      this.controllers.set(job.id, controller);
      const task = this.runJob(job, controller.signal)
        .catch((error: unknown) => {
          this.deps.logger.error('ai.generation.runner_error', {
            jobId: job?.id,
            detail: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.controllers.delete(job!.id);
          this.active.delete(task);
          this.kick();
        });
      this.active.add(task);
    }
  }

  /** 两阶段生成第一阶段：同一模型配置下提取紧凑地点清单。 */
  private async runPlaceStage(input: {
    jobId: string;
    config: Parameters<AiProviderClient['generate']>[0];
    snapshot: RequestSnapshot;
    tripPlan: TripPromptInput['plan'];
    limits: ReturnType<typeof resolveAiGenerationLimits>;
    signal: AbortSignal;
    usage: UsageAccumulator;
    attempts: Array<Record<string, unknown>>;
  }): Promise<TripPlaceListEntry[] | null> {
    const { jobId, config, snapshot, tripPlan, limits, signal, usage, attempts } = input;
    const prompt = buildTripPlaceListLayeredPrompt({
      plan: tripPlan,
      extra_requirements: snapshot.extra_requirements ?? '',
    });
    let useSchema = true;
    for (let callIndex = 0; callIndex < 2; callIndex += 1) {
      if (signal.aborted) return null;
      const attemptNo = attempts.length + 1;
      const started = Date.now();
      try {
        const result = await this.deps.provider.generate(
          config,
          {
            ...(prompt.system ? { system: prompt.system } : {}),
            messages: [...prompt.messages],
          },
          {
            signal,
            maxOutputChars: AI_GENERATION_LIMITS.maxOutputChars,
            maxTokens: limits.maxTokens,
            timeoutMs: limits.timeoutSeconds * 1000,
            reasoningEffort: limits.reasoningEffort,
            ...(useSchema
              ? { jsonSchema: { name: 'place_list', schema: PLACE_LIST_JSON_SCHEMA, strict: false } }
              : {}),
          },
        );
        accumulateUsage(usage, result.usage);
        const entry: Record<string, unknown> = {
          attempt: attemptNo,
          stage: 'places',
          schema: useSchema,
          duration_ms: Date.now() - started,
          ...(result.usage ? { usage: result.usage } : {}),
        };
        if (result.truncated) {
          attempts.push({
            ...entry,
            ok: false,
            code: 'AI_OUTPUT_INVALID',
            failure_kind: 'truncated',
            message: '地点清单输出达到长度上限被截断',
          });
          return null;
        }
        const entries = parsePlaceListOutput(result.text);
        if (!entries) {
          attempts.push({
            ...entry,
            ok: false,
            code: 'AI_OUTPUT_INVALID',
            failure_kind: 'shape',
            message: '地点清单为空或格式不合法',
          });
          return null;
        }
        attempts.push({ ...entry, ok: true, place_count: entries.length });
        return entries;
      } catch (error) {
        const appError =
          error instanceof AppError ? error : new AppError(500, 'INTERNAL_ERROR', {}, '生成失败，请稍后重试');
        attempts.push({
          attempt: attemptNo,
          stage: 'places',
          ok: false,
          schema: useSchema,
          code: appError.code,
          duration_ms: Date.now() - started,
          message: appError.message.slice(0, 300),
        });
        if (signal.aborted) return null;
        if (useSchema && appError.code === 'AI_REQUEST_REJECTED') {
          useSchema = false;
          continue;
        }
        if (
          (appError.code === 'AI_UNREACHABLE' ||
            appError.code === 'AI_UPSTREAM_ERROR' ||
            appError.code === 'AI_RATE_LIMITED') &&
          callIndex === 0
        ) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          continue;
        }
        this.deps.logger.warn('ai.generation.place_stage_failed', { jobId, code: appError.code });
        return null;
      }
    }
    return null;
  }

  private async runJob(job: AiJobRow, signal: AbortSignal): Promise<void> {
    const usage: UsageAccumulator = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      reasoning_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      cache_miss_tokens: 0,
      calls: 0,
    };
    const attempts: Array<Record<string, unknown>> = [];
    let placesStageUsage: UsageAccumulator | null = null;
    const flushTelemetry = async (): Promise<void> => {
      try {
        const usagePayload: Record<string, unknown> = {
          ...usage,
          ...(usage.prompt_tokens > 0
            ? {
                cache_hit_rate:
                  Math.round((usage.cached_tokens / usage.prompt_tokens) * 10000) / 10000,
              }
            : {}),
          ...(placesStageUsage
            ? {
                stage_usage: {
                  places: placesStageUsage,
                  trip: subtractUsage(usage, placesStageUsage),
                },
              }
            : {}),
        };
        await this.deps.ai.recordTelemetry(
          job.id,
          attempts.length > 0 ? JSON.stringify(usagePayload) : null,
          attempts.length > 0 ? JSON.stringify(attempts) : null,
        );
      } catch (error) {
        this.deps.logger.warn('ai.generation.telemetry_failed', {
          jobId: job.id,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    };
    try {
      const config =
        job.source === 'platform'
          ? await loadPlatformRuntimeConfig(this.deps, job.config_id ?? undefined)
          : await loadUserRuntimeConfig(this.deps, job.user_id, job.config_id ?? undefined);
      const snapshot = parseJson<RequestSnapshot | null>(job.request_json, null);
      if (!snapshot?.plan) {
        throw new AppError(500, 'AI_OUTPUT_INVALID', {}, '生成任务内容损坏，请重新发起');
      }
      const tripPlan = toTripPlan(snapshot.plan);
      const isEdit = snapshot.mode === 'edit' && snapshot.base_trip !== undefined && typeof snapshot.version_no === 'number';
      const baseTrip = isEdit ? (snapshot.base_trip as Trip) : null;
      // 跟随供应商时不改写档位：请求不下发 reasoning_effort，预算按供应商默认预留。
      const limits = resolveAiGenerationLimits(
        {
          reasoning_effort: config.reasoningEffort,
          max_tokens_mode: config.maxTokensMode,
          max_tokens: config.maxTokens,
          timeout_mode: config.timeoutMode,
          timeout_seconds: config.timeoutSeconds,
        },
        snapshot.plan.days,
        { protocol: config.protocol, baseUrl: config.baseUrl, model: config.model },
        this.deps.catalog.current,
      );
      const maxCalls = 3;
      // 自动档遇到长度截断时按次追加预算；其余模式保持用户设定额度。
      let maxTokens = limits.maxTokens;

      // 平台新建生成可按全局开关启用两阶段流程：先用同一模型配置提取地点清单并核实坐标，
      // 再把已核实坐标交给第二阶段生成完整行程；第一阶段或解析失败时自动回退单阶段。
      let coordinateResolutions: Map<string, PlaceStageResolution> | null = null;
      if (job.source === 'platform' && !isEdit && this.deps.placeGeocoder) {
        const settings = await this.deps.ai.getPlatformSettings();
        if (settings?.geocode_during_generation) {
          const callsBeforePlaces = usage.calls;
          const entries = await this.runPlaceStage({
            jobId: job.id,
            config,
            snapshot,
            tripPlan,
            limits,
            signal,
            usage,
            attempts,
          });
          if (usage.calls > callsBeforePlaces) placesStageUsage = snapshotUsage(usage);
          if (entries) {
            coordinateResolutions = await resolvePlaceEntries(
              entries,
              this.deps.placeGeocoder,
              this.deps.geocodingMinConfidence ?? 0.8,
              signal,
              job.id,
              this.deps.logger,
            );
          } else {
            this.deps.logger.warn('ai.generation.place_stage_fallback', { jobId: job.id });
          }
        }
      }

      const coordinateReference = coordinateResolutions
        ? formatCoordinateReference(coordinateResolutions)
        : undefined;
      const basePrompt: AiLayeredPrompt = isEdit && baseTrip
        ? buildTripPatchLayeredPrompt({
            plan: tripPlan,
            version_no: snapshot.version_no as number,
            current_trip: baseTrip,
            extra_requirements: snapshot.extra_requirements ?? '',
            ...(snapshot.scope !== undefined ? { scope: snapshot.scope } : {}),
          })
        : buildTripGenerationLayeredPrompt({
            plan: tripPlan,
            extra_requirements: snapshot.extra_requirements ?? '',
            ...(coordinateReference ? { coordinate_reference: coordinateReference } : {}),
          });
      // 稳定 system 始终不变；校验重试只在末尾追加 assistant 上次输出与 user 校验问题，保持前缀缓存命中。
      const messages: AiPromptMessage[] = [...basePrompt.messages];
      let useSchema = true;
      let validation:
        | ReturnType<typeof parseTripOutput>
        | ReturnType<typeof parseTripPatchOutput>
        | null = null;
      let lastError: AppError | null = null;
      let repairCount = 0;
      for (let callIndex = 0; callIndex < maxCalls; callIndex += 1) {
        if (signal.aborted) return;
        const attemptNo = attempts.length + 1;
        const started = Date.now();
        try {
          const result = await this.deps.provider.generate(
            config,
            {
              ...(basePrompt.system ? { system: basePrompt.system } : {}),
              messages: [...messages],
            },
            {
              signal,
              maxOutputChars: AI_GENERATION_LIMITS.maxOutputChars,
              maxTokens,
              timeoutMs: limits.timeoutSeconds * 1000,
              reasoningEffort: limits.reasoningEffort,
              ...(useSchema
                ? {
                    jsonSchema: isEdit && baseTrip
                      ? { name: 'trip_patch', schema: TRIP_PATCH_JSON_SCHEMA, strict: false }
                      : { name: 'trip', schema: TRIP_JSON_SCHEMA, strict: false },
                  }
                : {}),
            },
          );
          accumulateUsage(usage, result.usage);
          const candidate =
            isEdit && baseTrip
              ? parseTripPatchOutput(result.text, {
                  plan: tripPlan,
                  base_trip: baseTrip,
                  ...(snapshot.scope !== undefined ? { scope: snapshot.scope } : {}),
                })
              : parseTripOutput(result.text, { plan: tripPlan, expectedDays: snapshot.plan.days });
          const entry: Record<string, unknown> = {
            attempt: attemptNo,
            ...(coordinateResolutions ? { stage: 'trip' } : {}),
            schema: useSchema,
            duration_ms: Date.now() - started,
            ...(result.usage ? { usage: result.usage } : {}),
          };
          if (candidate.ok) {
            attempts.push({ ...entry, ok: true });
            validation = candidate;
            break;
          }
          if (result.truncated) {
            attempts.push({
              ...entry,
              ok: false,
              code: 'AI_OUTPUT_INVALID',
              failure_kind: 'truncated',
              message: '模型输出达到长度上限被截断',
            });
            this.deps.logger.warn('ai.generation.truncated', {
              jobId: job.id,
              attempt: attemptNo,
              maxTokens,
            });
            lastError = new AppError(
              502,
              'AI_OUTPUT_INVALID',
              {},
              '模型输出达到长度上限被截断，请提高最大输出额度或降低思考强度后重试',
            );
            const escalated = Math.min(AI_MAX_TOKENS_LIMIT, maxTokens + 16_384);
            if (config.maxTokensMode === 'auto' && escalated > maxTokens && callIndex < maxCalls - 1) {
              maxTokens = escalated;
              continue;
            }
            break;
          }
          attempts.push({
            ...entry,
            ok: false,
            code: 'AI_OUTPUT_INVALID',
            failure_kind: candidate.failure_kind ?? null,
            message: candidate.message.slice(0, 300),
          });
          this.deps.logger.warn('ai.generation.validation_failed', {
            jobId: job.id,
            attempt: attemptNo,
            failure_kind: candidate.failure_kind ?? null,
          });
          lastError = new AppError(502, 'AI_OUTPUT_INVALID', {}, candidate.message);
          const blocking = candidate.issues.filter((issue) => issue.severity === 'blocking');
          const repairableWarn = candidate.issues.filter(
            (issue) =>
              issue.severity === 'warn' &&
              (issue.code === 'TRIP_STEP_SLOT_ORDER' || issue.code === 'TRIP_TIME_ORDER'),
          );
          const repairable = [...blocking, ...repairableWarn];
          const fixable = repairable.length > 0 || isEdit;
          if (candidate.parsed && fixable && repairCount < 2 && callIndex < maxCalls - 1) {
            repairCount += 1;
            const problemLines =
              repairable.length > 0
                ? repairable.slice(0, 8).map((issue: TripIssue) => `- ${issue.path}：${issue.message}`)
                : [`- ${candidate.message}`];
            messages.push(
              {
                role: 'assistant',
                content:
                  result.text.length > 12000 ? `${result.text.slice(0, 12000)}\n…（已截断）` : result.text,
              },
              {
                role: 'user',
                content: buildTripValidationRepairPrompt({
                  mode: isEdit ? 'edit' : 'create',
                  problems: problemLines,
                }),
              },
            );
            continue;
          }
          break;
        } catch (error) {
          const appError =
            error instanceof AppError ? error : new AppError(500, 'INTERNAL_ERROR', {}, '生成失败，请稍后重试');
          attempts.push({
            attempt: attemptNo,
            ...(coordinateResolutions ? { stage: 'trip' } : {}),
            ok: false,
            schema: useSchema,
            code: appError.code,
            duration_ms: Date.now() - started,
            message: appError.message.slice(0, 300),
          });
          lastError = appError;
          if (signal.aborted) return;
          // 网关不支持 response_format：退回纯提示词约束重试一次
          if (useSchema && appError.code === 'AI_REQUEST_REJECTED') {
            useSchema = false;
            continue;
          }
          // 网络 / 上游 / 限流：短退避后重试一次
          if (
            (appError.code === 'AI_UNREACHABLE' ||
              appError.code === 'AI_UPSTREAM_ERROR' ||
              appError.code === 'AI_RATE_LIMITED') &&
            callIndex === 0
          ) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            continue;
          }
          break;
        }
      }
      await flushTelemetry();
      const fresh = await this.deps.ai.findJobById(job.id);
      if (!fresh || fresh.status !== 'running') return;
      if (!validation || !validation.ok) {
        throw lastError ?? new AppError(502, 'AI_BAD_RESPONSE', {}, '生成失败，请稍后重试');
      }
      const accepted = validation;

      const plan = await this.deps.plans.findById(job.plan_id);
      if (!plan || plan.deleted_at) {
        throw new AppError(410, 'PLAN_DELETED', { plan_id: job.plan_id }, '该旅行已在回收站中，未生成草稿');
      }
      const member = await this.deps.members.findByPlanAndUser(job.plan_id, job.user_id);
      if (!member || member.status !== 'active' || !hasCapability(member.role as PlanRole, 'itinerary:write')) {
        throw AppError.forbidden({ plan_id: job.plan_id }, '你已不再具备该旅行的编辑权限，未生成草稿');
      }
      const user = await this.deps.users.findById(job.user_id);
      const actor: DraftActor = {
        userId: job.user_id,
        platformRole: user?.platform_role ?? 'user',
        ip: 'worker',
        userAgent: null,
        requestId: null,
      };

      if (coordinateResolutions && this.deps.placeGeocoder) {
        await canonizeTripPlaceCoordinates(
          accepted.trip,
          coordinateResolutions,
          this.deps.placeGeocoder,
          this.deps.geocodingMinConfidence ?? 0.8,
          signal,
          job.id,
          this.deps.logger,
        );
      }

      if (!(await this.deps.ai.markFinalizing(job.id))) return;
      let draftId: string;
      try {
        const acceptedReply =
          'reply' in accepted && typeof accepted.reply === 'string' ? accepted.reply.trim().slice(0, 2000) : '';
        const draft = await createDraft(this.deps, job.plan_id, actor, {
          trip: accepted.trip as unknown as Record<string, unknown>,
          source_channel: 'platform_ai',
          model_coords: true,
          defer_geocoding: true,
          ...(acceptedReply ? { ai_reply: acceptedReply } : {}),
          ...(snapshot.mode === 'edit' && typeof snapshot.base_version_id === 'string'
            ? { base_version_id: snapshot.base_version_id }
            : {}),
        });
        draftId = draft.id;
      } catch (error) {
        const code = error instanceof AppError ? error.code : 'AI_OUTPUT_INVALID';
        const message = error instanceof AppError ? error.message : '保存草稿失败，请稍后重试';
        await this.deps.ai.markFailed(job.id, code, message, nowIso());
        this.deps.logger.warn('ai.generation.draft_failed', { jobId: job.id, code });
        return;
      }
      await this.deps.ai.markSucceeded(job.id, draftId, nowIso());
      this.deps.logger.info('ai.generation.succeeded', {
        jobId: job.id,
        planId: job.plan_id,
        source: job.source,
        draftId,
        calls: attempts.length,
      });
    } catch (error) {
      await flushTelemetry();
      if (signal.aborted) return;
      const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
      const message = error instanceof AppError ? error.message : '生成失败，请稍后重试';
      await this.deps.ai.markFailed(job.id, code, message, nowIso());
      this.deps.logger.warn('ai.generation.failed', { jobId: job.id, code, calls: attempts.length });
    }
  }
}

interface UsageAccumulator {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  cache_miss_tokens: number;
  calls: number;
}

function accumulateUsage(acc: UsageAccumulator, usage: AiProviderUsage | undefined): void {
  acc.calls += 1;
  if (!usage) return;
  acc.prompt_tokens += usage.promptTokens ?? 0;
  acc.completion_tokens += usage.completionTokens ?? 0;
  acc.reasoning_tokens += usage.reasoningTokens ?? 0;
  acc.cached_tokens += usage.cachedTokens ?? 0;
  acc.cache_write_tokens += usage.cacheWriteTokens ?? 0;
  acc.cache_miss_tokens += usage.cacheMissTokens ?? 0;
  acc.total_tokens += usage.totalTokens ?? (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
}

/** 把平台快照计划转成行程提示词入参（null 日期转 undefined）。 */
function toTripPlan(plan: PlatformPromptPlan): TripPromptInput['plan'] {
  return {
    ...plan,
    date_from: plan.date_from ?? undefined,
    date_to: plan.date_to ?? undefined,
    budget_min_yuan: plan.budget_min_yuan ?? null,
    budget_max_yuan: plan.budget_max_yuan ?? null,
  };
}

/* ── 两阶段生成：地点清单解析、地理编码与坐标归一 ─────────────────── */

const PLACE_TYPES: readonly TripPlaceType[] = ['spot', 'food', 'city', 'area', 'station', 'airport', 'hotel'];

interface PlaceStageResolution {
  entry: TripPlaceListEntry;
  status: 'confirmed' | 'ambiguous' | 'unresolved';
  candidate?: GeocodeCandidate;
  candidates: GeocodeCandidate[];
}

function resolvePlaceType(value: unknown): TripPlaceType | null {
  return typeof value === 'string' && (PLACE_TYPES as readonly string[]).includes(value)
    ? (value as TripPlaceType)
    : null;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 解析第一阶段地点清单；没有合法条目时返回 null，由调用方回退单阶段生成。 */
function parsePlaceListOutput(raw: string): TripPlaceListEntry[] | null {
  const extracted = extractJsonObject(raw);
  if (!extracted) return null;
  let value: unknown;
  try {
    value = JSON.parse(extracted) as unknown;
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const rawPlaces = Array.isArray(record['places']) ? record['places'] : [];
  const entries: TripPlaceListEntry[] = [];
  const seen = new Set<string>();
  for (const item of rawPlaces) {
    if (!item || typeof item !== 'object') continue;
    const entryRecord = item as Record<string, unknown>;
    const name = cleanText(entryRecord['name']);
    const type = resolvePlaceType(entryRecord['type']);
    if (!name || !type) continue;
    let key = cleanText(entryRecord['key']) || `place-${entries.length + 1}`;
    key = key.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || `place-${entries.length + 1}`;
    while (seen.has(key)) key = `${key}-${entries.length + 1}`;
    seen.add(key);
    const searchQuery = cleanText(entryRecord['search_query']) || name;
    entries.push({
      key,
      name,
      type,
      city: cleanText(entryRecord['city']),
      address: cleanText(entryRecord['address']),
      search_query: searchQuery,
    });
    if (entries.length >= 80) break;
  }
  return entries.length > 0 ? entries : null;
}

function geocodeQueryForPlace(entry: TripPlaceListEntry): GeocodeQuery {
  const queryName = entry.search_query || entry.name;
  return {
    name: queryName,
    placeType: entry.type,
    ...(entry.city ? { city: entry.city } : {}),
    ...(entry.address ? { address: entry.address } : {}),
  };
}

async function resolvePlaceEntry(
  entry: TripPlaceListEntry,
  geocoder: PlaceGeocoderPort,
  minConfidence: number,
  signal?: AbortSignal,
): Promise<PlaceStageResolution> {
  try {
    const resolved = await geocoder.resolve(
      geocodeQueryForPlace(entry),
      signal ? { signal } : undefined,
    );
    const picked = selectClearGeocodeCandidate(Array.isArray(resolved) ? resolved : [], minConfidence);
    if (picked.winner) {
      return { entry, status: 'confirmed', candidate: picked.winner, candidates: picked.candidates.slice(0, 5) };
    }
    if (picked.candidates.length > 0) {
      return { entry, status: 'ambiguous', candidates: picked.candidates.slice(0, 5) };
    }
    return { entry, status: 'unresolved', candidates: [] };
  } catch {
    return { entry, status: 'unresolved', candidates: [] };
  }
}

/** 并发受限地解析地点清单，保持输入顺序返回。 */
async function resolvePlaceEntries(
  entries: readonly TripPlaceListEntry[],
  geocoder: PlaceGeocoderPort,
  minConfidence: number,
  signal: AbortSignal,
  jobId: string,
  logger: Logger,
): Promise<Map<string, PlaceStageResolution>> {
  const results: PlaceStageResolution[] = new Array(entries.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= entries.length) return;
      if (signal.aborted) return;
      results[index] = await resolvePlaceEntry(entries[index]!, geocoder, minConfidence, signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, entries.length) }, () => worker()));
  const resolutions = new Map<string, PlaceStageResolution>();
  if (signal.aborted) return resolutions;
  for (const result of results) {
    if (result) resolutions.set(result.entry.key, result);
  }
  const counts = { confirmed: 0, ambiguous: 0, unresolved: 0 };
  for (const result of resolutions.values()) counts[result.status] += 1;
  logger.info('ai.generation.places_geocoded', { jobId, total: resolutions.size, ...counts });
  return resolutions;
}

function canonicalCoordinates(candidate: GeocodeCandidate): Record<string, unknown> {
  return {
    lat: candidate.lat,
    lng: candidate.lng,
    crs: 'gcj02',
    precision: candidate.precision ?? 'exact',
    source: 'provider',
  };
}

function formatCoordinateReference(resolutions: ReadonlyMap<string, PlaceStageResolution>): string {
  const lines: string[] = [
    '【平台已核实的地点坐标】',
    '以下地点已由平台地图服务核实。正式行程中请沿用相同的 place key；状态为「已核实」的地点必须使用给出的坐标；状态为「多候选」的地点只能从列出的候选坐标中选一个作为 coords，不确定就省略；状态为「未核实」的地点请省略 coords。可以补充其他真实地点（使用新的英文/拼音 key），平台会在保存草稿前再次核实新增地点的坐标。',
  ];
  for (const [key, resolution] of resolutions) {
    const { entry } = resolution;
    const label = `${key}（${entry.name}，${entry.type}${entry.city ? `，${entry.city}` : ''}）`;
    if (resolution.status === 'confirmed' && resolution.candidate) {
      const precision = resolution.candidate.precision === 'approximate' ? '近似行政区坐标' : '精确坐标';
      lines.push(`- ${label}：已核实 ${resolution.candidate.lat.toFixed(6)},${resolution.candidate.lng.toFixed(6)}（${precision}）`);
    } else if (resolution.status === 'ambiguous') {
      const options = resolution.candidates
        .map((candidate, index) => `${index + 1}. ${candidate.name} ${candidate.lat.toFixed(6)},${candidate.lng.toFixed(6)}${candidate.formattedAddress ? ` ${candidate.formattedAddress}` : ''}`)
        .join('；');
      lines.push(`- ${label}：多候选，请从候选中选择坐标或省略：${options}`);
    } else {
      lines.push(`- ${label}：未核实到坐标，请省略 coords`);
    }
  }
  return lines.join('\n');
}

function coordinateDistanceMeters(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const latRad = ((aLat + bLat) / 2) * (Math.PI / 180);
  const dy = (aLat - bLat) * 110_540;
  const dx = (aLng - bLng) * 111_320 * Math.cos(latRad);
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * 第二阶段输出后强制执行平台坐标：
 * - 第一阶段已核实地点按 key 覆盖为坐标服务返回的规范坐标；
 * - 多候选地点只接受候选列表内的坐标（200 米容差），否则移除模型坐标；
 * - 未核实地点移除模型坐标；
 * - 第二阶段新增地点先在线核实，再写入规范坐标。
 */
async function canonizeTripPlaceCoordinates(
  trip: Trip,
  resolutions: Map<string, PlaceStageResolution>,
  geocoder: PlaceGeocoderPort,
  minConfidence: number,
  signal: AbortSignal,
  jobId: string,
  logger: Logger,
): Promise<void> {
  const placeMap = (trip as unknown as { places: Record<string, Record<string, unknown>> }).places ?? {};
  const newEntries: TripPlaceListEntry[] = [];
  for (const [key, rawPlace] of Object.entries(placeMap)) {
    if (resolutions.has(key) || !rawPlace || typeof rawPlace !== 'object') continue;
    const name = cleanText(rawPlace['name']);
    const type = resolvePlaceType(rawPlace['type']);
    if (!name || !type) continue;
    newEntries.push({
      key,
      name,
      type,
      city: cleanText(rawPlace['city']),
      address: cleanText(rawPlace['address']),
      search_query: name,
    });
  }
  if (newEntries.length > 0) {
    const extraResolutions = await resolvePlaceEntries(
      newEntries,
      geocoder,
      minConfidence,
      signal,
      jobId,
      logger,
    );
    for (const [key, resolution] of extraResolutions) resolutions.set(key, resolution);
  }
  const counts = { confirmed: 0, ambiguous: 0, unresolved: 0, newly_geocoded: newEntries.length };
  for (const [key, rawPlace] of Object.entries(placeMap)) {
    if (!rawPlace || typeof rawPlace !== 'object') continue;
    const resolution = resolutions.get(key);
    if (!resolution) continue;
    if (resolution.status === 'confirmed' && resolution.candidate) {
      rawPlace['coords'] = canonicalCoordinates(resolution.candidate);
      counts.confirmed += 1;
      continue;
    }
    if (resolution.status === 'ambiguous' && resolution.candidates.length > 0) {
      const modelCoords = normalizeTripCoords(rawPlace['coords']);
      const matched = modelCoords
        ? resolution.candidates.find(
            (candidate) =>
              coordinateDistanceMeters(modelCoords.lat, modelCoords.lng, candidate.lat, candidate.lng) <= 200,
          )
        : undefined;
      if (matched) {
        rawPlace['coords'] = canonicalCoordinates(matched);
        counts.confirmed += 1;
      } else {
        delete rawPlace['coords'];
        counts.ambiguous += 1;
      }
      continue;
    }
    delete rawPlace['coords'];
    counts.unresolved += 1;
  }
  logger.info('ai.generation.canonical_coords_applied', { jobId, ...counts });
}

function snapshotUsage(usage: UsageAccumulator): UsageAccumulator {
  return { ...usage };
}

function subtractUsage(total: UsageAccumulator, base: UsageAccumulator): UsageAccumulator {
  return {
    prompt_tokens: Math.max(0, total.prompt_tokens - base.prompt_tokens),
    completion_tokens: Math.max(0, total.completion_tokens - base.completion_tokens),
    total_tokens: Math.max(0, total.total_tokens - base.total_tokens),
    reasoning_tokens: Math.max(0, total.reasoning_tokens - base.reasoning_tokens),
    cached_tokens: Math.max(0, total.cached_tokens - base.cached_tokens),
    cache_write_tokens: Math.max(0, total.cache_write_tokens - base.cache_write_tokens),
    cache_miss_tokens: Math.max(0, total.cache_miss_tokens - base.cache_miss_tokens),
    calls: Math.max(0, total.calls - base.calls),
  };
}
