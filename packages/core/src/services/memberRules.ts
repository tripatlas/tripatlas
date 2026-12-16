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
