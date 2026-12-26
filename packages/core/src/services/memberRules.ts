/**
 * 成员称呼与角色字段的跨端共享规则。
 * 本地核心与服务端在成员加入、改资料时复用同一份校验与长度约束。
 */
import { AppError } from '../errors.js';
import type { MemberRole } from '../domain/types.js';
import { optionalTrimmed, requireNonEmpty } from './validation.js';

/** 成员称呼最大长度（按字符数计）。 */
export const MEMBER_DISPLAY_NAME_MAX_LENGTH = 40;

/** 可分配的成员角色（owner 只能通过所有权转移产生）。 */
export type AssignableMemberRole = Exclude<MemberRole, 'owner'>;

/** 校验并返回去除首尾空白的成员称呼。 */
export function normalizeMemberDisplayName(value: unknown): string {
  const displayName = requireNonEmpty(value, '成员称呼不能为空');
  if (displayName.length > MEMBER_DISPLAY_NAME_MAX_LENGTH) {
    throw new AppError('VALIDATION', `成员称呼不能超过 ${MEMBER_DISPLAY_NAME_MAX_LENGTH} 字`);
  }
  return displayName;
}

/** 规整可选的联系方式类型与内容；类型为 none 时不保留联系内容。 */
export function normalizeMemberContact(
  contactType: 'phone' | 'email' | 'none',
  contactValue: unknown,
): { contactType: 'phone' | 'email' | 'none'; contactValue?: string } {
  const value = optionalTrimmed(contactValue);
  return value && contactType !== 'none'
    ? { contactType, contactValue: value }
    : { contactType };
}

/** 成员目录列表的可见联系方式规则：仅计划所有者可查看成员联系方式。 */
export function canViewMemberContact(role: string): boolean {
  return role === 'owner';
}

/** 成员目录视图输入（服务端数据库行或测试桩行归一后）。 */
export interface MemberDirectoryViewInput {
  id: string;
  planId: string;
  displayName: string;
  role: MemberRole;
  avatar?: string | null;
  contact: 'phone' | 'email' | 'none';
  contactValue?: string | null;
  joinedAt: string;
  status: string;
  seq: number;
  /** 未绑定账号的匿名成员为 null。 */
  userId: string | null;
}

/** 成员目录视图（wire 形状）；联系方式按调用方角色可见性裁剪。 */
export interface MemberDirectoryView {
  id: string;
  plan_id: string;
  display_name: string;
  role: MemberRole;
  avatar: string | null;
  contact: 'phone' | 'email' | 'none';
  contact_value: string | null;
  joined_at: string;
  status: string;
  seq: number;
  is_me: boolean;
  is_anonymous: boolean;
}

/** 构造成员目录视图：字段白名单 + 本人标记 + 匿名标记 + 联系方式可见性。 */
export function buildMemberDirectoryView(
  input: MemberDirectoryViewInput,
  selfMemberId: string | null,
  canSeeContact: boolean,
): MemberDirectoryView {
  return {
    id: input.id,
    plan_id: input.planId,
    display_name: input.displayName,
    role: input.role,
    avatar: input.avatar ?? null,
    contact: input.contact,
    contact_value: canSeeContact ? (input.contactValue ?? null) : null,
    joined_at: input.joinedAt,
    status: input.status,
    seq: input.seq,
    is_me: input.id === selfMemberId,
    is_anonymous: input.userId === null,
  };
}
