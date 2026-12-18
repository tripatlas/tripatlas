/**
 * 在线模式应用服务上下文（由宿主注入实现）。
 * ---------------------------------------------------------------
 * 页面/组件只通过 `useOnlineServices()` 调用用例，不直接 import HTTP 客户端、
 * 不拼接 URL、不读取鉴权令牌；Web 宿主把端口接到 HTTP 适配器，页面不感知实现。
 */

import { createContext, useContext, type ReactNode } from 'react';
import type { MemberRole, Phase } from '@tripatlas/core/types';
import type {
  AiChannels,
  AiConfigInput,
  AiConnectionTestView,
  AiGenerationJob,
  AiGenerationOptionsView,
  AiModelOption,
  AiModelsInput,
  CreateAiGenerationInput,
  McpAccessView,
  McpConfigInput,
  McpConfigView,
  PlatformAiConfigInput,
  PlatformAiConfigView,
  UserAiConfigView,
} from './types/ai.js';
import type {
  AuditLog,
  AdminPlanListItem,
  AdminUserListItem,
  Expense,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  Member,
  PagedResponse,
  Plan,
  ShareLinkCreated,
  ShareLinkMeta,
  ShareMode,
} from './types/domain.js';
import type {
  CreatedDraft,
  CreateDraftInput,
  DraftStatus,
  DraftSummary,
  DraftView,
  InvitationResult,
} from './types/drafts.js';
import type { ExpenseQuery, Receipt } from './types/expenses.js';
import type { OnlinePublicPlanDTO } from './types/share.js';

/** 在线创建计划所需的最小表单（与 Web PlanForm 结构兼容）。 */
export interface OnlinePlanForm {
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  preferences: unknown;
  accommodation_standard?: string;
  member_roles?: string[];
  notes?: string;
}

/** 计划摘要（创建后仅需 id 用于跳转）。 */
export interface OnlineCreatedPlan {
  id: string;
}

/** 计划摘要（列表卡片所需字段）。 */
export interface OnlinePlanSummary {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  my_role: 'owner' | 'admin' | 'participant';
  latest_version_no: number;
  expense_total_cents: number;
  budget_estimate_yuan: number;
}

/** 计划详情/资料（资料页编辑所需字段）。 */
export interface OnlinePlanDetail {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  preferences: string[];
  accommodation_standard: string;
  member_roles: string[];
  notes: string;
  sync_bound?: boolean;
  revision?: number;
}

/** 已同步计划的并发冲突候选（来自命令层冲突接口，完整保留原值）。 */
export interface OnlineSyncConflictCandidate {
  opId: string;
  origin: { replicaId: string; replicaSeq: number };
  value: unknown;
  valueHash?: string;
}

/** 已同步计划的并发冲突（冲突 ID + 寄存器 + 全部候选）。 */
export interface OnlineSyncConflict {
  conflictId: string;
  planId: string;
  register: string;
  candidates: OnlineSyncConflictCandidate[];
  resolutionEndpoint?: string;
}

/** 冲突解决选择：保留某个候选，或显式提交一份新值。 */
export interface OnlineSyncConflictResolution {
  candidateId?: string;
  value?: unknown;
}

/** 计划内成员（邀请接受后返回）。 */
export interface OnlineMember {
  id: string;
  plan_id: string;
  display_name: string;
  role: string;
}

/** 平台治理标记（只读）。 */
export interface OnlineAdminPlanFlag {
  flag: string;
  reason: string;
  created_by: string;
  created_at: string;
}

/** 平台计划只读详情（不含账单明细与成员联系方式）。 */
export interface OnlineAdminPlanDetail {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  start_date: string;
  end_date: string;
  owner_user_id: string;
  owner_display_name: string;
  owner_email_masked: string;
  created_at: string;
  updated_at: string;
  member_count: number;
  itinerary_version_count: number;
  has_expenses: boolean;
  status: 'active' | 'archived' | 'banned_owner';
  notes: string | null;
  flags: OnlineAdminPlanFlag[];
}

/** 平台分页查询参数。 */
export interface OnlineAdminQuery {
  page?: number;
  pageSize?: number;
  q?: string;
  sort?: string;
  order?: 'asc' | 'desc';
  [key: string]: string | number | undefined;
}

/** 创建分享链接选项。 */
export interface OnlineCreateShareLinkOptions {
  include_budget: boolean;
  show_members: boolean;
  include_notes: boolean;
  expires_at?: string;
  password?: string;
  max_views?: number;
  mode?: ShareMode;
  show_map?: boolean;
}

/** 行程打包读取结果。 */
export interface OnlineItineraryBundle {
  versions: ItineraryVersionSummary[];
  active: ItineraryVersionSummary | null;
  activeDetail: ItineraryVersionDetail | null;
}

/** 保存行程版本入参。 */
export interface OnlineSaveItineraryVersionInput {
  planId: string;
  trip: ItineraryVersionDetail['data'];
  source: ItineraryVersionDetail['source'];
  importLevel?: 'L0' | 'L1' | 'L2';
  note?: string;
  baseVersionId?: string;
}

/** 行程版本写命令结果。 */
export interface OnlineItineraryVersionMutationResult {
  versionId: string;
  activeVersionId: string | null;
}

/** 宿主键值存储端口（页面不直接访问浏览器存储）。 */
export interface OnlineKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 跨边界错误：宿主把 HTTP 客户端错误规整成状态码 + 业务码 + 消息。 */
export class OnlineApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'OnlineApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 在线应用服务端口（按域分组）。 */
export interface OnlineServices {
  plans: {
    createPlan(form: OnlinePlanForm): Promise<OnlineCreatedPlan>;
    listPlans(sort?: 'created_at' | 'start_date'): Promise<OnlinePlanSummary[]>;
    getPlan(planId: string): Promise<OnlinePlanDetail | undefined>;
    getPlanRecord(planId: string): Promise<Plan | undefined>;
    updatePlan(planId: string, patch: Partial<OnlinePlanForm>): Promise<void>;
    deletePlan(planId: string): Promise<void>;
    restorePlan(planId: string): Promise<void>;
    transferOwnership(planId: string, toMemberId: string): Promise<void>;
    listSyncConflicts(planId: string): Promise<OnlineSyncConflict[]>;
    resolveSyncConflict(
      planId: string,
      conflictId: string,
      resolution: OnlineSyncConflictResolution,
      idempotencyKey?: string,
    ): Promise<void>;
  };
  members: {
    listMembers(planId: string): Promise<Member[]>;
    inviteMember(planId: string, role: MemberRole): Promise<InvitationResult>;
    acceptInvitation(token: string): Promise<OnlineMember>;
    updateMemberRole(planId: string, memberId: string, role: MemberRole): Promise<void>;
    removeMember(planId: string, memberId: string, confirm?: boolean): Promise<void>;
    addAnonymousMember(
      planId: string,
      input: { displayName: string; role?: 'admin' | 'participant'; seq?: number },
    ): Promise<void>;
    updateAnonymousMember(
      planId: string,
      memberId: string,
      patch: { displayName?: string; role?: 'admin' | 'participant'; seq?: number },
    ): Promise<void>;
    removeAnonymousMember(planId: string, memberId: string): Promise<void>;
  };
  itinerary: {
    listVersions(planId: string): Promise<ItineraryVersionSummary[]>;
    getItineraryBundle(planId: string): Promise<OnlineItineraryBundle>;
    getVersionDetail(planId: string, versionId: string): Promise<ItineraryVersionDetail>;
    getActiveItinerary(planId: string): Promise<ItineraryVersionDetail | null>;
    saveItineraryVersion(input: OnlineSaveItineraryVersionInput): Promise<ItineraryVersionDetail>;
    restoreItineraryVersion(
      planId: string,
      from: ItineraryVersionDetail,
    ): Promise<ItineraryVersionDetail>;
    saveItineraryPhases(
      planId: string,
      input: { phases: Phase[]; baseVersionId?: string; expectedActiveVersionId?: string | null },
    ): Promise<OnlineItineraryVersionMutationResult>;
    activateItineraryVersion(
      planId: string,
      versionId: string,
    ): Promise<OnlineItineraryVersionMutationResult>;
    deleteItineraryVersion(
      planId: string,
      versionId: string,
    ): Promise<OnlineItineraryVersionMutationResult>;
  };
  expenses: {
    listExpenses(planId: string, query?: ExpenseQuery): Promise<Expense[]>;
    listExpensesAll(
      planId: string,
      query?: Omit<ExpenseQuery, 'page' | 'pageSize'>,
    ): Promise<Expense[]>;
    getSettlementBalances(planId: string): Promise<Array<{ member_id: string; due: number; paid: number; net: number }>>;
    createExpense(planId: string, expense: Expense): Promise<Expense>;
    updateExpense(planId: string, expenseId: string, patch: Partial<Expense>): Promise<Expense>;
    deleteExpense(planId: string, expenseId: string): Promise<void>;
    restoreExpense(planId: string, expenseId: string): Promise<Expense>;
    uploadReceipt(planId: string, expenseId: string, files: File[]): Promise<Receipt[]>;
    downloadReceipt(receiptId: string, planId?: string): Promise<Blob>;
    deleteReceipt(planId: string, expenseId: string, attachmentId: string): Promise<void>;
  };
  drafts: {
    listDrafts(
      planId: string,
      status?: DraftStatus | 'all',
    ): Promise<DraftSummary[]>;
    getDraft(draftId: string): Promise<DraftView>;
    createDraft(planId: string, body: CreateDraftInput): Promise<CreatedDraft>;
    adoptDraft(draftId: string): Promise<{ draft: DraftView; version: ItineraryVersionDetail }>;
    rejectDraft(draftId: string, reply?: string): Promise<DraftView>;
    /** 放弃待确认草稿（不落版本，不再出现在待确认列表）。 */
    discardDraft(draftId: string): Promise<DraftView>;
  };
  admin: {
    planDetail(planId: string): Promise<OnlineAdminPlanDetail>;
    listPlans(query?: OnlineAdminQuery): Promise<PagedResponse<AdminPlanListItem>>;
    listUsers(query?: OnlineAdminQuery): Promise<PagedResponse<AdminUserListItem>>;
    listAuditLogs(query?: OnlineAdminQuery): Promise<PagedResponse<AuditLog>>;
    banUser(userId: string, reason: string, bannedUntil?: string): Promise<void>;
    unbanUser(userId: string): Promise<void>;
    resetPassword(userId: string): Promise<void>;
    grantSuperadmin(userId: string, reason: string): Promise<void>;
    revokeSuperadmin(userId: string, reason: string): Promise<void>;
    getAiConfig(): Promise<PlatformAiConfigView>;
    saveAiConfig(input: PlatformAiConfigInput): Promise<PlatformAiConfigView>;
    removeAiConfig(): Promise<void>;
    testAiConfig(input: AiConfigInput): Promise<AiConnectionTestView>;
    listAiModels(input: AiModelsInput): Promise<AiModelOption[]>;
  };
  share: {
    /** 拉取公开分享（404/撤销/过期由宿主返回 null，需要密码抛 401/423）。 */
    getPublicPlan(token: string): Promise<OnlinePublicPlanDTO | null>;
    /** 设置或清除公开分享访问密码（宿主保管请求状态）。 */
    setSharePassword(password: string | undefined): void;
    listShareLinks(planId: string): Promise<ShareLinkMeta[]>;
    createShareLink(planId: string, options: OnlineCreateShareLinkOptions): Promise<ShareLinkCreated>;
    revokeShareLink(planId: string, linkId: string): Promise<void>;
  };
  ai: {
    getMyAiConfig(): Promise<UserAiConfigView>;
    saveMyAiConfig(input: AiConfigInput): Promise<UserAiConfigView>;
    removeMyAiConfig(): Promise<void>;
    testMyAiConfig(input: AiConfigInput): Promise<AiConnectionTestView>;
    listMyAiModels(input: AiModelsInput): Promise<AiModelOption[]>;
    getChannels(planId: string): Promise<AiChannels>;
    getTxt(planId: string): Promise<string>;
    getGenerationOptions(planId: string): Promise<AiGenerationOptionsView>;
    startGeneration(planId: string, input: CreateAiGenerationInput): Promise<AiGenerationJob>;
    getGeneration(jobId: string): Promise<AiGenerationJob>;
    cancelGeneration(jobId: string): Promise<AiGenerationJob>;
  };
  mcp: {
    getMcpAccess(): Promise<McpAccessView>;
    rotateMcpToken(): Promise<McpAccessView>;
    revokeMcpToken(): Promise<McpAccessView>;
    adminGetConfig(): Promise<McpConfigView>;
    adminSaveConfig(input: McpConfigInput): Promise<McpConfigView>;
  };
  storage: {
    local: OnlineKeyValueStorage;
    session: OnlineKeyValueStorage;
  };
}

const OnlineServicesContext = createContext<OnlineServices | null>(null);

/** 注入在线应用服务。 */
export function OnlineServicesProvider({
  services,
  children,
}: {
  services: OnlineServices;
  children: ReactNode;
}): JSX.Element {
  return (
    <OnlineServicesContext.Provider value={services}>{children}</OnlineServicesContext.Provider>
  );
}

/** 获取在线应用服务；未注入时抛出明确错误。 */
export function useOnlineServices(): OnlineServices {
  const services = useContext(OnlineServicesContext);
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  return services;
}

/** 获取在线应用服务；未注入时返回 null（供 Web 兼容包装回落）。 */
export function useOptionalOnlineServices(): OnlineServices | null {
  return useContext(OnlineServicesContext);
}
