/**
 * 计划级能力矩阵（与平台级角色正交）。
 *
 * 服务端负责强制校验，Web 与移动端只使用同一张表做界面裁剪，
 * 避免三端各自维护一份角色到能力的映射后逐渐漂移。
 */
import type { MemberRole } from '../types/ledger.js';

/** 计划级角色（viewer 是分享访客的虚拟主体，不属于成员角色）。 */
export type PlanRole = MemberRole;

/** 计划内可授予的能力。 */
export type Capability =
  | 'itinerary:read'
  | 'overview:read'
  | 'itinerary:write'
  | 'itinerary:export'
  | 'expense:create'
  | 'expense:update'
  | 'expense:delete'
  | 'expense:team_summary'
  | 'expense:others_detail'
  | 'settlement:view'
  | 'settlement:self'
  | 'member:manage'
  | 'share:manage'
  | 'plan:delete'
  | 'plan:transfer';

/** 能力的中文说明（用于 403 响应、日志与界面文案）。 */
export const CAPABILITY_LABELS: Readonly<Record<Capability, string>> = {
  'itinerary:read': '查看行程',
  'overview:read': '查看总览与提醒',
  'itinerary:write': '编辑行程',
  'itinerary:export': '创建分享链接',
  'expense:create': '新增账单',
  'expense:update': '编辑账单',
  'expense:delete': '删除账单',
  'expense:team_summary': '查看团队总额与分类汇总',
  'expense:others_detail': '查看他人分摊明细',
  'settlement:view': '查看全局结算清单',
  'settlement:self': '查看自己的结算信息',
  'member:manage': '管理成员',
  'share:manage': '管理分享链接',
  'plan:delete': '删除计划',
  'plan:transfer': '转移所有权',
};

/** 能力作用域：`plan` 表示作用于整份计划，`self` 表示规则存在但只覆盖自己的记录（由业务层校验）。 */
export type CapabilityScope = 'plan' | 'self';

/** 能力的作用域说明（供界面与文档共用；实际权限仍由业务层校验）。 */
export const CAPABILITY_SCOPES: Readonly<Record<Capability, CapabilityScope>> = {
  'itinerary:read': 'plan',
  'overview:read': 'plan',
  'itinerary:write': 'plan',
  'itinerary:export': 'plan',
  'expense:create': 'plan',
  'expense:update': 'self',
  'expense:delete': 'self',
  'expense:team_summary': 'plan',
  'expense:others_detail': 'plan',
  'settlement:view': 'plan',
  'settlement:self': 'plan',
  'member:manage': 'plan',
  'share:manage': 'plan',
  'plan:delete': 'plan',
  'plan:transfer': 'plan',
};

/** 能力的展示备注（界面说明用，与权限判定无关）。 */
export const CAPABILITY_NOTES: Readonly<Record<Capability, string>> = {
  'itinerary:read': '含预算估算',
  'overview:read': '',
  'itinerary:write': '',
  'itinerary:export': '分享访客不可创建分享链接',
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

/** 全部能力的稳定顺序。 */
export const ALL_CAPABILITIES: readonly Capability[] = [
  'itinerary:read',
  'overview:read',
  'itinerary:write',
  'itinerary:export',
  'expense:create',
  'expense:update',
  'expense:delete',
  'expense:team_summary',
  'expense:others_detail',
  'settlement:view',
  'settlement:self',
  'member:manage',
  'share:manage',
  'plan:delete',
  'plan:transfer',
];

/** 角色到能力的映射。范围限定（例如只能改自己付款的账单）由业务层判断。 */
export const CAPABILITY_MATRIX: Readonly<Record<PlanRole, ReadonlySet<Capability>>> = {
  owner: new Set<Capability>(ALL_CAPABILITIES),
  admin: new Set<Capability>([
    'itinerary:read',
    'overview:read',
    'itinerary:write',
    'itinerary:export',
    'expense:create',
    'expense:update',
    'expense:delete',
    'expense:team_summary',
    'expense:others_detail',
    'settlement:view',
    'settlement:self',
    'member:manage',
    'share:manage',
  ]),
  participant: new Set<Capability>([
    'itinerary:read',
    'overview:read',
    'itinerary:export',
    'expense:create',
    'expense:update',
    'expense:delete',
    'settlement:self',
  ]),
};

/** 判断角色是否拥有某项能力。 */
export function hasCapability(role: PlanRole, capability: Capability): boolean {
  const matrix = (CAPABILITY_MATRIX as Readonly<Record<string, ReadonlySet<Capability>>>)[role];
  return matrix?.has(capability) ?? false;
}

/** 判断能力是否受 `self` 作用域限制（仅覆盖当前成员自己的记录，由业务层比较归属）。 */
export function isSelfScopedCapability(capability: Capability): boolean {
  return CAPABILITY_SCOPES[capability] === 'self';
}

/** 列出角色拥有的全部能力。 */
export function capabilitiesOf(role: PlanRole): Capability[] {
  const matrix = (CAPABILITY_MATRIX as Readonly<Record<string, ReadonlySet<Capability>>>)[role];
  return matrix ? ALL_CAPABILITIES.filter((capability) => matrix.has(capability)) : [];
}

/** 角色层级权重（用于判断谁能管理谁）。 */
export const ROLE_RANK: Readonly<Record<PlanRole, number>> = { owner: 3, admin: 2, participant: 1 };

/** 判断操作者角色是否严格高于目标角色；未知角色一律返回 false（fail-closed）。 */
export function isRoleHigherThan(
  actorRole: MemberRole | null | undefined,
  targetRole: string | null | undefined,
): boolean {
  if (typeof actorRole !== 'string' || typeof targetRole !== 'string') return false;
  const ranks = ROLE_RANK as Readonly<Record<string, number | undefined>>;
  const actorRank = ranks[actorRole];
  const targetRank = ranks[targetRole];
  return typeof actorRank === 'number' && typeof targetRank === 'number' && actorRank > targetRank;
}
