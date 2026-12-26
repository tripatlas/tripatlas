/**
 * 同步寄存器写入授权的纯规则（Web / 移动 / 服务端共用）。
 * ---------------------------------------------------------------
 * 按寄存器路径映射到计划能力矩阵：计划内容/行程版本需要 itinerary:write，
 * 计划生命周期需要 plan:delete，成员管理需要 member:manage，账单与附件按
 * 创建/更新/删除与 participant 的「本人付款」归属判定。服务端命令层、同步
 * 冲突列表与共享 UI 都消费同一份规则，不在视图层复制授权矩阵。
 */
import type { MemberRole } from '../types/ledger.js';
import { hasCapability, isRoleHigherThan, type Capability } from '../permissions/index.js';

export type RegisterAuthorizationKind =
  | 'plan'
  | 'member'
  | 'itineraryVersion'
  | 'expense'
  | 'attachment';

export type RegisterAuthorizationReason =
  | 'invalid_register'
  | 'capability_denied'
  | 'expense_not_own'
  | 'owner_member_immutable'
  | 'owner_role_forbidden'
  | 'role_not_higher';

export interface RegisterAuthorizationDescriptor {
  kind: RegisterAuthorizationKind;
  entityId: string | null;
  field: string;
}

export interface RegisterAuthorizationProjection {
  readonly registers?: Readonly<
    Record<
      string,
      | {
          readonly status?: string;
          readonly value?: unknown;
          readonly candidates?: ReadonlyArray<{ readonly value?: unknown }>;
        }
      | undefined
    >
  >;
}

export interface RegisterAuthorizationInput {
  readonly role: MemberRole | null | undefined;
  readonly actorMemberId: string;
  readonly register: string;
  readonly value?: unknown;
  readonly projection?: RegisterAuthorizationProjection;
  readonly writes?: ReadonlyArray<{ register: string; value: unknown }>;
}

export interface RegisterAuthorizationResult {
  readonly allowed: boolean;
  readonly reason?: RegisterAuthorizationReason;
  readonly capability?: Capability;
  readonly role: MemberRole | null;
}

const PLAN_FIELDS = new Set([
  'title',
  'origin',
  'destinations',
  'dates',
  'travelers',
  'budget',
  'preferences',
  'accommodationStandard',
  'originCoords',
  'memberRoles',
  'notes',
  'lifecycle',
  'activeVersionId',
]);
const MEMBER_FIELDS = new Set(['profile', 'role', 'lifecycle']);
const VERSION_FIELDS = new Set(['content', 'lifecycle']);
const EXPENSE_FIELDS = new Set(['revision', 'lifecycle']);
const ATTACHMENT_FIELDS = new Set(['meta', 'lifecycle']);

function decodeSegment(raw: string): string {
  return raw.replace(/~[01]/g, (match) => (match === '~1' ? '/' : '~'));
}

/** 解析寄存器路径；非法路径返回 null，未知字段一律拒绝。 */
export function parseCoreRegisterPath(register: string): RegisterAuthorizationDescriptor | null {
  if (typeof register !== 'string' || register.length === 0) return null;
  const segments = register.split('/').map(decodeSegment);
  if (segments.length === 2 && segments[0] === 'plan' && PLAN_FIELDS.has(segments[1] ?? '')) {
    return { kind: 'plan', entityId: null, field: segments[1]! };
  }
  if (segments.length !== 3) return null;
  const [kind, entityId, field] = segments;
  if (!entityId || !field) return null;
  if (kind === 'member' && MEMBER_FIELDS.has(field)) {
    return { kind, entityId, field };
  }
  if (kind === 'itineraryVersion' && VERSION_FIELDS.has(field)) {
    return { kind, entityId, field };
  }
  if (kind === 'expense' && EXPENSE_FIELDS.has(field)) {
    return { kind, entityId, field };
  }
  if (kind === 'attachment' && ATTACHMENT_FIELDS.has(field)) {
    return { kind, entityId, field };
  }
  return null;
}

function resolvedValue(projection: RegisterAuthorizationProjection | undefined, register: string): unknown {
  const item = projection?.registers?.[register];
  return item?.status === 'resolved' ? item.value : undefined;
}

/**
 * 判断成员寄存器变更是否越级：操作者必须严格高于目标成员当前角色。
 * 目标角色处于冲突或未解析状态时保守拒绝非 owner；owner 可继续走冲突解决，
 * 其中写入 owner 角色仍由 `owner_role_forbidden` 拦截。
 */
export function memberRoleRestrictionReason(
  projection: RegisterAuthorizationProjection | undefined,
  memberId: string,
  actorRole: MemberRole | null | undefined,
): 'owner_member_immutable' | 'role_not_higher' | null {
  const item = projection?.registers?.[`member/${memberId}/role`];
  if (!item || item.status === 'absent') return null;
  if (item.status === 'resolved') {
    if (item.value === 'owner') return 'owner_member_immutable';
    if (typeof item.value !== 'string' || !isRoleHigherThan(actorRole, item.value)) {
      return 'role_not_higher';
    }
    return null;
  }
  if (actorRole === 'owner') return null;
  if (item.status === 'conflict' && Array.isArray(item.candidates) && item.candidates.length > 0) {
    const allLower = item.candidates.every(
      (candidate) => typeof candidate.value === 'string' && isRoleHigherThan(actorRole, candidate.value),
    );
    return allLower ? null : 'role_not_higher';
  }
  return 'role_not_higher';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function findAttachmentOwners(
  projection: RegisterAuthorizationProjection | undefined,
  writes: ReadonlyArray<{ register: string; value: unknown }>,
  attachmentId: string,
): string[] {
  const registers = projection?.registers ?? {};
  const owners = new Set<string>();
  const collect = (candidateValue: unknown): void => {
    const value = asRecord(candidateValue);
    if (!Array.isArray(value?.['attachmentIds']) || !value['attachmentIds'].includes(attachmentId)) return;
    const payerId = value['payerId'];
    owners.add(typeof payerId === 'string' ? payerId : '');
  };
  for (const [register, projected] of Object.entries(registers)) {
    const match = /^expense\/([^/]+)\/revision$/.exec(register);
    if (!match || !projected) continue;
    if (projected.status === 'resolved') {
      collect(projected.value);
    } else if (projected.status === 'conflict' && Array.isArray(projected.candidates)) {
      for (const candidate of projected.candidates) collect(candidate?.value);
    }
  }
  for (const write of writes) {
    const descriptor = parseCoreRegisterPath(write.register);
    if (descriptor?.kind !== 'expense' || descriptor.field !== 'revision') continue;
    collect(write.value);
  }
  return [...owners];
}

function capabilityFor(kind: RegisterAuthorizationKind, field: string): Capability {
  switch (kind) {
    case 'plan':
      return field === 'lifecycle' ? 'plan:delete' : 'itinerary:write';
    case 'member':
      return 'member:manage';
    case 'itineraryVersion':
      return 'itinerary:write';
    case 'attachment':
      return 'expense:update';
    case 'expense':
      return field === 'lifecycle' ? 'expense:delete' : 'expense:create';
  }
}

/**
 * 按寄存器静态推导角色是否具备写入/解决冲突的最低能力
 * （不含 participant 本人的账单归属校验）。
 */
export function roleCanWriteRegister(role: MemberRole | null | undefined, register: string): boolean {
  if (!role) return false;
  const descriptor = parseCoreRegisterPath(register);
  if (!descriptor) return false;
  if (descriptor.kind === 'expense' && descriptor.field === 'revision') {
    return hasCapability(role, 'expense:create') || hasCapability(role, 'expense:update');
  }
  return hasCapability(role, capabilityFor(descriptor.kind, descriptor.field));
}

/** 校验一次寄存器写入/冲突解决是否具备能力与归属权限（纯函数，不抛业务异常）。 */
export function authorizeRegisterWriteForRole(input: RegisterAuthorizationInput): RegisterAuthorizationResult {
  const role = input.role ?? null;
  const descriptor = parseCoreRegisterPath(input.register);
  if (!role) {
    return { allowed: false, reason: 'capability_denied', role: null };
  }
  if (!descriptor) {
    return { allowed: false, reason: 'invalid_register', role };
  }
  const { kind, field } = descriptor;
  if (kind === 'plan') {
    const capability: Capability = field === 'lifecycle' ? 'plan:delete' : 'itinerary:write';
    return hasCapability(role, capability)
      ? { allowed: true, capability, role }
      : { allowed: false, reason: 'capability_denied', capability, role };
  }
  if (kind === 'member') {
    const restriction = memberRoleRestrictionReason(input.projection, descriptor.entityId!, role);
    if (restriction === 'owner_member_immutable') {
      return { allowed: false, reason: 'owner_member_immutable', capability: 'member:manage', role };
    }
    if (field === 'role' && input.value === 'owner') {
      return { allowed: false, reason: 'owner_role_forbidden', capability: 'member:manage', role };
    }
    if (!hasCapability(role, 'member:manage')) {
      return { allowed: false, reason: 'capability_denied', capability: 'member:manage', role };
    }
    if (restriction === 'role_not_higher') {
      return { allowed: false, reason: 'role_not_higher', capability: 'member:manage', role };
    }
    return { allowed: true, capability: 'member:manage', role };
  }
  if (kind === 'itineraryVersion') {
    return hasCapability(role, 'itinerary:write')
      ? { allowed: true, capability: 'itinerary:write', role }
      : { allowed: false, reason: 'capability_denied', capability: 'itinerary:write', role };
  }
  if (kind === 'attachment') {
    if (!hasCapability(role, 'expense:update')) {
      return { allowed: false, reason: 'capability_denied', capability: 'expense:update', role };
    }
    if (role === 'participant') {
      const owners = findAttachmentOwners(input.projection, input.writes ?? [], descriptor.entityId!);
      if (owners.some((payerId) => payerId !== input.actorMemberId)) {
        return { allowed: false, reason: 'expense_not_own', capability: 'expense:update', role };
      }
    }
    return { allowed: true, capability: 'expense:update', role };
  }
  // expense
  const revisionEntry = input.projection?.registers?.[`expense/${descriptor.entityId}/revision`];
  const existingRecord = asRecord(resolvedValue(input.projection, `expense/${descriptor.entityId}/revision`));
  const hasExisting =
    existingRecord !== null || (revisionEntry !== undefined && revisionEntry.status !== 'absent');
  const capability: Capability =
    field === 'lifecycle' ? 'expense:delete' : hasExisting ? 'expense:update' : 'expense:create';
  const fallbackCapability: Capability = field === 'lifecycle' ? 'expense:delete' : 'expense:create';
  const allowedCapability = hasCapability(role, capability)
    ? capability
    : field === 'revision' && hasCapability(role, fallbackCapability)
      ? fallbackCapability
      : null;
  if (!allowedCapability) {
    return { allowed: false, reason: 'capability_denied', capability, role };
  }
  if (role === 'participant' && hasExisting) {
    const payers = new Set<string>();
    if (existingRecord && typeof existingRecord['payerId'] === 'string') {
      payers.add(existingRecord['payerId']);
    }
    if (revisionEntry?.status === 'conflict' && Array.isArray(revisionEntry.candidates)) {
      for (const candidate of revisionEntry.candidates) {
        const value = asRecord(candidate.value);
        if (value && typeof value['payerId'] === 'string') payers.add(value['payerId']);
      }
    }
    if (payers.size > 0 && !payers.has(input.actorMemberId)) {
      return { allowed: false, reason: 'expense_not_own', capability: allowedCapability, role };
    }
  }
  return { allowed: true, capability: allowedCapability, role };
}

/** 冲突列表只读判权：不提供写入值，仅依据投影判断当前成员能否解决。 */
export function canResolveRegisterAsRole(input: {
  role: MemberRole | null | undefined;
  actorMemberId: string;
  register: string;
  projection?: RegisterAuthorizationProjection;
}): RegisterAuthorizationResult {
  return authorizeRegisterWriteForRole({
    role: input.role,
    actorMemberId: input.actorMemberId,
    register: input.register,
    projection: input.projection,
  });
}

/** 把不可解决原因转成界面可读说明。 */
export function unresolvableReasonText(reason: RegisterAuthorizationReason | null | undefined): string {
  switch (reason) {
    case 'expense_not_own':
      return '这是其他成员付款的账单，需对应权限的成员处理';
    case 'capability_denied':
      return '当前角色无权处理此冲突，需对应权限的成员处理';
    case 'owner_member_immutable':
    case 'owner_role_forbidden':
      return '涉及拥有者角色迁移，需拥有者处理';
    case 'role_not_higher':
      return '涉及同级或更高角色成员，需更高角色成员处理';
    case 'invalid_register':
      return '无法识别该同步项，暂不能处理';
    default:
      return '当前角色无权处理此冲突，需对应权限的成员处理';
  }
}
