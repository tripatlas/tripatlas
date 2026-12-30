/**
 * Web 在线服务 HTTP 适配器的领域用例实现（wire 映射 + 端口语义）。
 * ---------------------------------------------------------------
 * Web 端唯一数据源是服务端数据库：本模块负责把服务端 wire 响应映射成共享 UI
 * 使用的领域类型，并通过 `onlineServices.tsx` 注入页面。纯分摊 / 结算规则直接使用
 * `@tripatlas/core` 与 `@tripatlas/ui/online`，不在此处另存一份。
 *
 * 数据流：OnlineServices → services/http/onlineApi → services/http/* → server。
 */

import type { Expense, Member, Phase, TripData } from '@tripatlas/core/types';
import type { ExpenseSettlementSnapshot, InvitationPreview } from '@tripatlas/core/contracts';
import { requireConfirmedSettlement, type Trip, type TripOp } from '@tripatlas/core';

import { ApiError, downloadBlob, request, uploadOctets } from './client';
import { adminApi, type AdminPlanDetail, type AdminQuery } from './admin';
import {
  aiApi,
  type AiCatalogAutoRefreshInput,
  type AiCatalogView,
  type AiConfigProfileInput,
  type AiConfigProfileView,
  type AiConfigTestInput,
  type AiConnectionTestView,
  type AiModelOption,
  type AiModelsInput,
  type AiGenerationJob,
  type AiGenerationOptionsView,
  type CreateAiGenerationInput,
  type McpAccessView,
  type McpConfigInput,
  type McpConfigView,
  type PlatformAiConfigProfileInput,
  type PlatformAiConfigProfileView,
  type PlatformAiSettingsInput,
  type PlatformAiSettingsView,
} from './ai';
import { draftsApi, type DraftSummary } from './drafts';
import { archivesApi } from './archives';
import {
  expenseApi,
  fromExpenseRevision,
  toCreateExpenseCommandPayload,
  toUpdateExpenseCommandPayload,
  type ExpenseRevisionCommandValue,
  type Receipt,
} from './expenses';
import { itineraryApi } from './itinerary';
import { memberApi, type InvitationResult } from './members';
import { planApi } from './plans';
import { shareApi, toCreateShareLinkBody, type CreateShareLinkOptions } from './share';
import type {
  AdminPlanListItem,
  AdminUserListItem,
  ArchiveRestoreResult,
  AuditLog,
  DraftApplyInput,
  DraftApplyResult,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  PagedResponse,
  Plan,
  PlanForm,
  PlanSummary,
  PublicPlanDTO,
  ShareLinkCreated,
  ShareLinkMeta,
  OnlineAccountDeletionStatus,
  OnlineAdminPageQuery,
  OnlineCreateInviteLinkInput,
  OnlineCreatedInviteLink,
  OnlineDeletedPlanSummary,
  OnlineInviteLinkUserView,
  OnlineInviteLinkView,
  OnlineMailConfigInput,
  OnlineMailConfigView,
  OnlinePagedResult,
  OnlineRegistrationMode,
  OnlineRegistrationPolicyView,
} from '@tripatlas/ui/online';
import { newId } from '@tripatlas/core/format';

/* ── 计划 ─────────────────────────────────────────────────── */

/** 列出「我参与的」计划（服务端已按参与者裁剪）。 */
export async function listPlans(
  sort: 'created_at' | 'start_date' = 'created_at',
): Promise<PlanSummary[]> {
  return planApi.list(sort);
}

/** 列出我拥有的回收站计划。 */
export async function listDeletedPlans(): Promise<OnlineDeletedPlanSummary[]> {
  return planApi.listDeleted();
}

/**
 * 读取计划详情。
 *
 * @param planId 计划 id。
 * @returns 计划；不存在（404）返回 `undefined`，其它错误原样抛出。
 */
export async function getPlan(planId: string): Promise<Plan | undefined> {
  try {
    return await planApi.detail(planId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

/**
 * 创建计划（服务端按 token 决定 owner 并自动建 owner 成员）。
 *
 * @param form 表单。
 */
export async function createPlan(form: PlanForm): Promise<Plan> {
  return planApi.create(form);
}

/** 从独立路线创建计划；重试同一次提交时复用调用方提供的幂等键。 */
export async function createPlanFromRoute(input: {
  title: string;
  dateFrom: string;
  trip: Trip;
  clientMutationId?: string;
}): Promise<Plan> {
  return planApi.createFromRoute({
    title: input.title,
    date_from: input.dateFrom,
    trip: input.trip,
    client_mutation_id: input.clientMutationId ?? newId('mut'),
  });
}

/** 已绑定计划命令基线（与服务端 baseline 端点字段对齐）。 */
interface SyncBaseline {
  plan_id?: string;
  library_id?: string;
  epoch?: number;
  library_seq?: number;
  revision: number;
  projection_etag?: string;
  tokens: Record<string, string>;
  registers?: unknown;
}

/** 读取已绑定计划当前字段组修订令牌与基线修订。 */
async function getSyncBaseline(planId: string): Promise<SyncBaseline> {
  return request<SyncBaseline>(
    `/api/plans/${encodeURIComponent(planId)}/sync-commands/baseline`,
  );
}

function isPlanNotBound(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'CONFLICT') return false;
  const details = error.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { reason?: unknown }).reason === 'plan_not_bound'
  );
}

/** 读取可选基线：未绑定返回 null，其他错误（鉴权/网络/服务异常）原样抛出。 */
async function readOptionalSyncBaseline(planId: string): Promise<SyncBaseline | null> {
  try {
    return await getSyncBaseline(planId);
  } catch (error) {
    if (isPlanNotBound(error)) return null;
    throw error;
  }
}

interface PlanUpdateCommandPayload {
  payload: Record<string, unknown>;
  registers: string[];
}

/**
 * 将计划资料补丁转换为命令层完整字段组载荷。
 * 日期与预算均无 GET 合并来源，必须成对提供；空值明确编码为 null（清除）。
 */
export function toPlanUpdateCommandPayload(patch: Partial<PlanForm>): PlanUpdateCommandPayload {
  const payload: Record<string, unknown> = {};
  const registers: string[] = [];
  if (patch.title !== undefined) {
    payload['title'] = patch.title;
    registers.push('plan/title');
  }
  if (patch.origin !== undefined) {
    payload['origin'] = patch.origin;
    registers.push('plan/origin');
  }
  if (patch.destinations !== undefined) {
    payload['destinations'] = patch.destinations;
    registers.push('plan/destinations');
  }
  const hasDateFrom = 'date_from' in patch;
  const hasDateTo = 'date_to' in patch;
  if (hasDateFrom || hasDateTo) {
    if (hasDateFrom !== hasDateTo) {
      throw new ApiError(400, '更新日期需同时提供 date_from 与 date_to', 'VALIDATION_ERROR');
    }
    payload['dates'] = {
      start_date: patch.date_from ? patch.date_from : null,
      end_date: patch.date_to ? patch.date_to : null,
    };
    registers.push('plan/dates');
  }
  if (patch.travelers !== undefined) {
    payload['travelers'] = patch.travelers;
    registers.push('plan/travelers');
  }
  const hasBudgetMin = 'budget_min' in patch;
  const hasBudgetMax = 'budget_max' in patch;
  if (hasBudgetMin || hasBudgetMax) {
    if (hasBudgetMin !== hasBudgetMax) {
      throw new ApiError(400, '更新预算需同时提供 budget_min 与 budget_max', 'VALIDATION_ERROR');
    }
    const toCents = (value: number | undefined): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : null;
    payload['budget_low_cents'] = toCents(patch.budget_min);
    payload['budget_high_cents'] = toCents(patch.budget_max);
    registers.push('plan/budget');
  }
  if (patch.preferences !== undefined) {
    payload['preferences'] = { tags: patch.preferences };
    registers.push('plan/preferences');
  }
  if (patch.accommodation_standard !== undefined) {
    payload['accommodation_standard'] =
      patch.accommodation_standard === '' ? null : patch.accommodation_standard;
    registers.push('plan/accommodationStandard');
  }
  if (patch.member_roles !== undefined) {
    payload['member_roles'] = patch.member_roles;
    registers.push('plan/memberRoles');
  }
  if (patch.notes !== undefined) {
    payload['notes'] = patch.notes;
    registers.push('plan/notes');
  }
  return { payload, registers };
}

function fieldBaseTokens(baseline: SyncBaseline, registers: readonly string[]): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const register of registers) {
    tokens[register] = baseline.tokens?.[register] ?? 'absent';
  }
  return tokens;
}

/** 读取计划资料编辑基线：未绑定返回 null。 */
export async function getPlanSyncBaseline(
  planId: string,
): Promise<{ revision: number; tokens: Record<string, string> } | null> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (!baseline) return null;
  return { revision: baseline.revision, tokens: baseline.tokens ?? {} };
}

interface PlanFileUpdateOptions {
  /** 打开表单时读到的基线 revision。 */
  baseRevision?: string;
  /** 打开表单时读到的字段组令牌（仅包含本次要改的寄存器）。 */
  baseTokens?: Record<string, string>;
}

async function executePlanUpdateCommand(
  planId: string,
  prepared: PlanUpdateCommandPayload,
  baseline: SyncBaseline,
  options?: PlanFileUpdateOptions,
): Promise<void> {
  if (prepared.registers.length === 0) return;
  const tokens: Record<string, string> = {};
  for (const register of prepared.registers) {
    tokens[register] = options?.baseTokens?.[register] ?? baseline.tokens?.[register] ?? 'absent';
  }
  await executeSyncCommand(
    planId,
    'plan.update',
    prepared.payload,
    options?.baseRevision ?? String(baseline.revision),
    undefined,
    tokens,
  );
}

/**
 * 更新计划。
 *
 * 已绑定计划直接读取基线后提交字段组 `plan.update` 命令，不从计划详情补字段；
 * 未绑定计划走旧 PATCH；若 PATCH 时并发进入绑定（PLAN_BOUND_COMMAND_ONLY），
 * 重新读取基线后改走命令，不做 GET 计划合并读改写。
 */
export async function updatePlan(
  planId: string,
  patch: Partial<PlanForm>,
  options?: PlanFileUpdateOptions,
): Promise<void> {
  const prepared = toPlanUpdateCommandPayload(patch);
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) {
    await executePlanUpdateCommand(planId, prepared, baseline, options);
    return;
  }
  try {
    await planApi.update(planId, patch);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    await executePlanUpdateCommand(planId, prepared, await getSyncBaseline(planId), options);
  }
}

/** 同步命令层（已绑定计划写入的统一入口）。 */
async function executeSyncCommand(
  planId: string,
  command: string,
  payload: unknown,
  baseRevisionId?: number | string | null,
  idempotencyKey?: string,
  baseTokens?: Record<string, string>,
): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(
    `/api/plans/${encodeURIComponent(planId)}/sync-commands`,
    {
      method: 'POST',
      body: {
        command,
        payload,
        base_revision_id: baseRevisionId === undefined || baseRevisionId === null ? null : String(baseRevisionId),
        ...(baseTokens ? { base_tokens: baseTokens } : {}),
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      },
    },
  );
}

/** 当前计划的开放冲突（命令层只读）。 */
interface SyncConflictWire {
  conflict_id: string;
  plan_id?: string;
  register: string;
  candidates: Array<{
    opId: string;
    origin: { replicaId: string; replicaSeq: number };
    value: unknown;
    valueHash: string;
  }>;
  created_at?: string;
  updated_at?: string;
  resolution_endpoint?: string;
  resolvable?: boolean;
  unresolvable_reason?: string;
  unresolvable_reason_text?: string;
}

export async function listSyncConflicts(planId: string): Promise<SyncConflictWire[]> {
  const raw = await request<{ conflicts?: SyncConflictWire[] }>(
    `/api/plans/${encodeURIComponent(planId)}/sync-commands/conflicts`,
  );
  return Array.isArray(raw.conflicts) ? raw.conflicts : [];
}

export async function resolveSyncConflict(
  planId: string,
  conflictId: string,
  choice: { candidateId?: string; value?: unknown },
  idempotencyKey?: string,
): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(
    `/api/plans/${encodeURIComponent(planId)}/sync-commands/conflicts/${encodeURIComponent(conflictId)}/resolve`,
    {
      method: 'POST',
      body: {
        ...(choice.candidateId !== undefined ? { chosen_candidate_id: choice.candidateId } : { chosen_value: choice.value }),
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      },
    },
  );
}

async function executePlanLifecycleCommand(
  planId: string,
  action: 'delete' | 'restore',
  baseline: SyncBaseline,
): Promise<void> {
  await executeSyncCommand(
    planId,
    action === 'delete' ? 'plan.delete' : 'plan.restore',
    {},
    String(baseline.revision),
    undefined,
    fieldBaseTokens(baseline, ['plan/lifecycle']),
  );
}

async function runPlanLifecycle(planId: string, action: 'delete' | 'restore'): Promise<void> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) {
    await executePlanLifecycleCommand(planId, action, baseline);
    return;
  }
  try {
    if (action === 'delete') await planApi.remove(planId);
    else await planApi.restore(planId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    await executePlanLifecycleCommand(planId, action, await getSyncBaseline(planId));
  }
}

/** 软删除计划（已绑定计划直接带基线走命令层）。 */
export async function deletePlan(planId: string): Promise<void> {
  await runPlanLifecycle(planId, 'delete');
}

/** 恢复（撤销软删除）计划（已绑定计划直接带基线走命令层）。 */
export async function restorePlan(planId: string): Promise<void> {
  await runPlanLifecycle(planId, 'restore');
}

/** 转移计划所有权（薄透传；服务端强制角色变更）。 */
export async function transferPlanOwnership(planId: string, toMemberId: string): Promise<void> {
  await planApi.transferOwnership(planId, { to_member_id: toMemberId });
}

/* ── 行程版本（摘要 + 按需详情） ───────────────────────────── */

/** 列出某计划的全部行程版本摘要（按版本号倒序）。 */
export async function listVersions(planId: string): Promise<ItineraryVersionSummary[]> {
  const bundle = await itineraryApi.detail(planId);
  return bundle.versions;
}

/** 行程打包读取结果（+ active 内联详情）。 */
interface ItineraryBundleResult {
  /** 全部版本摘要。 */
  versions: ItineraryVersionSummary[];
  /** 当前生效版本摘要。 */
  active: ItineraryVersionSummary | null;
  /** 当前生效版本详情（含正文；无版本为 null）。 */
  activeDetail: ItineraryVersionDetail | null;
}

/**
 * 一次取回摘要列表 + 生效版本详情。
 *
 * @param planId 计划 id。
 */
export async function getItineraryBundle(planId: string): Promise<ItineraryBundleResult> {
  const bundle = await itineraryApi.detail(planId);
  const activeDetail: ItineraryVersionDetail | null = bundle.active
    ? {
        ...bundle.active,
        trip: bundle.activeTrip ?? ({} as Trip),
        data: bundle.activeData ?? ({} as TripData),
        phases: bundle.activePhases,
      }
    : null;
  return { versions: bundle.versions, active: bundle.active, activeDetail };
}

/** 读取指定版本详情。 */
export async function getVersionDetail(
  planId: string,
  versionId: string,
): Promise<ItineraryVersionDetail> {
  return itineraryApi.version(planId, versionId);
}

/** 取某计划的当前行程（生效版本详情）。 */
export async function getActiveItinerary(
  planId: string,
): Promise<ItineraryVersionDetail | null> {
  const bundle = await getItineraryBundle(planId);
  return bundle.activeDetail;
}

/** 已绑定计划的版本写命令结果（版本 id 与当前生效指针）。 */
interface ItineraryVersionMutationResult {
  versionId: string;
  activeVersionId: string | null;
}

function versionIdFromResult(result: Record<string, unknown>): string {
  const id = result['version_id'];
  if (typeof id !== 'string' || id.length === 0) {
    throw new ApiError(502, '同步命令响应缺少 version_id', 'INVALID_RESPONSE');
  }
  return id;
}

async function activeVersionId(planId: string): Promise<string | null> {
  return (await itineraryApi.detail(planId)).active?.id ?? null;
}

async function runBoundVersionCreate(
  planId: string,
  input: SaveItineraryVersionInput,
  baseline: SyncBaseline,
): Promise<ItineraryVersionDetail> {
  const expectedActive =
    input.expectedActiveVersionId !== undefined
      ? input.expectedActiveVersionId
      : await activeVersionId(planId);
  const payload: Record<string, unknown> = {
    source: input.source,
    expected_active_version_id: expectedActive,
  };
  if (input.ops !== undefined) {
    payload['ops'] = input.ops;
    const baseVersionId = input.baseVersionId !== undefined ? input.baseVersionId : expectedActive;
    if (baseVersionId) payload['base_version_id'] = baseVersionId;
  } else if (input.trip !== undefined) {
    payload['payload'] = input.trip;
    if (input.baseVersionId) payload['base_version_id'] = input.baseVersionId;
  }
  if (input.importLevel) payload['import_level'] = input.importLevel;
  if (input.note) payload['note'] = input.note;
  if (input.mode) payload['kind'] = input.mode;
  const result = await executeSyncCommand(
    planId,
    'version.create',
    payload,
    String(baseline.revision),
    newId('mut'),
    fieldBaseTokens(baseline, ['plan/activeVersionId']),
  );
  return getVersionDetail(planId, versionIdFromResult(result));
}

/**
 * 保存一个新的行程版本（导入 / 手改 / 回退 / 采纳 AI 草稿都走这里）。
 *
 * 已绑定计划直接带 `expected_active_version_id` 与基线发 `version.create`；
 * 未绑定计划走在线行程路由。返回**详情**（已生效）。
 */
export async function saveItineraryVersion(input: SaveItineraryVersionInput): Promise<ItineraryVersionDetail> {
  const baseline = await readOptionalSyncBaseline(input.planId);
  if (baseline) return runBoundVersionCreate(input.planId, input, baseline);
  try {
    return await itineraryApi.createVersion(input.planId, {
      ...(input.ops !== undefined ? { ops: input.ops } : {}),
      ...(input.trip !== undefined ? { trip: input.trip } : {}),
      ...(input.baseVersionId !== undefined ? { baseVersionId: input.baseVersionId } : {}),
      ...(input.expectedActiveVersionId !== undefined
        ? { expectedActiveVersionId: input.expectedActiveVersionId }
        : {}),
      source: input.source,
      ...(input.importLevel ? { importLevel: input.importLevel } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.mode ? { kind: input.mode } : {}),
      clientMutationId: newId('mut'),
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    const bound = await getSyncBaseline(input.planId);
    return runBoundVersionCreate(input.planId, input, bound);
  }
}

/** 版本保存入参：提交行程语义操作（就地编辑 / AI 补丁）或整份行程（导入 / 回退）。 */
export interface SaveItineraryVersionInput {
  planId: string;
  /** 相对基准版本的行程语义操作。 */
  ops?: TripOp[];
  /** 整份行程作者态。 */
  trip?: Trip;
  source: ItineraryVersionDetail['source'];
  importLevel?: 'L0' | 'L1' | 'L2' | 'L3';
  note?: string;
  /** 基准 / 派生来源版本 ID（命令层 `base_version_id`）。 */
  baseVersionId?: string | null;
  /** 乐观并发：仅当当前生效版本等于该值时才允许写入。 */
  expectedActiveVersionId?: string | null;
  /** 写入种类：缺省生成编号版本；snapshot 只保存未封存快照（不占版本号）。 */
  mode?: 'version' | 'snapshot';
}

/**
 * 「设为当前」= 以某个历史版本为内容**落一个新版本**（不做原地回退）。
 * 已绑定计划走 `version.create` 并携带 `base_version_id`。
 */
export async function restoreItineraryVersion(
  planId: string,
  from: ItineraryVersionDetail,
): Promise<ItineraryVersionDetail> {
  return saveItineraryVersion({
    planId,
    trip: from.trip,
    source: 'restore',
    note: `回退自 v${from.version_no}`,
    baseVersionId: from.id,
  });
}

/** 阶段更新入参（命令层创建派生版本）。 */
interface SaveItineraryPhasesInput {
  phases: Phase[];
  baseVersionId?: string;
  expectedActiveVersionId?: string | null;
}

/** 更新阶段：已绑定计划走 `version.set_phases` 派生新版本；未绑定计划走在线阶段路由。 */
export async function saveItineraryPhases(
  planId: string,
  input: SaveItineraryPhasesInput,
): Promise<ItineraryVersionMutationResult> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (!baseline) {
    await itineraryApi.savePhases(planId, input.phases);
    return { versionId: '', activeVersionId: await activeVersionId(planId) };
  }
  const currentActive = input.expectedActiveVersionId !== undefined
    ? input.expectedActiveVersionId
    : await activeVersionId(planId);
  const baseVersionId = input.baseVersionId ?? currentActive;
  const registers = ['plan/activeVersionId'];
  if (baseVersionId) registers.push(`itin/${baseVersionId}/content`);
  const result = await executeSyncCommand(
    planId,
    'version.set_phases',
    {
      phases: input.phases,
      base_version_id: baseVersionId,
      expected_active_version_id: currentActive,
    },
    String(baseline.revision),
    newId('mut'),
    fieldBaseTokens(baseline, registers),
  );
  const versionId = versionIdFromResult(result);
  return {
    versionId,
    activeVersionId: typeof result['active_version_id'] === 'string' ? result['active_version_id'] : versionId,
  };
}

/** 在线切换生效版本指针：已绑定计划走 `version.activate`；未绑定计划沿用旧模型生成回退版本。 */
export async function activateItineraryVersion(
  planId: string,
  versionId: string,
): Promise<ItineraryVersionMutationResult> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (!baseline) {
    const from = await getVersionDetail(planId, versionId);
    const restored = await restoreItineraryVersion(planId, from);
    return { versionId: restored.id, activeVersionId: restored.id };
  }
  const currentActive = await activeVersionId(planId);
  const result = await executeSyncCommand(
    planId,
    'version.activate',
    { version_id: versionId, expected_active_version_id: currentActive },
    String(baseline.revision),
    newId('mut'),
    fieldBaseTokens(baseline, ['plan/activeVersionId', `itin/${versionId}/lifecycle`]),
  );
  return {
    versionId,
    activeVersionId: typeof result['active_version_id'] === 'string' ? result['active_version_id'] : versionId,
  };
}

/** 删除版本（墓碑）：已绑定计划走 `version.delete`；未绑定计划走旧删除路由。 */
export async function deleteItineraryVersion(
  planId: string,
  versionId: string,
): Promise<ItineraryVersionMutationResult> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (!baseline) {
    await itineraryApi.removeVersion(planId, versionId);
    return { versionId, activeVersionId: await activeVersionId(planId) };
  }
  const currentActive = await activeVersionId(planId);
  const result = await executeSyncCommand(
    planId,
    'version.delete',
    { version_id: versionId, expected_active_version_id: currentActive },
    String(baseline.revision),
    newId('mut'),
    fieldBaseTokens(baseline, ['plan/activeVersionId', `itin/${versionId}/lifecycle`]),
  );
  const nextActive = result['active_version_id'];
  return {
    versionId,
    activeVersionId: typeof nextActive === 'string' ? nextActive : null,
  };
}

/* ── 成员 ─────────────────────────────────────────────────── */

/** 列出成员（owner 排最前）。 */
export async function listMembers(planId: string): Promise<Member[]> {
  const members = await memberApi.list(planId);
  return [...members].sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : 0));
}

/**
 * 邀请成员（返回邀请链接；对方登录后通过链接加入，**不会**立刻新增成员）。
 *
 * @param planId 计划 id。
 * @param role 邀请角色（admin / participant）。
 */
export async function inviteMember(
  planId: string,
  role: Member['role'],
): Promise<InvitationResult> {
  const invitedRole = role === 'owner' ? 'participant' : role;
  return memberApi.invite(planId, { role: invitedRole });
}

/** 预览成员邀请（需登录；不加入计划）。 */
export async function previewInvitation(token: string): Promise<InvitationPreview> {
  return memberApi.previewInvitation(token);
}

/** 接受成员邀请（需登录；成功返回加入后的成员信息）。 */
export async function acceptInvitation(token: string): Promise<Member> {
  return memberApi.acceptInvitation(token);
}

/** 修改成员角色。 */
export async function updateMemberRole(
  planId: string,
  memberId: string,
  role: Member['role'],
): Promise<void> {
  await memberApi.updateRole(planId, memberId, { role });
}

/** 移除成员（软删除；有未结清余额或账目无法确认时需 confirm）。 */
export async function removeMember(planId: string, memberId: string, confirm = false): Promise<void> {
  await memberApi.remove(planId, memberId, confirm);
}

/** 解除成员账号链接（保留成员为匿名成员）。 */
export async function unlinkMember(planId: string, memberId: string): Promise<void> {
  await memberApi.unlinkAccount(planId, memberId);
}

/** 当前账号成员退出计划（有未结清余额或账目无法确认时需 confirm）。 */
export async function leavePlan(planId: string, confirm = false): Promise<void> {
  await memberApi.leavePlan(planId, confirm);
}

/** 匿名成员角色：不能是 owner。 */
type AnonymousMemberRole = 'admin' | 'participant';

/** 新增匿名成员入参。 */
interface AddAnonymousMemberInput {
  displayName: string;
  role?: AnonymousMemberRole;
  seq?: number;
}

/** 修改匿名成员资料/顺序/角色入参。 */
interface UpdateAnonymousMemberInput {
  displayName?: string;
  role?: AnonymousMemberRole;
  seq?: number;
}

async function executeMemberCommand(
  planId: string,
  command: 'member.add' | 'member.update' | 'member.remove',
  payload: Record<string, unknown>,
  baseline: SyncBaseline,
  registers: string[],
): Promise<void> {
  await executeSyncCommand(
    planId,
    command,
    payload,
    String(baseline.revision),
    undefined,
    registers.length > 0 ? fieldBaseTokens(baseline, registers) : undefined,
  );
}

/** 新增匿名成员（必须走已绑定计划的 member.add 命令）。 */
export async function addAnonymousMember(
  planId: string,
  input: AddAnonymousMemberInput,
): Promise<void> {
  const baseline = await getSyncBaseline(planId);
  const payload: Record<string, unknown> = { display_name: input.displayName };
  if (input.role !== undefined) payload['role'] = input.role;
  if (input.seq !== undefined) payload['seq'] = input.seq;
  await executeMemberCommand(planId, 'member.add', payload, baseline, []);
}

/**
 * 修改匿名成员资料/显示名/顺序/角色。
 * 只提交显式提供的字段并携带对应字段组令牌，不读当前成员行套补丁。
 */
export async function updateAnonymousMember(
  planId: string,
  memberId: string,
  patch: UpdateAnonymousMemberInput,
): Promise<void> {
  const payload: Record<string, unknown> = { member_id: memberId };
  const registers: string[] = [];
  if (patch.displayName !== undefined) {
    payload['display_name'] = patch.displayName;
    registers.push(`member/${memberId}/profile`);
  }
  if (patch.seq !== undefined) {
    payload['seq'] = patch.seq;
    if (!registers.includes(`member/${memberId}/profile`)) {
      registers.push(`member/${memberId}/profile`);
    }
  }
  if (patch.role !== undefined) {
    payload['role'] = patch.role;
    registers.push(`member/${memberId}/role`);
  }
  if (registers.length === 0) {
    throw new ApiError(400, '至少提供一个要修改的成员字段', 'VALIDATION_ERROR');
  }
  const baseline = await getSyncBaseline(planId);
  await executeMemberCommand(planId, 'member.update', payload, baseline, registers);
}

/** 软删除匿名成员（member.remove 写 lifecycle，不删除历史账单引用）。 */
export async function removeAnonymousMember(planId: string, memberId: string): Promise<void> {
  const baseline = await getSyncBaseline(planId);
  await executeMemberCommand(
    planId,
    'member.remove',
    { member_id: memberId },
    baseline,
    [`member/${memberId}/lifecycle`],
  );
}

/* ── 账单 ─────────────────────────────────────────────────── */

/** 账单查询参数（透传 `expenseApi`）。 */
interface ListExpensesQuery {
  /** 起始日期（含）。 */
  from?: string;
  /** 结束日期（含）。 */
  to?: string;
  /** 阶段 id。 */
  phase?: string;
  /** 费用类别。 */
  category?: string;
  /** 支付方式。 */
  method?: string;
  /** 成员 id。 */
  member?: string;
  /** 页码。 */
  page?: number;
  /** 每页条数（1–200）。 */
  pageSize?: number;
}

/** 列出单页账单（服务端按角色裁剪）。 */
export async function listExpenses(
  planId: string,
  query: ListExpensesQuery = {},
): Promise<Expense[]> {
  return expenseApi.list(planId, query);
}

/**
 * 拉取全部未删除账单，逐页读取直到最后一页。
 * 结算与统计依赖完整账目，不能只看第一页。
 */
export async function listExpensesAll(planId: string, query: Omit<ListExpensesQuery, 'page' | 'pageSize'> = {}): Promise<Expense[]> {
  const pageSize = 200;
  const all: Expense[] = [];
  for (let page = 1; ; page += 1) {
    const rows = await expenseApi.list(planId, { ...query, page, pageSize });
    all.push(...rows);
    if (rows.length < pageSize) return all;
  }
}

/** @deprecated 不携带校验状态，改用 getSettlementSnapshot，最早于 2.0.0 移除。 */
export async function getSettlementBalances(
  planId: string,
): Promise<Array<{ member_id: string; due: number; paid: number; net: number }>> {
  const snapshot = await getSettlementSnapshot(planId);
  requireConfirmedSettlement(snapshot.complete, snapshot.balanced);
  return snapshot.balances;
}

/** 读取按角色裁剪的结算输入状态、余额与可见转账建议。 */
export async function getSettlementSnapshot(planId: string): Promise<ExpenseSettlementSnapshot> {
  const response: unknown = await expenseApi.settlement(planId);
  if (
    typeof response !== 'object' || response === null || Array.isArray(response) ||
    typeof (response as Record<string, unknown>)['balanced'] !== 'boolean' ||
    typeof (response as Record<string, unknown>)['complete'] !== 'boolean' ||
    !Array.isArray((response as Record<string, unknown>)['balances']) ||
    !Array.isArray((response as Record<string, unknown>)['transfers'])
  ) {
    throw new Error('结算响应不完整，请检查服务端版本');
  }
  const { balanced, complete, balances, transfers } = response as ExpenseSettlementSnapshot;
  return { balanced, complete, balances, transfers: balanced && complete ? transfers : [] };
}

function expenseFromCommandResult(planId: string, result: Record<string, unknown>): Expense {
  const expenseId = result['expense_id'];
  const revision = result['expense'];
  if (
    typeof expenseId !== 'string' ||
    !revision ||
    typeof revision !== 'object' ||
    Array.isArray(revision)
  ) {
    throw new Error('账单命令响应格式不正确');
  }
  return fromExpenseRevision(planId, expenseId, revision as unknown as ExpenseRevisionCommandValue);
}

async function createExpenseWithBaseline(
  planId: string,
  expense: Expense,
  baseline: SyncBaseline,
  mutationId: string,
): Promise<Expense> {
  const result = await executeSyncCommand(
    planId,
    'expense.create',
    toCreateExpenseCommandPayload(expense),
    String(baseline.revision),
    mutationId,
  );
  return expenseFromCommandResult(planId, result);
}

/** 新增账单（已绑定计划走 `expense.create`，未绑定走旧路由）。 */
export async function createExpense(
  planId: string,
  expense: Expense,
  mutationId = newId('mut'),
): Promise<Expense> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) return createExpenseWithBaseline(planId, expense, baseline, mutationId);
  try {
    return await expenseApi.create(planId, expense, mutationId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return createExpenseWithBaseline(planId, expense, await getSyncBaseline(planId), mutationId);
  }
}

async function updateExpenseWithBaseline(
  planId: string,
  expenseId: string,
  patch: Partial<Expense>,
  baseline: SyncBaseline,
): Promise<Expense> {
  const result = await executeSyncCommand(
    planId,
    'expense.update',
    toUpdateExpenseCommandPayload(expenseId, patch),
    String(baseline.revision),
    undefined,
    fieldBaseTokens(baseline, [`expense/${expenseId}/revision`]),
  );
  return expenseFromCommandResult(planId, result);
}

/** 更新账单（已绑定计划走整修订 `expense.update`，未绑定走旧路由）。 */
export async function updateExpense(
  planId: string,
  expenseId: string,
  patch: Partial<Expense>,
): Promise<Expense> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) return updateExpenseWithBaseline(planId, expenseId, patch, baseline);
  try {
    return await expenseApi.update(planId, expenseId, patch);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return updateExpenseWithBaseline(planId, expenseId, patch, await getSyncBaseline(planId));
  }
}

async function deleteExpenseWithBaseline(
  planId: string,
  expenseId: string,
  baseline: SyncBaseline,
): Promise<void> {
  await executeSyncCommand(
    planId,
    'expense.delete',
    { expense_id: expenseId },
    String(baseline.revision),
    undefined,
    fieldBaseTokens(baseline, [`expense/${expenseId}/lifecycle`]),
  );
}

/** 软删除账单（已绑定计划走 `expense.delete`，未绑定走旧路由）。 */
export async function deleteExpense(planId: string, expenseId: string): Promise<void> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) {
    await deleteExpenseWithBaseline(planId, expenseId, baseline);
    return;
  }
  try {
    await expenseApi.remove(planId, expenseId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    await deleteExpenseWithBaseline(planId, expenseId, await getSyncBaseline(planId));
  }
}

async function restoreExpenseWithBaseline(
  planId: string,
  expenseId: string,
  baseline: SyncBaseline,
): Promise<Expense> {
  await executeSyncCommand(
    planId,
    'expense.restore',
    { expense_id: expenseId },
    String(baseline.revision),
    undefined,
    fieldBaseTokens(baseline, [`expense/${expenseId}/lifecycle`]),
  );
  const restored = (await listExpensesAll(planId)).find((item) => item.id === expenseId);
  if (!restored) throw new Error('恢复后的账单未找到');
  return restored;
}

/** 恢复账单（已绑定计划走 `expense.restore`，未绑定走旧路由）。 */
export async function restoreExpense(planId: string, expenseId: string): Promise<Expense> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) return restoreExpenseWithBaseline(planId, expenseId, baseline);
  try {
    return await expenseApi.restore(planId, expenseId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return restoreExpenseWithBaseline(planId, expenseId, await getSyncBaseline(planId));
  }
}

/** 为账单上传票据（最多 3 张，单张不超过 5MB）。 */
interface UploadedAttachmentBlob {
  sha256: string;
  byte_size: number;
  mime_type: string;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function receiptFromAttachment(
  planId: string,
  expenseId: string,
  receipt: UploadedAttachmentBlob & { attachmentId: string; fileName: string; createdAt: string },
): Receipt {
  return {
    id: receipt.attachmentId,
    plan_id: planId,
    expense_id: expenseId,
    file_name: receipt.fileName,
    mime: receipt.mime_type,
    size_bytes: receipt.byte_size,
    sha256: receipt.sha256,
    created_at: receipt.createdAt,
    url: `/api/plans/${planId}/sync-commands/attachments/${receipt.attachmentId}/content`,
  };
}

async function uploadBoundReceipts(
  planId: string,
  expenseId: string,
  files: File[],
): Promise<Receipt[]> {
  const receipts: Receipt[] = [];
  for (const file of files) {
    const bytes = await file.arrayBuffer();
    const sha256 = await sha256Hex(bytes);
    const mime = (file.type || 'application/octet-stream').toLowerCase();
    const uploaded = await uploadOctets<UploadedAttachmentBlob>(
      `/api/plans/${planId}/sync-commands/attachments/blobs`,
      bytes,
      {
        'Content-Type': 'application/octet-stream',
        'x-blob-sha256': sha256,
        'x-blob-mime': mime,
      },
    );
    const baseline = await getSyncBaseline(planId);
    const attachmentId = newId('att');
    await executeSyncCommand(
      planId,
      'attachment.add',
      {
        expense_id: expenseId,
        attachment_id: attachmentId,
        file_name: file.name,
        mime_type: uploaded.mime_type,
        byte_size: uploaded.byte_size,
        sha256: uploaded.sha256,
      },
      String(baseline.revision),
    );
    receipts.push(receiptFromAttachment(planId, expenseId, {
      ...uploaded,
      attachmentId,
      fileName: file.name,
      createdAt: new Date().toISOString(),
    }));
  }
  return receipts;
}

/**
 * 上传票据：已绑定计划逐文件上传 blob 后通过 `attachment.add` 命令登记引用；
 * 未绑定计划沿用旧上传路由，并发进入绑定时重新读取基线改走命令。
 */
export async function uploadReceipt(
  planId: string,
  expenseId: string,
  files: File[],
): Promise<Receipt[]> {
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) return uploadBoundReceipts(planId, expenseId, files);
  try {
    return await expenseApi.uploadReceipt(planId, expenseId, files);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return uploadBoundReceipts(planId, expenseId, files);
  }
}

/** 墓碑删除附件：已绑定计划走 `attachment.delete` 命令，未绑定计划回退旧票据删除接口。 */
export async function deleteAttachment(
  planId: string,
  expenseId: string,
  attachmentId: string,
): Promise<void> {
  const deleteBound = async (baseline: NonNullable<Awaited<ReturnType<typeof readOptionalSyncBaseline>>>): Promise<void> => {
    await executeSyncCommand(
      planId,
      'attachment.delete',
      { expense_id: expenseId, attachment_id: attachmentId },
      String(baseline.revision),
      undefined,
      fieldBaseTokens(baseline, [
        `expense/${expenseId}/revision`,
        `attachment/${attachmentId}/lifecycle`,
      ]),
    );
  };
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) {
    await deleteBound(baseline);
    return;
  }
  try {
    await expenseApi.deleteReceipt(planId, attachmentId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    await deleteBound(await getSyncBaseline(planId));
  }
}

/** 下载票据：优先读取绑定计划的附件内容端点，未命中时回退旧票据端点。 */
export async function downloadReceipt(
  receiptId: string,
  planId?: string,
  options?: { signal?: AbortSignal },
): Promise<Blob> {
  const signal = options?.signal;
  if (planId) {
    try {
      return await downloadBlob(
        `/api/plans/${planId}/sync-commands/attachments/${encodeURIComponent(receiptId)}/content`,
        signal,
      );
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 409)) throw error;
    }
  }
  return expenseApi.downloadReceipt(receiptId, signal);
}

/* ── 分摊 / 结算（口径全部来自 @tripatlas/core/split） ────── */

/** 列出分享链接（服务端已显式映射，`created_by` 为创建者成员 id）。 */
export async function listShareLinks(planId: string): Promise<ShareLinkMeta[]> {
  return shareApi.list(planId);
}

/**
 * 创建分享链接（创建者从 token 取，无需前端传）。
 *
 * @param planId 计划 id。
 * @param options 创建选项。
 */
export async function createShareLink(
  planId: string,
  options: CreateShareLinkOptions,
): Promise<ShareLinkCreated> {
  return shareApi.create(planId, toCreateShareLinkBody(options));
}

/** 撤销分享链接（立即失效）。 */
export async function revokeShareLink(planId: string, linkId: string): Promise<void> {
  await shareApi.revoke(planId, linkId);
}

/**
 * 读取公开分享数据（**只走服务端**；分享页完全由服务端 DTO 渲染）。
 *
 * @param token 分享令牌。
 * @returns 公开 DTO；不存在 / 已撤销 / 过期（404）返回 null，其它错误原样抛出。
 */
export async function getPublicPlan(token: string): Promise<PublicPlanDTO | null> {
  try {
    return await shareApi.publicPlan(token);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/* ── 平台管理 ─────────────────────────────────────────────── */

const ADMIN_DENIED = '普通用户无权访问平台管理接口';

/** 把 403 映射成友好文案（其余错误原样抛出）。 */
function mapAdminError(error: unknown): never {
  if (error instanceof ApiError && error.status === 403) throw new Error(ADMIN_DENIED);
  throw error;
}

/** 全平台计划列表（只读）。 */
export async function adminListPlans(
  query: AdminQuery = {},
): Promise<PagedResponse<AdminPlanListItem>> {
  try {
    return await adminApi.listPlans({ page: 1, pageSize: 20, ...query });
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 全平台用户列表（邮箱脱敏）。 */
export async function adminListUsers(
  query: AdminQuery = {},
): Promise<PagedResponse<AdminUserListItem>> {
  try {
    return await adminApi.listUsers({ page: 1, pageSize: 20, ...query });
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 审计日志列表（只增不改、不可删除）。 */
export async function adminListAuditLogs(
  query: AdminQuery = {},
): Promise<PagedResponse<AuditLog>> {
  try {
    return await adminApi.listAuditLogs({ page: 1, pageSize: 20, ...query });
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 封禁用户（必须填写理由；服务端强制「不能禁自己」）。 */
export async function adminBanUser(
  userId: string,
  reason: string,
  bannedUntil?: string,
): Promise<void> {
  try {
    await adminApi.banUser(userId, bannedUntil ? { reason, banned_until: bannedUntil } : { reason });
  } catch (error) {
    mapAdminError(error);
  }
}

/** 解除封禁。 */
export async function adminUnbanUser(userId: string): Promise<void> {
  try {
    await adminApi.unbanUser(userId);
  } catch (error) {
    mapAdminError(error);
  }
}

/** 重置密码（下发一次性凭证，不落明文）。 */
export async function adminResetPassword(userId: string): Promise<void> {
  try {
    await adminApi.resetPassword(userId);
  } catch (error) {
    mapAdminError(error);
  }
}

/** 授予超级管理员（必须填写理由；不能自我提权）。 */
export async function adminGrantSuperadmin(userId: string, reason: string): Promise<void> {
  try {
    await adminApi.grantSuperadmin(userId, { reason });
  } catch (error) {
    mapAdminError(error);
  }
}

/** 回收超级管理员（必须填写理由；最后一个超管不可被回收）。 */
export async function adminRevokeSuperadmin(userId: string, reason: string): Promise<void> {
  try {
    await adminApi.revokeSuperadmin(userId, { reason });
  } catch (error) {
    mapAdminError(error);
  }
}

/** 读取平台注册策略（超管）。 */
export async function adminGetRegistrationPolicy(): Promise<OnlineRegistrationPolicyView> {
  try {
    return await adminApi.getRegistrationPolicy();
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 保存平台注册策略与邮箱验证开关（超管）。 */
export async function adminSaveRegistrationPolicy(input: {
  mode: OnlineRegistrationMode;
  email_verification_enabled: boolean;
}): Promise<OnlineRegistrationPolicyView> {
  try {
    return await adminApi.saveRegistrationPolicy(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 读取邮件服务配置（超管；不含密码）。 */
export async function adminGetMailConfig(): Promise<OnlineMailConfigView> {
  try {
    return await adminApi.getMailConfig();
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 保存邮件服务配置（超管）。 */
export async function adminSaveMailConfig(input: OnlineMailConfigInput): Promise<OnlineMailConfigView> {
  try {
    return await adminApi.saveMailConfig(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 发送测试邮件（超管；成功后配置才标记已验证）。 */
export async function adminTestMailConfig(to: string): Promise<OnlineMailConfigView> {
  try {
    return await adminApi.testMailConfig(to);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 分页查看注册邀请链接（超管）。 */
export async function adminListInviteLinks(
  query: OnlineAdminPageQuery = {},
): Promise<OnlinePagedResult<OnlineInviteLinkView>> {
  try {
    return await adminApi.listInviteLinks(query);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 创建注册邀请链接（超管；完整 token 只在本次响应返回）。 */
export async function adminCreateInviteLink(
  input: OnlineCreateInviteLinkInput,
): Promise<OnlineCreatedInviteLink> {
  try {
    return await adminApi.createInviteLink(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 吊销注册邀请链接（超管）。 */
export async function adminRevokeInviteLink(id: string): Promise<OnlineInviteLinkView> {
  try {
    return await adminApi.revokeInviteLink(id);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 分页查看通过邀请链接注册的账号（超管；邮箱脱敏）。 */
export async function adminListInviteLinkUsers(
  id: string,
  query: OnlineAdminPageQuery = {},
): Promise<OnlinePagedResult<OnlineInviteLinkUserView>> {
  try {
    return await adminApi.listInviteLinkUsers(id, query);
  } catch (error) {
    return mapAdminError(error);
  }
}

/* ── 平台内 AI ────────────────────────────────────────────── */

/** 读取当前用户的全部个人 AI 配置。 */
export async function getMyAiConfigs(): Promise<AiConfigProfileView[]> {
  return aiApi.getMyConfigs();
}

export async function createMyAiConfig(input: AiConfigProfileInput): Promise<AiConfigProfileView> {
  return aiApi.createMyConfig(input);
}

export async function updateMyAiConfig(id: string, input: AiConfigProfileInput): Promise<AiConfigProfileView> {
  return aiApi.updateMyConfig(id, input);
}

export async function deleteMyAiConfig(id: string): Promise<void> {
  await aiApi.deleteMyConfigById(id);
}

export async function enableMyAiConfig(id: string): Promise<AiConfigProfileView> {
  return aiApi.enableMyConfig(id);
}

export async function disableMyAiConfig(id: string): Promise<AiConfigProfileView> {
  return aiApi.disableMyConfig(id);
}

/** 测试个人 AI 连通性（可测试未保存表单；带 config_id 复用该配置已保存的 Key）。 */
export async function testMyAiConfig(input: AiConfigTestInput): Promise<AiConnectionTestView> {
  return aiApi.testMyConfig(input);
}

/** 读取个人凭据下可选的模型列表（Key 留空 = 复用已保存 Key）。 */
export async function listMyAiModels(input: AiModelsInput): Promise<AiModelOption[]> {
  return (await aiApi.listMyModels(input)).models;
}

/** 读取服务端当前使用的模型目录。 */
export async function getAiCatalog(): Promise<AiCatalogView> {
  return aiApi.getCatalog();
}

/** 读取平台全部 AI 配置（超管）。 */
export async function adminGetAiConfigs(): Promise<PlatformAiConfigProfileView[]> {
  try {
    return await aiApi.adminGetConfigs();
  } catch (error) {
    return mapAdminError(error);
  }
}

export async function adminCreateAiConfig(input: PlatformAiConfigProfileInput): Promise<PlatformAiConfigProfileView> {
  try {
    return await aiApi.adminCreateConfig(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

export async function adminUpdateAiConfig(id: string, input: PlatformAiConfigProfileInput): Promise<PlatformAiConfigProfileView> {
  try {
    return await aiApi.adminUpdateConfig(id, input);
  } catch (error) {
    return mapAdminError(error);
  }
}

export async function adminDeleteAiConfig(id: string): Promise<void> {
  try {
    await aiApi.adminDeleteConfigById(id);
  } catch (error) {
    mapAdminError(error);
  }
}

export async function adminEnableAiConfig(id: string): Promise<PlatformAiConfigProfileView> {
  try {
    return await aiApi.adminEnableConfig(id);
  } catch (error) {
    return mapAdminError(error);
  }
}

export async function adminDisableAiConfig(id: string): Promise<PlatformAiConfigProfileView> {
  try {
    return await aiApi.adminDisableConfig(id);
  } catch (error) {
    return mapAdminError(error);
  }
}

export async function adminGetAiSettings(): Promise<PlatformAiSettingsView> {
  try {
    return await aiApi.adminGetSettings();
  } catch (error) {
    return mapAdminError(error);
  }
}

export async function adminSaveAiSettings(input: PlatformAiSettingsInput): Promise<PlatformAiSettingsView> {
  try {
    return await aiApi.adminSaveSettings(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 测试平台 AI 连通性（超管）。 */
export async function adminTestAiConfig(input: AiConfigTestInput): Promise<AiConnectionTestView> {
  try {
    return await aiApi.adminTestConfig(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 读取平台凭据下可选的模型列表（超管；Key 留空 = 复用已保存 Key）。 */
export async function adminListAiModels(input: AiModelsInput): Promise<AiModelOption[]> {
  try {
    return (await aiApi.adminListModels(input)).models;
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 触发模型目录在线更新（超管）。 */
export async function adminRefreshAiCatalog(): Promise<AiCatalogView> {
  try {
    return await aiApi.adminRefreshCatalog();
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 保存模型目录自动更新配置（超管）。 */
export async function adminSaveAiCatalogAutoRefresh(input: AiCatalogAutoRefreshInput): Promise<AiCatalogView> {
  try {
    return await aiApi.adminSaveCatalogAutoRefresh(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 读取任意计划的只读详情（超管；服务端会记录审计日志）。 */
export async function adminPlanDetail(planId: string): Promise<AdminPlanDetail> {
  try {
    return await adminApi.planDetail(planId);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 申请计划正文 break-glass 限时授权。 */
export async function adminGrantPlanBreakGlass(
  planId: string,
  input: { reason: string; confirm: boolean; ttl_minutes?: number },
) {
  try {
    return await adminApi.grantPlanBreakGlass(planId, input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 在有效 break-glass 授权下读取计划正文。 */
export async function adminPlanContent(planId: string, grantId: string) {
  try {
    return await adminApi.planContent(planId, grantId);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 撤销本人的 break-glass 授权。 */
export async function adminRevokePlanBreakGlass(grantId: string) {
  try {
    return await adminApi.revokePlanBreakGlass(grantId);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 读取某计划的平台内生成入口选项。 */
export async function getAiGenerationOptions(planId: string): Promise<AiGenerationOptionsView> {
  return aiApi.getGenerationOptions(planId);
}

/** 读取当前用户在某计划上进行中的生成任务。 */
export async function getAiGenerationActive(planId: string): Promise<AiGenerationJob | null> {
  return aiApi.getActiveGeneration(planId);
}

/** 提交平台内生成任务。 */
export async function startAiGeneration(
  planId: string,
  input: CreateAiGenerationInput,
): Promise<AiGenerationJob> {
  return aiApi.createGeneration(planId, input);
}

/** 轮询生成任务状态。 */
export async function getAiGeneration(jobId: string): Promise<AiGenerationJob> {
  return aiApi.getGeneration(jobId);
}

/** 取消生成任务。 */
export async function cancelAiGeneration(jobId: string): Promise<AiGenerationJob> {
  return aiApi.cancelGeneration(jobId);
}

/** 读取当前账号的自助注销状态与前置条件阻塞项。 */
export async function getAccountDeletionStatus(): Promise<OnlineAccountDeletionStatus> {
  return request<OnlineAccountDeletionStatus>('/api/account/deletion');
}

/** 申请账号自助注销（7 天冷静期；存在阻塞项时服务端返回 409）。 */
export async function requestAccountDeletion(): Promise<OnlineAccountDeletionStatus> {
  return request<OnlineAccountDeletionStatus>('/api/account/deletion/request', { method: 'POST' });
}

/** 撤销账号注销申请。 */
export async function cancelAccountDeletion(): Promise<OnlineAccountDeletionStatus> {
  return request<OnlineAccountDeletionStatus>('/api/account/deletion/cancel', { method: 'POST' });
}

/** 读取当前用户的 MCP 访问状态（含可复制的个人令牌）。 */
export async function getMcpAccess(): Promise<McpAccessView> {
  return aiApi.getMcpAccess();
}

/** 生成或重置当前用户的 MCP 连接令牌。 */
export async function rotateMcpToken(): Promise<McpAccessView> {
  return aiApi.rotateMcpToken();
}

/** 吊销当前用户的 MCP 连接令牌。 */
export async function revokeMcpToken(): Promise<McpAccessView> {
  return aiApi.revokeMcpToken();
}

/** 读取平台 MCP 配置（超管）。 */
export async function adminGetMcpConfig(): Promise<McpConfigView> {
  try {
    return await aiApi.adminGetMcpConfig();
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 保存平台 MCP 配置（超管）。 */
export async function adminSaveMcpConfig(input: McpConfigInput): Promise<McpConfigView> {
  try {
    return await aiApi.adminSaveMcpConfig(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 列出计划的草稿（默认待处理）。 */
export async function listDrafts(
  planId: string,
  status?: 'pending' | 'adopted' | 'rejected' | 'discarded' | 'expired' | 'all',
): Promise<DraftSummary[]> {
  return draftsApi.list(planId, status);
}

async function adoptBoundDraft(
  draftId: string,
  planId: string,
  baseline: SyncBaseline,
): Promise<{ draft: Awaited<ReturnType<typeof draftsApi.get>>; version: ItineraryVersionDetail }> {
  const expectedActive = await activeVersionId(planId);
  const result = await executeSyncCommand(
    planId,
    'draft.adopt',
    { draft_id: draftId, expected_active_version_id: expectedActive },
    String(baseline.revision),
    newId('mut'),
    fieldBaseTokens(baseline, ['plan/activeVersionId', 'plan/dates']),
  );
  const version = await getVersionDetail(planId, versionIdFromResult(result));
  return { draft: await draftsApi.get(draftId), version };
}

/**
 * 采纳草稿：已绑定计划带基线与 `expected_active_version_id` 走 `draft.adopt` 命令；
 * 未绑定计划走旧采纳路由，并发进入绑定时重新读取基线后改走命令。
 */
export async function adoptDraft(
  draftId: string,
): Promise<{ draft: Awaited<ReturnType<typeof draftsApi.get>>; version: ItineraryVersionDetail }> {
  const draft = await draftsApi.get(draftId);
  const planId = draft.plan_id;
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) return adoptBoundDraft(draftId, planId, baseline);
  try {
    return await draftsApi.adopt(draftId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return adoptBoundDraft(draftId, planId, await getSyncBaseline(planId));
  }
}

async function applyBoundDraft(
  draftId: string,
  planId: string,
  baseline: SyncBaseline,
  input?: DraftApplyInput,
): Promise<DraftApplyResult> {
  const expectedActive = await activeVersionId(planId);
  const result = await executeSyncCommand(
    planId,
    'draft.adopt',
    {
      draft_id: draftId,
      mode: 'apply',
      expected_active_version_id: expectedActive,
      ...(input?.overwrite !== undefined ? { overwrite: input.overwrite } : {}),
      ...(input?.resolutions ? { resolutions: input.resolutions } : {}),
    },
    String(baseline.revision),
    newId('mut'),
    fieldBaseTokens(baseline, ['plan/activeVersionId', 'plan/dates']),
  );
  const [version, draft] = await Promise.all([
    getVersionDetail(planId, versionIdFromResult(result)),
    draftsApi.get(draftId),
  ]);
  return {
    draft,
    version,
    auto_archive_id: typeof result['auto_archive_id'] === 'string' ? result['auto_archive_id'] : null,
    conflicts: [],
    identical_to_current: false,
  };
}

/** 应用草稿：已绑定计划走 `draft.adopt`（mode=apply）命令层，避免绕过寄存器直接改 SQL 生效指针。 */
export async function applyDraft(draftId: string, input?: DraftApplyInput): Promise<DraftApplyResult> {
  const draft = await draftsApi.get(draftId);
  const planId = draft.plan_id;
  const baseline = await readOptionalSyncBaseline(planId);
  if (baseline) return applyBoundDraft(draftId, planId, baseline, input);
  try {
    return await draftsApi.apply(draftId, input);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return applyBoundDraft(draftId, planId, await getSyncBaseline(planId), input);
  }
}

async function runBoundArchiveCommand(
  planId: string,
  command: string,
  payload: Record<string, unknown>,
  withActiveToken: boolean,
): Promise<{ result: Record<string, unknown>; baseline: SyncBaseline }> {
  const baseline = await getSyncBaseline(planId);
  const result = await executeSyncCommand(
    planId,
    command,
    payload,
    String(baseline.revision),
    newId('mut'),
    withActiveToken ? fieldBaseTokens(baseline, ['plan/activeVersionId']) : undefined,
  );
  return { result, baseline };
}

export async function createArchive(
  planId: string,
  input: { name: string; note?: string },
): Promise<ItineraryVersionDetail> {
  const run = async () => {
    const baseline = await readOptionalSyncBaseline(planId);
    if (!baseline) return null;
    const { result } = await runBoundArchiveCommand(
      planId,
      'archive.create',
      { name: input.name, ...(input.note ? { note: input.note } : {}) },
      false,
    );
    return getVersionDetail(planId, versionIdFromResult(result));
  };
  const boundResult = await run();
  if (boundResult) return boundResult;
  try {
    return await archivesApi.create(planId, input);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    const { result } = await runBoundArchiveCommand(
      planId,
      'archive.create',
      { name: input.name, ...(input.note ? { note: input.note } : {}) },
      false,
    );
    return getVersionDetail(planId, versionIdFromResult(result));
  }
}

export async function restoreArchive(
  planId: string,
  archiveId: string,
): Promise<ArchiveRestoreResult> {
  const runCommand = async () => {
    const expectedActive = await activeVersionId(planId);
    const { result } = await runBoundArchiveCommand(
      planId,
      'archive.restore',
      { archive_id: archiveId, expected_active_version_id: expectedActive },
      true,
    );
    return {
      version: await getVersionDetail(planId, versionIdFromResult(result)),
      auto_archive_id:
        typeof result['auto_archive_id'] === 'string' ? result['auto_archive_id'] : null,
    } satisfies ArchiveRestoreResult;
  };
  if (await readOptionalSyncBaseline(planId)) return runCommand();
  try {
    return await archivesApi.restore(planId, archiveId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return runCommand();
  }
}

export async function promoteArchive(
  planId: string,
  archiveId: string,
  name: string,
): Promise<ItineraryVersionDetail> {
  const runCommand = async () => {
    const { result } = await runBoundArchiveCommand(
      planId,
      'archive.promote',
      { archive_id: archiveId, name },
      false,
    );
    return getVersionDetail(planId, versionIdFromResult(result));
  };
  if (await readOptionalSyncBaseline(planId)) return runCommand();
  try {
    return await archivesApi.promote(planId, archiveId, name);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return runCommand();
  }
}

export async function deleteArchive(planId: string, archiveId: string): Promise<void> {
  const runCommand = async () => {
    await runBoundArchiveCommand(planId, 'archive.delete', { archive_id: archiveId }, false);
  };
  if (await readOptionalSyncBaseline(planId)) return runCommand();
  try {
    return await archivesApi.delete(planId, archiveId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'PLAN_BOUND_COMMAND_ONLY') throw error;
    return runCommand();
  }
}
