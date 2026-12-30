/**
 * 成员接口。
 * ---------------------------------------------------------------
 * 【角色可见性】participant 拉取成员列表时，服务端只返回昵称与自己的角色，
 * 联系方式仅 owner 可见（`contact_value` 其余角色为 null）。
 * 【计划内角色 ≠ 平台级角色】`Member.role` 只有 owner/admin/participant 三值，
 * **不含** `super_admin` —— 超管不是任何计划的成员。
 *
 * 【`user_id` 派生】服务端 `MemberView` **不带** `user_id`（避免扩大跨账号泄漏面），
 * 只给 `is_me`。Web 的 `Member` 需要 `user_id` 做「是不是我」的判定，因此这里
 * 用 `api/client.getCurrentUser` 派生：`is_me === true` 的成员取当前用户真实 id，
 * 其余一律空串（前端从不依赖他人 user_id）。
 */

import { ApiError, getCurrentUser, request } from './client';
import type { InvitationPreview } from '@tripatlas/core/contracts';
import type { Member } from '@tripatlas/ui/online';
import type { MemberContact, MemberStatus } from '@tripatlas/core/types';

/** 邀请结果。 */
export interface InvitationResult {
  /** 邀请链接（对方登录后通过该链接加入）。 */
  url: string;
  /** 邀请令牌。 */
  token: string;
  /** 过期时间。 */
  expires_at: string;
}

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

/** 联系方式白名单。 */
const CONTACTS: ReadonlySet<string> = new Set(['phone', 'email', 'none']);

/** 安全取联系方式类型。 */
function toContact(value: unknown): MemberContact {
  return typeof value === 'string' && CONTACTS.has(value) ? (value as MemberContact) : 'none';
}

/** 安全取成员状态（未知值退化为 active）。 */
function toStatus(value: unknown): MemberStatus {
  return value === 'exited' ? 'exited' : 'active';
}

/**
 * 服务端成员视图 → 共享 `Member`。
 *
 * @param raw 服务端 `MemberView`。
 * @returns 共享 `Member`（`user_id` 仅自己是真实 id，他人空串）。
 */
export function fromMemberWire(raw: unknown): Member {
  const r = asRecord(raw);
  const isMe = r['is_me'] === true;
  const currentUserId = isMe ? getCurrentUser()?.id ?? '' : '';
  const contactValue = typeof r['contact_value'] === 'string' ? r['contact_value'] : null;
  const roleRaw = r['role'];
  const role =
    roleRaw === 'owner' || roleRaw === 'admin' || roleRaw === 'participant' ? roleRaw : 'participant';
  const member: Member = {
    id: str(r['id']),
    user_id: currentUserId,
    plan_id: str(r['plan_id']),
    display_name: str(r['display_name']),
    role,
    // 只有真的带了联系方式值，才认 contact 类型；否则一律 `none`。
    contact: contactValue ? toContact(r['contact']) : 'none',
    joined_at: str(r['joined_at']),
    status: toStatus(r['status']),
  };
  if (typeof r['avatar'] === 'string') member.avatar = r['avatar'];
  if (typeof r['seq'] === 'number' && Number.isFinite(r['seq'])) member.seq = r['seq'];
  if (r['is_anonymous'] === true) member.is_anonymous = true;
  return member;
}

/** 成员接口。 */
export const memberApi = {
  /** 列出成员（服务端已按角色裁剪；owner 在前）。 */
  list: (planId: string) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/members`).then((raw) =>
      Array.isArray(raw) ? raw.map(fromMemberWire) : [],
    ),
  /** 创建成员邀请（返回邀请链接，**不会**立刻新增成员）。 */
  invite: (planId: string, body: { role: string; expires_in?: number; max_uses?: number }) =>
    request<InvitationResult>(`/api/plans/${encodeURIComponent(planId)}/members/invitations`, {
      method: 'POST',
      body,
    }),
  /** 只读预览，不尝试接受邀请。 */
  async previewInvitation(token: string): Promise<InvitationPreview> {
    const raw = await request<unknown>(`/api/invitations/${encodeURIComponent(token)}/preview`)
      .catch((error: unknown) => {
        // 未注册的路由返回 404/NOT_FOUND；无效邀请返回 410/LINK_EXPIRED。
        if (error instanceof ApiError && error.status === 404 && error.code === 'NOT_FOUND') {
          throw new ApiError(
            404,
            '当前服务端不支持邀请预览，请联系管理员升级服务端',
            'INVITATION_PREVIEW_UNSUPPORTED',
          );
        }
        throw error;
      });
    const { plan_title, role } = asRecord(raw);
    if (typeof plan_title !== 'string' || (role !== 'admin' && role !== 'participant')) {
      throw new ApiError(502, '邀请预览响应格式无效，请稍后重试');
    }
    return { plan_title, role };
  },
  /** 接受邀请（需登录；受 `max_uses` 限制）。 */
  acceptInvitation: (token: string) =>
    request<unknown>(`/api/invitations/${encodeURIComponent(token)}/accept`, { method: 'POST' }).then(
      fromMemberWire,
    ),
  /** 修改成员角色（owner 不可被改、不可移除 owner）。 */
  updateRole: (planId: string, memberId: string, body: { role: string }) =>
    request<unknown>(
      `/api/plans/${encodeURIComponent(planId)}/members/${encodeURIComponent(memberId)}`,
      { method: 'PATCH', body },
    ).then(fromMemberWire),
  /** 移除成员（软删除；有未结清余额或账目无法确认时需 confirm）。 */
  remove: (planId: string, memberId: string, confirm = false) =>
    request<void>(
      `/api/plans/${encodeURIComponent(planId)}/members/${encodeURIComponent(memberId)}${confirm ? '?confirm=true' : ''}`,
      { method: 'DELETE' },
    ),
  /** 解除成员账号链接（成员保留为匿名成员）。 */
  unlinkAccount: (planId: string, memberId: string) =>
    request<unknown>(
      `/api/plans/${encodeURIComponent(planId)}/members/${encodeURIComponent(memberId)}/unlink`,
      { method: 'POST' },
    ).then(fromMemberWire),
  /** 当前账号成员退出计划（有未结清余额或账目无法确认时需 confirm）。 */
  leavePlan: (planId: string, confirm = false) =>
    request<void>(`/api/plans/${encodeURIComponent(planId)}/leave`, {
      method: 'POST',
      body: { confirm },
    }),
};
