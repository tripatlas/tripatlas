import type { ExpenseRecord, MemberRole, MemberView } from '../domain/types.js';
import { hasCapability, isSelfScopedCapability, type Capability } from '../permissions/index.js';

/**
 * 计划级可执行操作。
 *
 * 由 core 根据「空间绑定状态 + 账号到成员映射 + 角色 + 只读状态」统一计算，
 * UI 只消费 `PlanSummary.access` / `PlanOperatorAccess`，不得自行复制资格矩阵。
 * 服务端仍是最终守卫。
 */
export const PLAN_OPERATOR_ACTIONS = [
  'plan:read',
  'plan:update',
  'plan:delete',
  'plan:restore',
  'plan:transfer',
  'itinerary:read',
  'itinerary:write',
  'itinerary:delete',
  'member:read',
  'member:manage',
  'share:manage',
  'expense:read',
  'expense:create',
  'expense:update',
  'expense:delete',
  'attachment:read',
  'attachment:add',
  'attachment:remove',
] as const;

export type PlanOperatorAction = (typeof PLAN_OPERATOR_ACTIONS)[number];

/** 只读状态下仍允许的计划级操作。 */
export const PLAN_OPERATOR_READ_ACTIONS: readonly PlanOperatorAction[] = [
  'plan:read',
  'itinerary:read',
  'member:read',
  'expense:read',
  'attachment:read',
];

export type PlanOperatorBindingState = 'unbound' | 'bound';
export type PlanOperatorSource = 'local-owner' | 'bound-account' | 'none';

/**
 * 空间操作者绑定快照。
 *
 * - 未绑定：操作者为计划本地 owner 成员；`local-owner` 仅作 user_id / owner_user_id 占位。
 * - 绑定后：按 `memberIdByPlan` 将当前账号映射到计划内成员；未映射的计划不可见、不可写。
 */
export interface WorkspaceOperatorBinding {
  readonly state: PlanOperatorBindingState;
  readonly accountId?: string | null;
  readonly readOnly?: boolean;
  readonly memberIdByPlan?: Readonly<Record<string, string | null | undefined>>;
  /** 共享计划本地副本的计划 → 成员映射；命中的计划按绑定账号成员解析（即使本机自有库未绑定）。 */
  readonly sharedMemberIdByPlan?: Readonly<Record<string, string | null | undefined>>;
}

export type OperatorBindingProvider = () =>
  | WorkspaceOperatorBinding
  | Promise<WorkspaceOperatorBinding>;

/** 计划级操作者解析结果（计划摘要与写操作守卫共用）。 */
export interface PlanOperatorAccess {
  planId: string;
  bindingState: PlanOperatorBindingState;
  accountId: string | null;
  memberId: string | null;
  role: MemberRole | null;
  readOnly: boolean;
  source: PlanOperatorSource;
  canRead: boolean;
  actions: PlanOperatorAction[];
}

const UNBOUND_BINDING: WorkspaceOperatorBinding = { state: 'unbound', readOnly: false };

/** 读取并规整当前空间绑定快照；未注入 provider 时视为未绑定本地空间。 */
export async function loadWorkspaceOperatorBinding(
  provider?: OperatorBindingProvider,
): Promise<WorkspaceOperatorBinding> {
  if (!provider) return UNBOUND_BINDING;
  const binding = await provider();
  return {
    ...binding,
    state: binding.state === 'bound' ? 'bound' : 'unbound',
    readOnly: binding.readOnly === true,
  };
}

function actionsFor(
  role: MemberRole,
  bindingState: PlanOperatorBindingState,
  readOnly: boolean,
): PlanOperatorAction[] {
  const granted = new Set<PlanOperatorAction>(PLAN_OPERATOR_READ_ACTIONS);
  if (!readOnly) {
    // 计划资料编辑与服务端 PATCH /plans/:id 统一要求 itinerary:write（participant 只读）。
    if (hasCapability(role, 'itinerary:write')) {
      granted.add('plan:update');
    }
    if (hasCapability(role, 'plan:delete')) {
      granted.add('plan:delete');
      granted.add('plan:restore');
    }
    if (bindingState === 'unbound' && hasCapability(role, 'plan:transfer')) {
      granted.add('plan:transfer');
    }
    if (hasCapability(role, 'itinerary:write')) {
      granted.add('itinerary:write');
      // 显式切换 / 删除行程版本首版为在线独占；离线绑定空间不允许删除版本。
      if (bindingState === 'unbound') granted.add('itinerary:delete');
    }
    if (hasCapability(role, 'member:manage')) granted.add('member:manage');
    // 公开分享创建为服务端独占能力；在线共享计划同样按角色能力开放（离线时由能力档案隐藏入口）。
    if (hasCapability(role, 'share:manage')) granted.add('share:manage');
    if (hasCapability(role, 'expense:create')) {
      granted.add('expense:create');
      granted.add('attachment:add');
    }
    if (hasCapability(role, 'expense:update')) {
      granted.add('expense:update');
      granted.add('attachment:remove');
    }
    if (hasCapability(role, 'expense:delete')) granted.add('expense:delete');
  }
  return PLAN_OPERATOR_ACTIONS.filter((action) => granted.has(action));
}

function deniedAccess(
  planId: string,
  bindingState: PlanOperatorBindingState,
  accountId: string | null,
  readOnly: boolean,
): PlanOperatorAccess {
  return {
    planId,
    bindingState,
    accountId,
    memberId: null,
    role: null,
    readOnly,
    source: 'none',
    canRead: false,
    actions: [],
  };
}

/** 纯函数：按绑定快照与成员列表解析计划操作者。 */
export function resolvePlanOperatorForBinding(
  planId: string,
  members: readonly MemberView[],
  binding: WorkspaceOperatorBinding,
): PlanOperatorAccess {
  const bindingState: PlanOperatorBindingState = binding.state === 'bound' ? 'bound' : 'unbound';
  const readOnly = binding.readOnly === true;
  const accountId =
    typeof binding.accountId === 'string' && binding.accountId.trim().length > 0
      ? binding.accountId.trim()
      : null;
  const isSharedCopy =
    binding.sharedMemberIdByPlan !== undefined &&
    Object.prototype.hasOwnProperty.call(binding.sharedMemberIdByPlan, planId);
  const effectiveState: PlanOperatorBindingState = isSharedCopy ? 'bound' : bindingState;

  if (effectiveState === 'unbound') {
    const activeOwners = members.filter((member) => member.role === 'owner' && member.status === 'active');
    const owner =
      activeOwners.find((member) => member.userId === 'local-owner') ?? activeOwners[0];
    if (!owner) return deniedAccess(planId, effectiveState, accountId, readOnly);
    return {
      planId,
      bindingState: effectiveState,
      accountId,
      memberId: owner.id,
      role: owner.role,
      readOnly,
      source: 'local-owner',
      canRead: true,
      actions: actionsFor(owner.role, effectiveState, readOnly),
    };
  }

  if (!accountId) return deniedAccess(planId, effectiveState, accountId, readOnly);
  const mappedMemberId = isSharedCopy
    ? binding.sharedMemberIdByPlan?.[planId]
    : binding.memberIdByPlan?.[planId];
  if (typeof mappedMemberId !== 'string' || mappedMemberId.length === 0) {
    return deniedAccess(planId, effectiveState, accountId, readOnly);
  }
  const member = members.find(
    (item) => item.id === mappedMemberId && item.status === 'active',
  );
  if (!member) return deniedAccess(planId, effectiveState, accountId, readOnly);
  return {
    planId,
    bindingState: effectiveState,
    accountId,
    memberId: member.id,
    role: member.role,
    readOnly,
    source: 'bound-account',
    canRead: true,
    actions: actionsFor(member.role, effectiveState, readOnly),
  };
}

/** 读取绑定并解析计划操作者。 */
export async function resolvePlanOperator(
  planId: string,
  members: readonly MemberView[],
  provider?: OperatorBindingProvider,
): Promise<PlanOperatorAccess> {
  const binding = await loadWorkspaceOperatorBinding(provider);
  return resolvePlanOperatorForBinding(planId, members, binding);
}

/** 当前操作者是否可执行指定计划级操作。 */
export function planOperatorCan(access: PlanOperatorAccess, action: PlanOperatorAction): boolean {
  return access.canRead && access.actions.includes(action);
}

/** participant 只能看自己付款或参与的账单，即使自己的分摊份额为零。 */
export function planOperatorCanSeeExpense(
  access: PlanOperatorAccess,
  expense: Pick<ExpenseRecord, 'payer_id' | 'participants'>,
): boolean {
  const { canRead, role, memberId } = access;
  if (!canRead || !role) return false;
  if (role !== 'participant') return true;
  return !!memberId && (expense.payer_id === memberId || expense.participants.includes(memberId));
}

/** 受账单付款人归属约束的操作；`attachment:remove` 复用 `expense:update` 能力。 */
export type PlanOperatorExpenseAction = 'expense:update' | 'expense:delete' | 'attachment:remove';

/**
 * 当前操作者能否操作指定付款人的账单。
 *
 * `self` 作用域能力仅限制参与角色改删/处理自己付款的账单；owner/admin 不受付款人限制。
 */
export function planOperatorCanActOnExpense(
  access: PlanOperatorAccess,
  action: PlanOperatorExpenseAction,
  payerId: string | null | undefined,
): boolean {
  if (!planOperatorCan(access, action)) return false;
  const capability: Capability = action === 'expense:delete' ? 'expense:delete' : 'expense:update';
  if (!isSelfScopedCapability(capability) || access.role !== 'participant') return true;
  if (!access.memberId || !payerId) return false;
  return access.memberId === payerId;
}

/** 计划是否处于只读 / 不可访问状态（只读横幅等 UI 消费）。 */
export function isPlanOperatorReadOnly(access: PlanOperatorAccess): boolean {
  return !access.canRead || access.readOnly;
}
