/**
 * 服务端数据访问层（门面）。
 * ---------------------------------------------------------------
 * Web 端唯一数据源 = 服务端数据库（经 REST）。本文件是页面读取 / 写入服务端的
 * **唯一门面**：
 * - 只做 wire ↔ DTO 映射、口径薄透传（`computeShares` / `settle` / ... 来自
 * `@tripatlas/shared`）、把错误原样抛出；
 * - **不吞错**：写操作 `await` 服务端结果，失败 `throw`，由页面提示；
 * - **无本地降级**：没有本地库、没有离线队列、没有「本地模式」。
 *
 * 数据流：Page → repository.ts → api/* → server → 数据库。
 */

import {
  personalStats,
  settle,
  splitEqual,
  splitByAmount,
  splitByRatio,
  splitExcludeAll,
  type Share,
} from '@tripatlas/shared/split';
import { attributeExpensePhase, type PhaseAttribution } from '@tripatlas/shared/phase';
import type {
  Expense,
  Member,
  Phase,
  SplitMode,
  TripData,
} from '@tripatlas/shared/types';

import { ApiError } from '../api/client';
import { adminApi, type AdminPlanDetail, type AdminQuery } from '../api/admin';
import {
  aiApi,
  type AiConfigInput,
  type AiConnectionTestView,
  type AiModelOption,
  type AiModelsInput,
  type AiGenerationJob,
  type AiGenerationOptionsView,
  type CreateAiGenerationInput,
  type McpAccessView,
  type McpConfigInput,
  type McpConfigView,
  type PlatformAiConfigInput,
  type PlatformAiConfigView,
  type UserAiConfigView,
} from '../api/ai';
import { draftsApi, type DraftSummary } from '../api/drafts';
import { expenseApi, type Receipt } from '../api/expenses';
import { itineraryApi } from '../api/itinerary';
import { memberApi, type InvitationResult } from '../api/members';
import { planApi } from '../api/plans';
import { shareApi, toCreateShareLinkBody, type CreateShareLinkOptions } from '../api/share';
import type {
  AdminPlanListItem,
  AdminUserListItem,
  AuditLog,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  PagedResponse,
  Plan,
  PlanForm,
  PlanSummary,
  PublicPlanDTO,
  ShareLinkCreated,
  ShareLinkMeta,
} from './types';
import { newId } from '../lib/format';

/* ── 计划 ─────────────────────────────────────────────────── */

/** 列出「我参与的」计划（服务端已按参与者裁剪）。 */
export async function listPlans(
  sort: 'created_at' | 'start_date' = 'created_at',
): Promise<PlanSummary[]> {
  return planApi.list(sort);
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

/**
 * 更新计划。
 *
 * 【preferences 整对象替换】服务端 `preferences` 是整对象替换：只补其中一项时，
 * 另外几项要带上原值，否则「改住宿标准」会把偏好标签 / 成员角色清空。
 *
 * @param planId 计划 id。
 * @param patch 变更。
 */
export async function updatePlan(planId: string, patch: Partial<PlanForm>): Promise<void> {
  const plan = await getPlan(planId);
  if (!plan) throw new Error('计划不存在');
  const wirePatch: Partial<PlanForm> =
    patch.preferences !== undefined ||
    patch.accommodation_standard !== undefined ||
    patch.member_roles !== undefined
      ? {
          ...patch,
          preferences: patch.preferences ?? plan.preferences,
          member_roles: patch.member_roles ?? plan.member_roles,
        }
      : patch;
  await planApi.update(planId, wirePatch);
}

/** 软删除计划。 */
export async function deletePlan(planId: string): Promise<void> {
  await planApi.remove(planId);
}

/** 恢复（撤销软删除）计划。 */
export async function restorePlan(planId: string): Promise<void> {
  await planApi.restore(planId);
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
export interface ItineraryBundleResult {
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

/**
 * 保存一个新的行程版本（导入 / 手改 / 回退 / 采纳 AI 草稿都走这里）。
 *
 * 【口径】正文直接作为服务端扁平 `payload` 发送；阶段由服务端从正文自动派生
 * （`safeDerivePhases`），前端不上传 `phases`。返回**详情**（已生效）。
 *
 * @param input 保存入参。
 */
export async function saveItineraryVersion(input: {
  planId: string;
  trip: TripData;
  source: ItineraryVersionDetail['source'];
  importLevel?: 'L0' | 'L1' | 'L2';
  note?: string;
}): Promise<ItineraryVersionDetail> {
  return itineraryApi.createVersion(input.planId, {
    trip: input.trip,
    source: input.source,
    ...(input.importLevel ? { importLevel: input.importLevel } : {}),
    ...(input.note ? { note: input.note } : {}),
    clientMutationId: newId('mut'),
  });
}

/**
 * 「设为当前」= 以某个历史版本为内容**落一个新版本**（不做原地回退）。
 *
 * @param planId 计划 id。
 * @param from 作为内容来源的历史版本详情。
 * @returns 新落下的版本详情（`source = 'restore'`）。
 */
export async function restoreItineraryVersion(
  planId: string,
  from: ItineraryVersionDetail,
): Promise<ItineraryVersionDetail> {
  return saveItineraryVersion({
    planId,
    trip: from.data,
    source: 'restore',
    note: `回退自 v${from.version_no}`,
  });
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

/** 移除成员（服务端软删除：成员状态置为 exited；未结清余额需 confirm 二次确认）。 */
export async function removeMember(planId: string, memberId: string, confirm = false): Promise<void> {
  await memberApi.remove(planId, memberId, confirm);
}

/* ── 账单 ─────────────────────────────────────────────────── */

/** 账单查询参数（透传 `expenseApi`）。 */
export interface ListExpensesQuery {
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

/** 读取结算余额（服务端按角色裁剪；participant 只拿到自己的那条）。 */
export async function getSettlementBalances(
  planId: string,
): Promise<Array<{ member_id: string; due: number; paid: number; net: number }>> {
  const settlement = await expenseApi.settlement(planId);
  return Array.isArray(settlement.balances) ? settlement.balances : [];
}

/** 新增账单（走服务端分摊引擎，幂等键 `client_mutation_id`）。 */
export async function createExpense(planId: string, expense: Expense): Promise<Expense> {
  return expenseApi.create(planId, expense, newId('mut'));
}

/** 更新账单。 */
export async function updateExpense(
  planId: string,
  expenseId: string,
  patch: Partial<Expense>,
): Promise<Expense> {
  return expenseApi.update(planId, expenseId, patch);
}

/** 软删除账单。 */
export async function deleteExpense(planId: string, expenseId: string): Promise<void> {
  await expenseApi.remove(planId, expenseId);
}

/** 恢复账单。 */
export async function restoreExpense(planId: string, expenseId: string): Promise<Expense> {
  return expenseApi.restore(planId, expenseId);
}

/** 为账单上传票据（最多 3 张，单张不超过 5MB）。 */
export async function uploadReceipt(
  planId: string,
  expenseId: string,
  files: File[],
): Promise<Receipt[]> {
  return expenseApi.uploadReceipt(planId, expenseId, files);
}

/* ── 分摊 / 结算（口径全部来自 @tripatlas/shared/split） ────── */

/**
 * 按分摊方式计算份额。
 *
 * @param total 总额（分）
 * @param mode 分摊方式
 * @param memberIds 参与分摊的成员 id（顺序即余数分配顺序）
 * @param extra 按金额 / 按比例时的输入
 */
export function computeShares(
  total: number,
  mode: SplitMode,
  memberIds: readonly string[],
  extra?: { amounts?: Record<string, number>; ratios?: Record<string, number>; excluded?: string[] },
): Share[] {
  switch (mode) {
    case 'by_amount':
      return splitByAmount(total, extra?.amounts ?? {}, memberIds);
    case 'by_ratio':
      return splitByRatio(total, extra?.ratios ?? {}, memberIds);
    case 'exclude_all':
      return splitExcludeAll(total, memberIds, extra?.excluded ?? [], memberIds);
    case 'equal':
    default:
      return splitEqual(total, memberIds, memberIds);
  }
}

/**
 * 把份额列表投影成账单的 `shares` 字段（`Record<成员 id, 金额>`）。
 *
 * @param shares 份额列表
 * @returns 成员 id → 份额
 */
export function sharesToRecord(shares: readonly Share[]): Record<string, number> {
  const record: Record<string, number> = {};
  for (const share of shares) record[share.member_id] = share.amount;
  return record;
}

/**
 * 结算（最少转账笔数）—— 薄透传共享包 `settle` 的产物。
 */
export function computeSettlement(expenses: readonly Expense[]): ReturnType<typeof settle> {
  const shareList = expenses.flatMap((expense) =>
    Object.entries(expense.shares).map(([member_id, amount]) => ({ member_id, amount })),
  );
  const payers: Record<string, number> = {};
  for (const expense of expenses) {
    payers[expense.payer_id] = (payers[expense.payer_id] ?? 0) + (expense.amount_cny ?? expense.amount);
  }
  return settle(shareList, payers);
}

/** 双人均口径统计（薄透传共享包 `personalStats` 的产物）。 */
export function computePersonalStats(
  expenses: readonly Expense[],
  members: readonly Member[],
): ReturnType<typeof personalStats> {
  return personalStats(expenses, members);
}

/** 账单的阶段归属（自动推导 / 手动覆盖）。 */
export function computeExpensePhase(
  expense: Expense,
  phases: readonly Phase[],
  days: readonly { day_no: number; date?: string }[],
): PhaseAttribution {
  const dateToDay = new Map<string, number>();
  for (const day of days) {
    if (day.date) dateToDay.set(day.date, day.day_no);
  }
  return attributeExpensePhase(expense, phases, {
    dateToDayNo: (date: string) => dateToDay.get(date),
  });
}

/**
 * 把出行人数规整为「可用于人均计算」的值（≥ 1 的整数）。
 *
 * 【为什么需要】人均计算要求人数 ≥ 1，而导入校验对人数为 0 只给 warn。
 * 这里把非法人数规整为 1，保证「坏数据只影响这一条记录，不会拖垮整个页面」。
 *
 * @param travelers 原始出行人数
 * @returns ≥ 1 的整数
 */
export function safeTravelers(travelers: number | undefined): number {
  if (typeof travelers !== 'number' || !Number.isFinite(travelers)) return 1;
  if (!Number.isInteger(travelers) || travelers < 1) return 1;
  return travelers;
}

/* ── 分享 ─────────────────────────────────────────────────── */

/** 列出分享链接（服务端已显式映射，`created_by` 缺失为 ''）。 */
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

/* ── 平台内 AI ────────────────────────────────────────────── */

/** 读取当前用户的个人 AI 配置。 */
export async function getMyAiConfig(): Promise<UserAiConfigView> {
  return aiApi.getMyConfig();
}

/** 保存个人 AI 配置（Key 留空 = 保留已保存的 Key）。 */
export async function saveMyAiConfig(input: AiConfigInput): Promise<UserAiConfigView> {
  return aiApi.saveMyConfig(input);
}

/** 删除个人 AI 配置。 */
export async function removeMyAiConfig(): Promise<void> {
  await aiApi.deleteMyConfig();
}

/** 测试个人 AI 连通性（可测试未保存表单）。 */
export async function testMyAiConfig(input: AiConfigInput): Promise<AiConnectionTestView> {
  return aiApi.testMyConfig(input);
}

/** 读取个人凭据下可选的模型列表（Key 留空 = 复用已保存 Key）。 */
export async function listMyAiModels(input: AiModelsInput): Promise<AiModelOption[]> {
  return (await aiApi.listMyModels(input)).models;
}

/** 读取平台全局 AI 配置（超管）。 */
export async function adminGetAiConfig(): Promise<PlatformAiConfigView> {
  try {
    return await aiApi.adminGetConfig();
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 保存平台全局 AI 配置（超管）。 */
export async function adminSaveAiConfig(input: PlatformAiConfigInput): Promise<PlatformAiConfigView> {
  try {
    return await aiApi.adminSaveConfig(input);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 清除平台全局 AI 配置（超管）。 */
export async function adminRemoveAiConfig(): Promise<void> {
  try {
    await aiApi.adminDeleteConfig();
  } catch (error) {
    mapAdminError(error);
  }
}

/** 测试平台 AI 连通性（超管）。 */
export async function adminTestAiConfig(input: AiConfigInput): Promise<AiConnectionTestView> {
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

/** 读取任意计划的只读详情（超管；服务端会记录审计日志）。 */
export async function adminPlanDetail(planId: string): Promise<AdminPlanDetail> {
  try {
    return await adminApi.planDetail(planId);
  } catch (error) {
    return mapAdminError(error);
  }
}

/** 读取某计划的平台内生成入口选项。 */
export async function getAiGenerationOptions(planId: string): Promise<AiGenerationOptionsView> {
  return aiApi.getGenerationOptions(planId);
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
  status?: 'pending' | 'adopted' | 'rejected' | 'expired' | 'all',
): Promise<DraftSummary[]> {
  return draftsApi.list(planId, status);
}
