/**
 * 平台管理接口。
 * ---------------------------------------------------------------
 * 【红线 · 平台级超管】仅超级管理员可访问；普通用户一律 403
 * （服务端强制，前端隐藏入口只是体验优化）。
 *
 * 【禁止项 · 平台超管的默认禁止项】
 * - 平台列表接口**只读**，不提供任何写语义；
 * - 审计日志**只有 GET**（明确不存在删除路由）；
 * - 打开任意计划均为**只读**，不提供编辑行程 / 改账单 / 改成员 / 删链接；
 * - 授予 / 回收超管**必须填写理由**；最后一个超管不可被回收；不能自我提权。
 */

import { request } from './client';
import type {
  AdminPlanListItem,
  AdminUserListItem,
  AuditLog,
  OnlineAdminBreakGlassGrant,
  OnlineAdminPlanContent,
  OnlineAdminPageQuery,
  OnlineCreateInviteLinkInput,
  OnlineCreatedInviteLink,
  OnlineInviteLinkUserView,
  OnlineInviteLinkView,
  OnlineMailConfigInput,
  OnlineMailConfigView,
  OnlinePagedResult,
  OnlineRegistrationMode,
  OnlineRegistrationPolicyView,
  PagedResponse,
} from '@tripatlas/ui/online';

/** 计划治理标记。 */
interface AdminPlanFlag {
  flag: string;
  reason: string;
  created_by: string;
  created_at: string;
}

/** 平台计划只读详情（不含账单明细与成员联系方式）。 */
export interface AdminPlanDetail {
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
  flags: AdminPlanFlag[];
}

/** 平台查询公共参数（分页必填，`pageSize` ≤ 100）。 */
export interface AdminQuery {
  /** 页码（必填）。 */
  page?: number;
  /** 每页条数（必填，≤ 100）。 */
  pageSize?: number;
  /** 关键词。 */
  q?: string;
  /** 排序字段（白名单）。 */
  sort?: string;
  /** 排序方向。 */
  order?: 'asc' | 'desc';
  /** 其余筛选条件。 */
  [key: string]: string | number | undefined;
}

/* ── 响应映射 ─────────────────────────────────────────────────────
 * 服务端列表项的字段名与前端 DTO 不同，逐字段挑选映射，避免 undefined。
 * 全部用 `unknown` + 类型守卫解析，不使用 `any`。
 * --------------------------------------------------------------- */

/** 是否为普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全取普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** 安全取字符串。 */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 安全取有限数字（兼容字符串形式的数字）。 */
function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/** 查询参数直接透传（入参与服务端分页字段统一为 `pageSize`）。 */
function toWireQuery(query: AdminQuery): Record<string, string | number | undefined> {
  return { ...query };
}

/** 计划列表项：server DTO → web DTO。 */
function mapPlan(raw: unknown): AdminPlanListItem {
  const r = asRecord(raw);
  const owner = asRecord(r['owner']);
  return {
    id: str(r['id']),
    title: str(r['name']),
    owner_user_id: str(owner['id']),
    owner_display_name: str(owner['display_name']),
    created_at: str(r['created_at']),
    member_count: toNumber(r['member_count']),
    itinerary_version_count: toNumber(r['itinerary_version_count']),
    status: str(r['status'], 'active') as AdminPlanListItem['status'],
  };
}

/** 用户列表项：server DTO → web DTO。 */
function mapUser(raw: unknown): AdminUserListItem {
  const r = asRecord(raw);
  const item: AdminUserListItem = {
    id: str(r['id']),
    display_name: str(r['display_name']),
    email_masked: str(r['email_masked']),
    platform_role: str(r['platform_role'], 'user') as AdminUserListItem['platform_role'],
    status: str(r['status'], 'active') as AdminUserListItem['status'],
    registered_at: str(r['created_at']),
    has_plans: toNumber(r['plan_count']) > 0,
  };
  const bannedUntil = r['banned_until'];
  if (typeof bannedUntil === 'string') item.banned_until = bannedUntil;
  const lastLoginAt = r['last_login_at'];
  if (typeof lastLoginAt === 'string') item.last_login_at = lastLoginAt;
  return item;
}

/** 审计日志项：server DTO → web DTO（缺 display name 时退化为 user id）。 */
function mapAudit(raw: unknown): AuditLog {
  const r = asRecord(raw);
  const actorUserId = str(r['actor_user_id']);
  const item: AuditLog = {
    id: str(r['id']),
    created_at: str(r['created_at']),
    actor_user_id: actorUserId,
    actor_display_name: str(r['actor_display_name']) || actorUserId,
    action: str(r['action']),
    target_type: str(r['target_type']),
    target_id: str(r['target_id']),
    result: str(r['result'], 'success') as AuditLog['result'],
  };
  const ip = r['ip'];
  if (typeof ip === 'string') item.ip = ip;
  const userAgent = r['user_agent'];
  if (typeof userAgent === 'string') item.user_agent = userAgent;
  const reason = r['reason'];
  if (typeof reason === 'string') item.reason = reason;
  return item;
}

/** 计划治理标记：server DTO → web DTO。 */
function mapPlanFlag(raw: unknown): AdminPlanFlag {
  const r = asRecord(raw);
  return {
    flag: str(r['flag']),
    reason: str(r['reason']),
    created_by: str(r['created_by']),
    created_at: str(r['created_at']),
  };
}

/** 计划只读详情：server DTO → web DTO。 */
function mapPlanDetail(raw: unknown): AdminPlanDetail {
  const r = asRecord(raw);
  const owner = asRecord(r['owner']);
  const destinations = Array.isArray(r['destinations'])
    ? r['destinations'].filter((item): item is string => typeof item === 'string')
    : [];
  const flags = Array.isArray(r['flags']) ? r['flags'].map(mapPlanFlag) : [];
  const status = r['status'];
  return {
    id: str(r['id']),
    title: str(r['name']),
    origin: str(r['origin']),
    destinations,
    start_date: str(r['start_date']),
    end_date: str(r['end_date']),
    owner_user_id: str(owner['id']),
    owner_display_name: str(owner['display_name']),
    owner_email_masked: str(owner['email_masked']),
    created_at: str(r['created_at']),
    updated_at: str(r['updated_at']),
    member_count: toNumber(r['member_count']),
    itinerary_version_count: toNumber(r['itinerary_version_count']),
    has_expenses: r['has_expenses'] === true,
    status:
      status === 'archived' || status === 'banned_owner' ? status : 'active',
    notes: typeof r['notes'] === 'string' ? r['notes'] : null,
    flags,
  };
}

/** 分页外壳：server 响应 → web `PagedResponse<T>`。 */
function mapPaged<T>(raw: unknown, mapItem: (raw: unknown) => T): PagedResponse<T> {
  const r = asRecord(raw);
  const items = Array.isArray(r['items']) ? r['items'].map(mapItem) : [];
  return {
    items,
    total: toNumber(r['total']),
    page: toNumber(r['page'], 1),
    page_size: toNumber(r['pageSize'], 20),
  };
}

/** 平台管理接口。 */
export const adminApi = {
  /** 全平台计划列表（只读）。 */
  listPlans: (query: AdminQuery) =>
    request<unknown>('/api/admin/plans', {
      query: toWireQuery(query),
    }).then((raw) => mapPaged(raw, mapPlan)),
  /** 全平台用户列表（邮箱脱敏）。 */
  listUsers: (query: AdminQuery) =>
    request<unknown>('/api/admin/users', {
      query: toWireQuery(query),
    }).then((raw) => mapPaged(raw, mapUser)),
  /** 审计日志列表（**只增不改、不可删除**）。 */
  listAuditLogs: (query: AdminQuery) =>
    request<unknown>('/api/admin/audit-logs', {
      query: toWireQuery(query),
    }).then((raw) => mapPaged(raw, mapAudit)),
  /** 封禁用户（**必须填写理由**；不能禁自己）。 */
  banUser: (userId: string, body: { reason: string; banned_until?: string }) =>
    request<{ id: string; status: string; banned_until?: string }>(
      `/api/admin/users/${encodeURIComponent(userId)}/ban`,
      { method: 'POST', body },
    ),
  /** 解除封禁。 */
  unbanUser: (userId: string) =>
    request<{ id: string; status: string }>(
      `/api/admin/users/${encodeURIComponent(userId)}/unban`,
      { method: 'POST' },
    ),
  /** 重置密码（下发一次性凭证，30 分钟 / 1 次；审计不含任何口令信息）。 */
  resetPassword: (userId: string) =>
    request<{ reset_sent: boolean; expires_in: number; reset_token: string }>(
      `/api/admin/users/${encodeURIComponent(userId)}/password-reset`,
      { method: 'POST', body: {} },
    ),
  /** 授予超级管理员（**必须填写理由**；不能自我提权）。 */
  grantSuperadmin: (userId: string, body: { reason: string }) =>
    request<{ id: string; platform_role: string }>(
      `/api/admin/users/${encodeURIComponent(userId)}/grant-superadmin`,
      { method: 'POST', body },
    ),
  /** 回收超级管理员（**必须填写理由**；最后一个超管不可被回收）。 */
  revokeSuperadmin: (userId: string, body: { reason: string }) =>
    request<{ id: string; platform_role: string }>(
      `/api/admin/users/${encodeURIComponent(userId)}/revoke-superadmin`,
      { method: 'POST', body },
    ),
  /** 任意计划只读详情。 */
  planDetail: (planId: string) =>
    request<unknown>(`/api/admin/plans/${encodeURIComponent(planId)}`).then(mapPlanDetail),
  /** 新增治理标记（**不改原数据**）。 */
  flagPlan: (planId: string, body: { flag: string; reason: string }) =>
    request<{ plan_id: string; flag: string }>(
      `/api/admin/plans/${encodeURIComponent(planId)}/flags`,
      { method: 'POST', body },
    ),
  /** 申请计划正文 break-glass 限时授权（二次确认 + 原因必填）。 */
  grantPlanBreakGlass: (
    planId: string,
    body: { reason: string; confirm: boolean; ttl_minutes?: number },
  ) =>
    request<OnlineAdminBreakGlassGrant>(
      `/api/admin/plans/${encodeURIComponent(planId)}/break-glass`,
      { method: 'POST', body },
    ),
  /** 在有效 break-glass 授权下读取计划正文。 */
  planContent: (planId: string, grantId: string) =>
    request<OnlineAdminPlanContent>(
      `/api/admin/plans/${encodeURIComponent(planId)}/content`,
      { query: { grant_id: grantId } },
    ),
  /** 撤销本人的 break-glass 授权。 */
  revokePlanBreakGlass: (grantId: string) =>
    request<{ grant_id: string; plan_id: string; revoked: boolean; revoked_at: string | null }>(
      `/api/admin/break-glass/${encodeURIComponent(grantId)}`,
      { method: 'DELETE' },
    ),
  /** 读取注册策略。 */
  getRegistrationPolicy: () =>
    request<OnlineRegistrationPolicyView>('/api/admin/registration-policy'),
  /** 保存注册策略与邮箱验证开关。 */
  saveRegistrationPolicy: (body: { mode: OnlineRegistrationMode; email_verification_enabled: boolean }) =>
    request<OnlineRegistrationPolicyView>('/api/admin/registration-policy', { method: 'PUT', body }),
  /** 读取邮件服务配置（不含密码）。 */
  getMailConfig: () => request<OnlineMailConfigView>('/api/admin/mail-config'),
  /** 保存邮件服务配置。 */
  saveMailConfig: (body: OnlineMailConfigInput) =>
    request<OnlineMailConfigView>('/api/admin/mail-config', { method: 'PUT', body }),
  /** 发送测试邮件（成功后当前配置才标记已验证）。 */
  testMailConfig: (to: string) =>
    request<OnlineMailConfigView>('/api/admin/mail-config/test', { method: 'POST', body: { to } }),
  /** 分页查看注册邀请链接。 */
  listInviteLinks: (query: OnlineAdminPageQuery = {}) =>
    request<OnlinePagedResult<OnlineInviteLinkView>>('/api/admin/invite-links', {
      query: { page: query.page ?? 1, pageSize: query.pageSize ?? 20 },
    }),
  /** 创建注册邀请链接（完整 token 只在本次响应返回）。 */
  createInviteLink: (body: OnlineCreateInviteLinkInput) =>
    request<OnlineCreatedInviteLink>('/api/admin/invite-links', { method: 'POST', body }),
  /** 吊销注册邀请链接。 */
  revokeInviteLink: (id: string) =>
    request<OnlineInviteLinkView>(`/api/admin/invite-links/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    }),
  /** 分页查看通过邀请链接注册的账号（邮箱脱敏）。 */
  listInviteLinkUsers: (id: string, query: OnlineAdminPageQuery = {}) =>
    request<OnlinePagedResult<OnlineInviteLinkUserView>>(
      `/api/admin/invite-links/${encodeURIComponent(id)}/users`,
      { query: { page: query.page ?? 1, pageSize: query.pageSize ?? 20 } },
    ),
};
