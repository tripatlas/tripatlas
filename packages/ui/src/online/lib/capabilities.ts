/**
 * 界面层能力定义。
 *
 * 角色到能力的映射来自 `@tripatlas/shared/permissions`，与接口层的强制校验保持一致；
 * 本文件只补充展示用的说明文字与作用域。
 */
import type { MemberRole } from '@tripatlas/shared/types';
import {
  ALL_CAPABILITIES,
  capabilitiesOf,
  hasCapability,
  type Capability,
} from '@tripatlas/shared/permissions';

export { ALL_CAPABILITIES, capabilitiesOf, hasCapability };
export type { Capability };
export type CapabilityId = Capability;

/** 能力作用域：`self` 表示规则存在，但只覆盖自己的记录。 */
export type CapabilityScope = 'plan' | 'self';

/** 能力定义。 */
export interface CapabilityDef {
  id: CapabilityId;
  label: string;
  roles: readonly MemberRole[];
  scope: CapabilityScope;
  note: string;
}

const OWNER: readonly MemberRole[] = ['owner'];
const OWNER_ADMIN: readonly MemberRole[] = ['owner', 'admin'];
const ALL_MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'participant'];

const NOTES: Readonly<Record<Capability, string>> = {
  'itinerary:read': '含预算估算',
  'overview:read': '',
  'itinerary:write': '',
  'itinerary:export': '分享访客不可导出',
  'expense:create': '',
  'expense:update': '参与角色仅限自己付款的账单',
  'expense:delete': '参与角色仅限自己付款的账单',
  'expense:team_summary': '服务端裁剪字段',
  'expense:others_detail': '',
  'settlement:view': '',
  'settlement:self': '',
  'member:manage': '管理角色不含转移所有权',
  'share:manage': '',
  'plan:delete': '仅拥有者',
  'plan:transfer': '仅拥有者',
};

const LABELS: Readonly<Record<Capability, string>> = {
  'itinerary:read': '查看行程',
  'overview:read': '查看总览与提醒',
  'itinerary:write': '编辑 / 重新导入行程',
  'itinerary:export': '导出 HTML',
  'expense:create': '新增账单',
  'expense:update': '编辑账单',
  'expense:delete': '删除账单',
  'expense:team_summary': '查看团队总额 / 分类汇总',
  'expense:others_detail': '查看他人分摊明细',
  'settlement:view': '查看结算清单（全局）',
  'settlement:self': '查看自己的应付 / 已付 / 净额',
  'member:manage': '邀请 / 移除成员、改角色',
  'share:manage': '创建 / 撤销分享链接',
  'plan:delete': '删除整个计划',
  'plan:transfer': '转移所有权',
};

const ROLES: Readonly<Record<Capability, readonly MemberRole[]>> = {
  'itinerary:read': ALL_MEMBERS,
  'overview:read': ALL_MEMBERS,
  'itinerary:write': OWNER_ADMIN,
  'itinerary:export': ALL_MEMBERS,
  'expense:create': ALL_MEMBERS,
  'expense:update': ALL_MEMBERS,
  'expense:delete': ALL_MEMBERS,
  'expense:team_summary': OWNER_ADMIN,
  'expense:others_detail': OWNER_ADMIN,
  'settlement:view': OWNER_ADMIN,
  'settlement:self': ALL_MEMBERS,
  'member:manage': OWNER_ADMIN,
  'share:manage': OWNER_ADMIN,
  'plan:delete': OWNER,
  'plan:transfer': OWNER,
};

const SELF_SCOPED: ReadonlySet<Capability> = new Set<Capability>(['expense:update', 'expense:delete']);

/** 全部能力定义。 */
export const CAPABILITIES: readonly CapabilityDef[] = ALL_CAPABILITIES.map((id) => ({
  id,
  label: LABELS[id],
  roles: ROLES[id],
  scope: SELF_SCOPED.has(id) ? 'self' : 'plan',
  note: NOTES[id],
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
  if (!CAPABILITY_INDEX.has(id)) return false;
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
  owner: '拥有者 = 全部权限',
  admin: '管理 = 编辑行程 + 账单 + 成员',
  participant: '参与 = 看行程 + 记自己的账',
};
