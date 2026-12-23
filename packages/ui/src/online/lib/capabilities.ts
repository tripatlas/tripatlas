/**
 * 界面层能力定义。
 *
 * 能力清单、中文名、角色到能力的映射与作用域全部来自 `@tripatlas/core/permissions`，
 * 与接口层的强制校验共用同一份数据；本文件只做界面展示所需的只读派生。
 */
import type { MemberRole } from '@tripatlas/core/types';
import {
  ALL_CAPABILITIES,
  CAPABILITY_LABELS,
  CAPABILITY_MATRIX,
  CAPABILITY_NOTES,
  CAPABILITY_SCOPES,
  capabilitiesOf,
  hasCapability,
  type Capability,
  type CapabilityScope,
} from '@tripatlas/core/permissions';

export { ALL_CAPABILITIES, capabilitiesOf, hasCapability };
export type { Capability, CapabilityScope };
export type CapabilityId = Capability;

/** 能力定义（只读展示模型）。 */
export interface CapabilityDef {
  id: CapabilityId;
  label: string;
  roles: readonly MemberRole[];
  scope: CapabilityScope;
  note: string;
}

const ROLE_ORDER: readonly MemberRole[] = ['owner', 'admin', 'participant'];

/** 全部能力定义。 */
export const CAPABILITIES: readonly CapabilityDef[] = ALL_CAPABILITIES.map((id) => ({
  id,
  label: CAPABILITY_LABELS[id],
  roles: ROLE_ORDER.filter((role) => CAPABILITY_MATRIX[role].has(id)),
  scope: CAPABILITY_SCOPES[id],
  note: CAPABILITY_NOTES[id],
}));

/** 分享访客（viewer）只能查看行程与总览。 */
export const VIEWER_CAPABILITIES: readonly CapabilityId[] = ['itinerary:read', 'overview:read'];

const CAPABILITY_INDEX = new Map<CapabilityId, CapabilityDef>(
  CAPABILITIES.map((capability) => [capability.id, capability]),
);

/** 取能力定义。 */
export function getCapability(id: CapabilityId): CapabilityDef | undefined {
  return CAPABILITY_INDEX.get(id);
}

/** 判断某角色是否拥有某能力。 */
export function roleHasCapability(role: MemberRole | null, id: CapabilityId): boolean {
  if (!role) return false;
  return hasCapability(role, id);
}

/** 列出某角色拥有的全部能力。 */
export function capabilitiesForRole(role: MemberRole | null): CapabilityId[] {
  return role ? capabilitiesOf(role) : [];
}

/** 计划内角色的中文名。 */
export const MEMBER_ROLE_LABELS: Readonly<Record<MemberRole, string>> = {
  owner: '拥有者',
  admin: '管理',
  participant: '参与',
};

/** 计划内角色的权限说明（团队 Tab 使用）。 */
export const MEMBER_ROLE_DESCRIPTIONS: Readonly<Record<MemberRole, string>> = {
  owner: '拥有者 = 全部权限（含管理全部分享链接）',
  admin: '管理 = 编辑行程 + 账单 + 成员 + 管理全部分享链接',
  participant: '参与 = 看行程 + 记自己的账 + 创建分享链接',
};
