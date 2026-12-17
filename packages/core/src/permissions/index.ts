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
  'itinerary:export': '导出 HTML',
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
  return CAPABILITY_MATRIX[role].has(capability);
}

/** 列出角色拥有的全部能力。 */
export function capabilitiesOf(role: PlanRole): Capability[] {
  return ALL_CAPABILITIES.filter((capability) => CAPABILITY_MATRIX[role].has(capability));
}

/** 角色层级权重（用于判断谁能管理谁）。 */
export const ROLE_RANK: Readonly<Record<PlanRole, number>> = { owner: 3, admin: 2, participant: 1 };
