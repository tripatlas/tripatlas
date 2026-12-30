/**
 * 共享 UI 应用服务契约。
 *
 * 两端共享的领域端口（计划、成员、行程、账单、草稿、AI、模板、附件）以本文件为唯一真源，
 * Web/桌面端通过 HTTP 适配器实现，移动端本地模式通过核心 WorkspaceApp 适配器实现；
 * 账号认证、邀请协作、公开分享、平台 AI 配额、MCP 与平台管理属于在线扩展端口，
 * 仅在能力存在且宿主注入时可用。
 */

import type { Member, MemberRole, Phase } from '../types/index.js';
import type { Trip, TripOp } from '../trip/index.js';
import type {
  AttachmentInput,
  AttachmentMeta,
  RestoreResult,
  TemplateRecord,
  WorkspaceInfo,
} from '../domain/types.js';
import type { SyncPort } from '../ports/syncPort.js';
import type {
  AdminPlanListItem,
  AdminUserListItem,
  AuditLog,
  Expense,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  Member as PlanMember,
  PagedResponse,
  Plan,
  PlanForm as PlanFormDTO,
  ShareLinkCreated,
  ShareLinkMeta,
  ShareMode,
} from './domain.js';
import type {
  ArchiveRestoreResult,
  CreatedDraft,
  CreateDraftInput,
  DraftApplyInput,
  DraftApplyPreview,
  DraftApplyResult,
  DraftGeometryInput,
  DraftGeometryResult,
  DraftStatus,
  DraftSummary,
  DraftView,
  InvitationPreview,
  InvitationResult,
} from './drafts.js';
import type { ExpenseQuery, Receipt, SettlementResponse } from './expenses.js';
import type {
  AiCatalogAutoRefreshInput,
  AiCatalogView,
  AiChannels,
  AiConfigProfileInput,
  AiConfigProfileView,
  AiConfigTestInput,
  AiConnectionTestView,
  AiGenerationJob,
  AiGenerationOptionsView,
  AiModelOption,
  AiModelsInput,
  CreateAiGenerationInput,
  McpAccessView,
  McpConfigInput,
  McpConfigView,
  PlatformAiConfigProfileInput,
  PlatformAiConfigProfileView,
  PlatformAiSettingsInput,
  PlatformAiSettingsView,
} from './ai.js';
import type { OnlinePublicPlanDTO } from './share.js';
import type { ClientDownloadArtifact, ClientDownloadRoute, ClientPlatformId } from '../clientDownload.js';

/** 创建 / 更新计划使用的表单（偏好标签以字符串数组表达，适配器负责与存储结构互转）。 */
export type OnlinePlanForm = PlanFormDTO;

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

/** 回收站中的计划摘要（仅可恢复计划的所属者列表）。 */
export interface OnlineDeletedPlanSummary {
  id: string;
  title: string;
  deleted_at: string;
}

/** 计划详情/资料（资料页编辑所需字段）。 */
export interface OnlinePlanDetail {
  id: string;
  owner_user_id?: string;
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

/** 计划资料编辑的字段级同步基线（绑定计划用于检测打开页面后的并发修改）。 */
export interface OnlinePlanSyncBaseline {
  revision: number;
  tokens: Record<string, string>;
}

/** 计划资料更新选项：携带打开表单时捕获的同步基线时，仅当所改字段组发生变化才报冲突。 */
export interface OnlinePlanUpdateOptions {
  baseRevision?: string;
  baseTokens?: Record<string, string>;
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
  /** 当前成员是否可解决该冲突（服务端/本地端口按寄存器权限与本人账单归属计算）。 */
  resolvable?: boolean;
  unresolvableReason?: string;
  unresolvableReasonText?: string;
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

/** 超管计划正文 break-glass 限时授权。 */
export interface OnlineAdminBreakGlassGrant {
  grant_id: string;
  plan_id: string;
  reason: string;
  granted_at: string;
  expires_at: string;
  ttl_minutes: number;
}

/** 超管在 break-glass 授权下读取的计划正文。 */
export interface OnlineAdminPlanContent {
  grant: {
    id: string;
    plan_id: string;
    reason: string;
    granted_at: string;
    expires_at: string;
  };
  plan: Record<string, unknown>;
  itinerary_versions: Record<string, unknown>[];
  expenses: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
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
  /** 过期时间（ISO 8601）；`null` 表示永久有效，缺省由服务端按默认天数处理。 */
  expires_at?: string | null;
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

/** 保存行程版本入参：提交一组行程语义操作（就地编辑），或整份行程（导入 / 回退）。 */
export interface OnlineSaveItineraryVersionInput {
  planId: string;
  source: ItineraryVersionDetail['source'];
  /** 相对于基准版本（缺省为当前生效版本）要应用的语义操作。 */
  ops?: TripOp[];
  /** 整份行程作者态（导入 / 恢复等无基准场景）。 */
  trip?: Trip;
  importLevel?: 'L0' | 'L1' | 'L2' | 'L3';
  note?: string;
  /** 基准版本 ID（ops 的基准；缺省为当前生效版本）。 */
  baseVersionId?: string | null;
  /** 乐观并发：仅当当前生效版本等于该值时才允许写入。 */
  expectedActiveVersionId?: string | null;
  /** 写入种类：缺省 version 生成编号版本；snapshot 只更新未封存的当前内容。 */
  mode?: 'version' | 'snapshot';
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

/** 跨边界错误：宿主把传输客户端错误规整成状态码 + 业务码 + 消息。 */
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

/** 共享计划域端口（本地与在线共同使用）。 */
export interface SharedPlanServices {
  /** 从已预览的独立路线原子创建计划和首版行程，不接受源计划引用。 */
  createFromRoute?(input: { title: string; dateFrom: string; trip: Trip; clientMutationId?: string }): Promise<OnlineCreatedPlan>;
  createPlan(form: OnlinePlanForm): Promise<OnlineCreatedPlan>;
  listPlans(sort?: 'created_at' | 'start_date'): Promise<OnlinePlanSummary[]>;
  listDeletedPlans(): Promise<OnlineDeletedPlanSummary[]>;
  getPlan(planId: string): Promise<OnlinePlanDetail | undefined>;
  getPlanRecord(planId: string): Promise<Plan | undefined>;
  /** 可选：读取计划资料编辑所需的字段级同步基线；未绑定或不支持时返回 null。 */
  getPlanSyncBaseline?(planId: string): Promise<OnlinePlanSyncBaseline | null>;
  updatePlan(
    planId: string,
    patch: Partial<OnlinePlanForm>,
    options?: OnlinePlanUpdateOptions,
  ): Promise<void>;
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
}

/** 共享成员域端口（不含账号邀请；本地匿名成员与在线已绑定成员共用）。 */
export interface SharedMemberServices {
  listMembers(planId: string, options?: { refreshAccountDirectory?: boolean }): Promise<PlanMember[]>;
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
}

/** 在线邀请协作端口（需要账号体系，本地模式不注入）。 */
export interface OnlineCollaborationServices {
  inviteMember(planId: string, role: MemberRole): Promise<InvitationResult>;
  /** 只读核对，不占用名额；接受时服务端仍需重新校验。 */
  previewInvitation(token: string): Promise<InvitationPreview>;
  acceptInvitation(token: string): Promise<OnlineMember>;
  /** 本地优先宿主在接受之后准备可读取的计划副本；重试不再次提交接受。 */
  prepareInvitedPlan?(planId: string): Promise<boolean>;
  /** 账号成员角色变更（已绑定/共享计划由服务端命令层处理）。 */
  updateMemberRole?(planId: string, memberId: string, role: MemberRole): Promise<void>;
  /** 移除账号成员（有未结清余额或账目无法确认时需二次确认）。 */
  removeMember?(planId: string, memberId: string, confirm?: boolean): Promise<void>;
  /** 转移计划所有权（已绑定/共享计划由在线服务端执行计划库迁移）。 */
  transferOwnership?(planId: string, toMemberId: string): Promise<void>;
  /** 当前账号成员主动退出计划（有未结清余额或账目无法确认时需二次确认）。 */
  leavePlan?(planId: string, confirm?: boolean): Promise<void>;
  /** 解除成员的账号链接（保留成员档案转为匿名成员）。 */
  unlinkMember?(planId: string, memberId: string): Promise<void>;
}

/** 共享行程域端口。 */
export interface SharedItineraryServices {
  listVersions(planId: string): Promise<ItineraryVersionSummary[]>;
  getItineraryBundle(planId: string): Promise<OnlineItineraryBundle>;
  getVersionDetail(planId: string, versionId: string): Promise<ItineraryVersionDetail>;
  getActiveItinerary(planId: string): Promise<ItineraryVersionDetail | null>;
  saveItineraryVersion(input: OnlineSaveItineraryVersionInput): Promise<ItineraryVersionDetail>;
  /** 列出命名存档与自动存档摘要（最新在前）。 */
  listArchives(planId: string): Promise<ItineraryVersionSummary[]>;
  /** 将当前行程显式保存为命名存档，不改变当前行程。 */
  createArchive(
    planId: string,
    input: { name: string; note?: string },
  ): Promise<ItineraryVersionDetail>;
  /** 将自动存档保留为命名存档。 */
  promoteArchive(planId: string, archiveId: string, name: string): Promise<ItineraryVersionDetail>;
  /** 恢复存档为当前行程（先自动存档当前内容）。 */
  restoreArchive(planId: string, archiveId: string): Promise<ArchiveRestoreResult>;
  deleteArchive(planId: string, archiveId: string): Promise<void>;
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
}

/** 全局校验状态和授权可见的结算数据；participant 仅含本人余额，不含转账。 */
export type ExpenseSettlementSnapshot = Pick<SettlementResponse, 'balances' | 'transfers' | 'balanced' | 'complete'>;

/** 共享账单域端口（票据随账单接口提供，附件元数据见附件端口）。 */
export interface SharedExpenseServices {
  listExpenses(planId: string, query?: ExpenseQuery): Promise<Expense[]>;
  listExpensesAll(
    planId: string,
    query?: Omit<ExpenseQuery, 'page' | 'pageSize'>,
  ): Promise<Expense[]>;
  /** @deprecated 不携带校验状态，异常账目会拒绝读取。改用 getSettlementSnapshot，最早于 2.0.0 移除。 */
  getSettlementBalances(
    planId: string,
  ): Promise<Array<{ member_id: string; due: number; paid: number; net: number }>>;
  /** 结算视图的可信状态与角色可见数据。 */
  getSettlementSnapshot(planId: string): Promise<ExpenseSettlementSnapshot>;
  createExpense(planId: string, expense: Expense, mutationId?: string): Promise<Expense>;
  updateExpense(planId: string, expenseId: string, patch: Partial<Expense>): Promise<Expense>;
  deleteExpense(planId: string, expenseId: string): Promise<void>;
  restoreExpense(planId: string, expenseId: string): Promise<Expense>;
  uploadReceipt(planId: string, expenseId: string, files: File[]): Promise<Receipt[]>;
  downloadReceipt(
    receiptId: string,
    planId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<Blob>;
  deleteReceipt(planId: string, expenseId: string, attachmentId: string): Promise<void>;
}

/** 共享草稿域端口。 */
export interface SharedDraftServices {
  listDrafts(planId: string, status?: DraftStatus | 'all'): Promise<DraftSummary[]>;
  getDraft(draftId: string): Promise<DraftView>;
  createDraft(planId: string, body: CreateDraftInput): Promise<CreatedDraft>;
  adoptDraft(draftId: string): Promise<{ draft: DraftView; version: ItineraryVersionDetail }>;
  /** 保存草稿工作台里的修改（只写草稿，不触碰当前行程）。 */
  updateDraft(draftId: string, trip: Trip): Promise<DraftView>;
  /** 预览应用结果（合并 / 冲突），不写数据。 */
  previewDraftApply(draftId: string, input?: DraftApplyInput): Promise<DraftApplyPreview>;
  /** 应用草稿到当前行程：自动存档 + 原子替换 + 状态更新。 */
  applyDraft(draftId: string, input?: DraftApplyInput): Promise<DraftApplyResult>;
  rejectDraft(draftId: string, reply?: string): Promise<DraftView>;
  /** 放弃待确认草稿（不落版本，不再出现在待确认列表）。 */
  discardDraft(draftId: string): Promise<DraftView>;
  /** 补全坐标 / 重新解析坐标（仅待确认草稿；返回更新后的草稿详情与本次解析结果）。 */
  geocodeDraft(draftId: string, input: DraftGeometryInput): Promise<DraftGeometryResult>;
}

/** 共享 AI 端口（个人 AI 配置与行程生成；平台 AI 配额管理在在线管理扩展中）。 */
export interface SharedAiServices {
  /** 多组配置管理。 */
  getMyAiConfigs(): Promise<AiConfigProfileView[]>;
  createMyAiConfig(input: AiConfigProfileInput): Promise<AiConfigProfileView>;
  updateMyAiConfig(id: string, input: AiConfigProfileInput): Promise<AiConfigProfileView>;
  deleteMyAiConfig(id: string): Promise<void>;
  enableMyAiConfig(id: string): Promise<AiConfigProfileView>;
  disableMyAiConfig(id: string): Promise<AiConfigProfileView>;
  testMyAiConfig(input: AiConfigTestInput): Promise<AiConnectionTestView>;
  listMyAiModels(input: AiModelsInput): Promise<AiModelOption[]>;
  /** 在线模型目录（在线宿主提供；本地 / 离线宿主缺省时使用随包内置目录）。 */
  getAiCatalog?(): Promise<AiCatalogView>;
  getChannels(planId: string): Promise<AiChannels>;
  getGenerationOptions(planId: string): Promise<AiGenerationOptionsView>;
  /** 当前用户在该计划上进行中的生成任务（用于跨页面/设备接续展示）。 */
  getActiveGeneration(planId: string): Promise<AiGenerationJob | null>;
  startGeneration(planId: string, input: CreateAiGenerationInput): Promise<AiGenerationJob>;
  getGeneration(jobId: string): Promise<AiGenerationJob>;
  cancelGeneration(jobId: string): Promise<AiGenerationJob>;
}

/** 共享模板端口（宿主未实现时不注入）。 */
export interface SharedTemplateServices {
  list(): Promise<TemplateRecord[]>;
  createFromPlan(planId: string, name: string): Promise<TemplateRecord>;
  rename(templateId: string, name: string): Promise<TemplateRecord>;
  remove(templateId: string): Promise<void>;
}

/** 共享附件端口（宿主未实现时不注入）。 */
export interface SharedAttachmentServices {
  listByPlan(planId: string): Promise<AttachmentMeta[]>;
  listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]>;
  add(input: AttachmentInput): Promise<AttachmentMeta>;
  remove(attachmentId: string): Promise<void>;
}

/** 平台注册策略模式。 */
export type OnlineRegistrationMode = 'open' | 'invite_only' | 'closed';

/** 管理端注册策略视图。 */
export interface OnlineRegistrationPolicyView {
  mode: OnlineRegistrationMode;
  email_verification_enabled: boolean;
  mail_verified: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

/** 公开注册策略（登录 / 注册页据此渲染）。 */
export interface OnlinePublicRegistrationPolicy {
  mode: OnlineRegistrationMode;
  registration_enabled: boolean;
  invite_required: boolean;
  email_verification_required: boolean;
  /** 邮件服务已验证，可提供「忘记密码」邮箱验证码入口（不受注册模式限制）。 */
  password_reset_available: boolean;
}

/** SMTP 加密方式。 */
export type OnlineMailSecureMode = 'none' | 'starttls' | 'tls';

/** 管理端邮件服务配置视图（不含密码明文）。 */
export interface OnlineMailConfigView {
  host: string;
  port: number;
  secure: OnlineMailSecureMode;
  username: string;
  has_password: boolean;
  password_mask: string | null;
  from_name: string;
  from_address: string;
  configured: boolean;
  verified: boolean;
  verified_at: string | null;
  updated_at: string | null;
  updated_by: string | null;
}

/** 保存邮件服务配置入参（password 留空表示保留旧密码）。 */
export interface OnlineMailConfigInput {
  host: string;
  port: number;
  secure: OnlineMailSecureMode;
  username: string;
  password?: string;
  from_name: string;
  from_address: string;
}

/** 邮箱验证码发送结果。 */
export interface OnlineEmailCodeSendResult {
  message: string;
  expires_in_seconds: number;
  cooldown_seconds: number;
}

/** 注册邀请链接状态。 */
export type OnlineInviteLinkStatus = 'valid' | 'used_up' | 'expired' | 'revoked' | 'paused';

/** 公开查询邀请链接的状态（含不存在）。 */
export type OnlinePublicInviteLinkStatus = OnlineInviteLinkStatus | 'not_found';

/** 管理端邀请链接视图。 */
export interface OnlineInviteLinkView {
  id: string;
  status: OnlineInviteLinkStatus;
  note: string | null;
  max_uses: number;
  used_count: number;
  expires_at: string;
  created_by: string;
  created_by_display_name: string | null;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  token_hint: string;
}

/** 创建邀请链接结果（token 只在本次响应出现）。 */
export interface OnlineCreatedInviteLink {
  link: OnlineInviteLinkView;
  token: string;
  path: string;
}

/** 公开邀请信息（不含内部备注与创建人）。 */
export interface OnlinePublicInviteLinkInfo {
  valid: boolean;
  status: OnlinePublicInviteLinkStatus;
  expires_at: string | null;
  remaining_uses: number;
}

/** 通过邀请链接注册的账号视图。 */
export interface OnlineInviteLinkUserView {
  user_id: string;
  display_name: string;
  email_masked: string | null;
  registered_at: string;
}

/** 简单分页集合。 */
export interface OnlinePagedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** 创建邀请链接入参。 */
export interface OnlineCreateInviteLinkInput {
  note?: string;
  expires_in_days?: number;
  max_uses: number;
}

/** 邀请链接分页查询。 */
export interface OnlineAdminPageQuery {
  page?: number;
  pageSize?: number;
}

/** 在线平台管理端口（仅平台超管且能力启用时注入）。 */
export interface OnlineAdminServices {
  planDetail(planId: string): Promise<OnlineAdminPlanDetail>;
  grantPlanBreakGlass(
    planId: string,
    input: { reason: string; confirm: boolean; ttl_minutes?: number },
  ): Promise<OnlineAdminBreakGlassGrant>;
  planContent(planId: string, grantId: string): Promise<OnlineAdminPlanContent>;
  revokePlanBreakGlass(
    grantId: string,
  ): Promise<{ grant_id: string; plan_id: string; revoked: boolean; revoked_at: string | null }>;
  listPlans(query?: OnlineAdminQuery): Promise<PagedResponse<AdminPlanListItem>>;
  listUsers(query?: OnlineAdminQuery): Promise<PagedResponse<AdminUserListItem>>;
  listAuditLogs(query?: OnlineAdminQuery): Promise<PagedResponse<AuditLog>>;
  banUser(userId: string, reason: string, bannedUntil?: string): Promise<void>;
  unbanUser(userId: string): Promise<void>;
  resetPassword(userId: string): Promise<void>;
  grantSuperadmin(userId: string, reason: string): Promise<void>;
  revokeSuperadmin(userId: string, reason: string): Promise<void>;
  /** 多组平台配置与全局配额。 */
  getAiConfigs(): Promise<PlatformAiConfigProfileView[]>;
  createAiConfig(input: PlatformAiConfigProfileInput): Promise<PlatformAiConfigProfileView>;
  updateAiConfig(id: string, input: PlatformAiConfigProfileInput): Promise<PlatformAiConfigProfileView>;
  deleteAiConfig(id: string): Promise<void>;
  enableAiConfig(id: string): Promise<PlatformAiConfigProfileView>;
  disableAiConfig(id: string): Promise<PlatformAiConfigProfileView>;
  getAiSettings(): Promise<PlatformAiSettingsView>;
  saveAiSettings(input: PlatformAiSettingsInput): Promise<PlatformAiSettingsView>;
  testAiConfig(input: AiConfigTestInput): Promise<AiConnectionTestView>;
  listAiModels(input: AiModelsInput): Promise<AiModelOption[]>;
  /** 触发在线模型目录更新（仅超级管理员；失败保留原目录）。 */
  refreshAiCatalog?(): Promise<AiCatalogView>;
  /** 保存模型目录自动更新配置（仅超级管理员）。 */
  saveAiCatalogAutoRefresh?(input: AiCatalogAutoRefreshInput): Promise<AiCatalogView>;
  /** 读取注册策略（注册模式 + 邮箱验证开关）。 */
  getRegistrationPolicy?(): Promise<OnlineRegistrationPolicyView>;
  /** 保存注册策略与邮箱验证开关（开启邮箱验证前要求邮件服务已验证）。 */
  saveRegistrationPolicy?(input: {
    mode: OnlineRegistrationMode;
    email_verification_enabled: boolean;
  }): Promise<OnlineRegistrationPolicyView>;
  /** 读取邮件服务配置（不含密码）。 */
  getMailConfig?(): Promise<OnlineMailConfigView>;
  /** 保存邮件服务配置（配置变化会作废已验证状态并自动关闭邮箱验证）。 */
  saveMailConfig?(input: OnlineMailConfigInput): Promise<OnlineMailConfigView>;
  /** 发送测试邮件；成功后才把当前配置标记为已验证。 */
  testMailConfig?(to: string): Promise<OnlineMailConfigView>;
  /** 分页查看注册邀请链接。 */
  listInviteLinks?(query?: OnlineAdminPageQuery): Promise<OnlinePagedResult<OnlineInviteLinkView>>;
  /** 创建注册邀请链接（完整 token 仅本次返回）。 */
  createInviteLink?(input: OnlineCreateInviteLinkInput): Promise<OnlineCreatedInviteLink>;
  /** 吊销注册邀请链接。 */
  revokeInviteLink?(id: string): Promise<OnlineInviteLinkView>;
  /** 分页查看通过邀请链接注册的账号（邮箱脱敏）。 */
  listInviteLinkUsers?(
    id: string,
    query?: OnlineAdminPageQuery,
  ): Promise<OnlinePagedResult<OnlineInviteLinkUserView>>;
}

/** 在线公开分享端口（仅 publicShare 能力可用时注入）。 */
export interface OnlineShareServices {
  /** 拉取公开分享（404/撤销/过期由宿主返回 null，需要密码抛 401/423）。 */
  getPublicPlan(token: string): Promise<OnlinePublicPlanDTO | null>;
  /** 设置或清除公开分享访问密码（宿主保管请求状态）。 */
  setSharePassword(password: string | undefined): void;
  listShareLinks(planId: string): Promise<ShareLinkMeta[]>;
  createShareLink(planId: string, options: OnlineCreateShareLinkOptions): Promise<ShareLinkCreated>;
  revokeShareLink(planId: string, linkId: string): Promise<void>;
}

/** 账号注销前置条件阻塞项。 */
export interface OnlineAccountDeletionBlocker {
  code: 'owns_plans' | 'super_admin' | string;
  count: number;
  message: string;
  plans?: Array<{ id: string; name: string }>;
}

/** 当前账号的自助注销状态（含冷静期与当前阻塞项）。 */
export interface OnlineAccountDeletionStatus {
  status: 'none' | 'pending';
  requested_at: string | null;
  scheduled_at: string | null;
  cooling_off_days: number;
  blockers: OnlineAccountDeletionBlocker[];
}

/** 在线账号自助注销端口（申请 + 冷静期后可撤销；到期由后台清扫执行）。 */
export interface OnlineAccountDeletionServices {
  getStatus(): Promise<OnlineAccountDeletionStatus>;
  request(): Promise<OnlineAccountDeletionStatus>;
  cancel(): Promise<OnlineAccountDeletionStatus>;
}

/** 在线 MCP 端口（仅 mcp 能力可用时注入）。 */
export interface OnlineMcpServices {
  getMcpAccess(): Promise<McpAccessView>;
  rotateMcpToken(): Promise<McpAccessView>;
  revokeMcpToken(): Promise<McpAccessView>;
  adminGetConfig(): Promise<McpConfigView>;
  adminSaveConfig(input: McpConfigInput): Promise<McpConfigView>;
}

/** 宿主键值存储端口（按域可选注入）。 */
export interface OnlineStorageServices {
  local: OnlineKeyValueStorage;
  session: OnlineKeyValueStorage;
}

/** 本地空间摘要（一个设备上可有多个独立本地空间）。 */
export interface WorkspaceSpaceView {
  id: string;
  name: string;
  active: boolean;
  bound: boolean;
  bound_account_id: string | null;
  created_at: string;
  updated_at: string;
}

/** 本地工作空间管理端口（在线端没有此域，不注入）。 */
export interface SharedWorkspaceAdminServices {
  info(): Promise<WorkspaceInfo>;
  rename(name: string): Promise<WorkspaceInfo>;
  deleteAllData(): Promise<void>;
  /** 多本地空间管理；仅支持多空间的宿主注入。 */
  listSpaces?(): Promise<WorkspaceSpaceView[]>;
  createSpace?(name: string): Promise<WorkspaceSpaceView>;
  switchSpace?(spaceId: string): Promise<void>;
  renameSpace?(spaceId: string, name: string): Promise<WorkspaceSpaceView>;
  deleteSpace?(spaceId: string): Promise<void>;
}

/** 本地数据备份恢复与导出端口（在线端不注入）。 */
export interface SharedDataAdminServices {
  exportBackup(): Promise<{ filename: string; json: string }>;
  restoreBackup(json: string): Promise<RestoreResult>;
  clearAllData(): Promise<void>;
}

/** 共享应用服务（两端必须实现；可选域由宿主按需注入）。 */
export interface SharedAppServices {
  /** 宿主只读核对本地正文及当前操作者可见的附件内容，不下载或同步。 */
  offlineCheck?: {
    checkPlan(planId: string): Promise<{
      version: string | null;
      attachments: Array<{ name: string; readable: boolean }>;
    }>;
  };
  plans: SharedPlanServices;
  members: SharedMemberServices;
  itinerary: SharedItineraryServices;
  expenses: SharedExpenseServices;
  drafts: SharedDraftServices;
  ai: SharedAiServices;
  templates?: SharedTemplateServices;
  attachments?: SharedAttachmentServices;
  /** 本地工作空间管理（空间改名/清空）；在线端无此域。 */
  workspace?: SharedWorkspaceAdminServices;
  /** 本地备份恢复与导出；在线端无此域。 */
  data?: SharedDataAdminServices;
  /** 同步端口（本地模式在连接并绑定服务端后可用）；在线端冲突走管理接口。 */
  sync?: SyncPort;
}

/** Web 下载客户端视图（仅宿主注入客户端下载服务时可用）。 */
export interface ClientDownloadView {
  status: 'unsupported' | 'idle' | 'probing' | 'ready';
  platform: ClientPlatformId | null;
  artifact: Pick<ClientDownloadArtifact, 'platform' | 'kind' | 'fileName' | 'version' | 'sha256' | 'size' | 'notesUrl'> | null;
  routes: ClientDownloadRoute[];
  selectedSourceId: string | null;
  selectedUrl: string | null;
  canOpenApp: boolean;
  appOpening: boolean;
  error: string | null;
}

/** Web 客户端下载与打开已安装 App 的宿主服务。 */
export interface ClientDownloadServices {
  getView(): ClientDownloadView;
  subscribe(listener: () => void): () => void;
  probe(force?: boolean): Promise<void>;
  selectSource(sourceId: string): void;
  download(): void;
  openApp(): Promise<void>;
}

/** App 内网页登录移交确认视图。 */
export interface AppHandoffView {
  pending: boolean;
  serverUrl: string | null;
  phase: 'idle' | 'confirming' | 'exchanging' | 'done' | 'error';
  error: string | null;
  boundConflict: boolean;
}

/** 移动宿主接收深链并在用户确认后完成登录移交的服务。 */
export interface AppHandoffServices {
  getView(): AppHandoffView;
  subscribe(listener: () => void): () => void;
  receive(url: string): Promise<void>;
  confirm(): Promise<void>;
  dismiss(): void;
}

/** 在线扩展端口（本地模式不注入；对应能力缺失时不渲染入口）。 */
export interface OnlineExtensionServices {
  members?: OnlineCollaborationServices;
  admin?: OnlineAdminServices;
  share?: OnlineShareServices;
  mcp?: OnlineMcpServices;
  storage?: OnlineStorageServices;
  account?: OnlineAccountDeletionServices;
  clientDownload?: ClientDownloadServices;
  appUpdate?: import('../appUpdate.js').AppUpdateService;
  appHandoff?: AppHandoffServices;
}

/** 在线应用服务端口（共享领域 + 在线扩展，兼容现有页面调用方式）。 */
export interface OnlineServices extends SharedAppServices {
  members: SharedMemberServices & OnlineCollaborationServices;
  admin: OnlineAdminServices;
  share: OnlineShareServices;
  mcp: OnlineMcpServices;
  storage: OnlineStorageServices;
  /** 账号自助注销（宿主未接入时不展示入口）。 */
  account?: OnlineAccountDeletionServices;
  /** Web 客户端下载（仅 Web 宿主注入）。 */
  clientDownload?: ClientDownloadServices;
  /** Android 客户端更新（仅移动宿主注入）。 */
  appUpdate?: import('../appUpdate.js').AppUpdateService;
  /** 网页登录态移交给 App（仅移动宿主注入）。 */
  appHandoff?: AppHandoffServices;
}

/** 宿主成员类型（供需要引用核心 Member 的页面/适配器使用）。 */
export type MemberEntity = Member;
