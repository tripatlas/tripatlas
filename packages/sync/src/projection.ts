/**
 * 服务端投影契约：从共享合并引擎的 `PlanProjection` **确定性派生**旧表投影列与读模型。
 *
 * 约束：
 * - 只读 `PlanProjection`（或已解析的派生字段），不触碰时间、随机数、平台 API；
 * - 同一操作日志在任意端得到同一投影列：`search_text`、`public_roster_json`、
 *   `owner_user_id`、`revision`、`projection_etag` 与管理员读模型字段；
 * - 冲突 / 缺失的寄存器按契约显式省略或使用占位，不擅自挑选候选值。
 */
import {
  canonicalJson,
  compareUtf8,
  sha256HexText,
  type CanonicalObject,
} from './canonical';
import {
  attachmentRegisterPath,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  memberRegisterPath,
  parseRegisterPath,
  type MemberLifecycleStatus,
  type MemberRole,
} from './registers';
import type {
  ActiveVersionStatus,
  PlanLifecycleStatus,
  PlanProjection,
  ProjectedRegister,
} from './merge';

export const PROJECTION_REVISION_DOMAIN = 'tripatlas.sync.projection-revision.v1\n';
export const PROJECTION_ETAG_DOMAIN = 'tripatlas.sync.projection-etag.v1\n';
export const SHARE_CACHE_TAG_DOMAIN = 'tripatlas.sync.share-cache-tag.v1\n';

/** 成员 profile 冲突时在公开花名册中的确定性占位。 */
export const PUBLIC_ROSTER_CONFLICT_PLACEHOLDER = '（冲突待解决）';
/** 成员 profile 缺失时在公开花名册中的确定性占位。 */
export const PUBLIC_ROSTER_MISSING_PLACEHOLDER = '（未命名成员）';

/* ── search_text ─────────────────────────────────────────── */

export interface PlanSearchTextFields {
  /** plan/title（对应旧列 name）。 */
  title?: string | null;
  /** plan/origin。 */
  origin?: string | null;
  /** plan/destinations。 */
  destinations?: readonly string[] | null;
  /** plan/notes。 */
  notes?: string | null;
}

function cleanSearchPart(value: unknown): string {
  return typeof value === 'string' ? value.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
}

/**
 * 计划搜索文本完整公式：
 * `[title, origin, ...destinations, notes]` 各段做 NFC + 连续空白折叠为单个空格 + 去首尾空白，
 * 丢弃空段，以单个 ASCII 空格连接后整体 `toLowerCase()`（与区域设置无关）。
 * 处于冲突或缺失状态的字段由调用方省略，不进入派生文本。
 */
export function derivePlanSearchText(fields: PlanSearchTextFields): string {
  const parts: string[] = [];
  const title = cleanSearchPart(fields.title);
  if (title) parts.push(title);
  const origin = cleanSearchPart(fields.origin);
  if (origin) parts.push(origin);
  if (Array.isArray(fields.destinations)) {
    for (const destination of fields.destinations) {
      const part = cleanSearchPart(destination);
      if (part) parts.push(part);
    }
  }
  const notes = cleanSearchPart(fields.notes);
  if (notes) parts.push(notes);
  return parts.join(' ').toLowerCase();
}

/* ── 成员派生字段：public_roster_json / owner_user_id ────── */

export interface ProjectedMemberInput {
  memberId: string;
  /** 已解析的显示名；冲突/缺失时为 null 或提供冲突标记。 */
  displayName: string | null;
  displayNameConflict?: boolean;
  /** 已解析的顺序；冲突/缺失时为 null。 */
  seq?: number | null;
  seqConflict?: boolean;
  role?: MemberRole | null;
  roleConflict?: boolean;
  status: 'active' | 'left' | 'conflict' | 'absent';
}

export interface PublicRosterEntry {
  display_name: string;
}

/** 按 memberId 字节序稳定排序成员（与 JSON 键序规则一致）。 */
export function compareMembersByMemberId(
  a: { memberId: string },
  b: { memberId: string },
): number {
  return compareUtf8(a.memberId, b.memberId);
}

/**
 * 公开花名册：仅包含生命周期明确为 `active` 的成员；按 `seq ASC, memberId ASC` 排序；
 * 显示名冲突使用固定占位、缺失使用固定占位。`left` / 生命周期冲突 / 缺失均不进入花名册。
 */
export function derivePublicRoster(members: readonly ProjectedMemberInput[]): PublicRosterEntry[] {
  const active = members.filter((member) => member.status === 'active');
  const sorted = [...active].sort((a, b) => {
    const aSeq = typeof a.seq === 'number' && Number.isSafeInteger(a.seq) && a.seq >= 0 && !a.seqConflict
      ? a.seq
      : Number.MAX_SAFE_INTEGER;
    const bSeq = typeof b.seq === 'number' && Number.isSafeInteger(b.seq) && b.seq >= 0 && !b.seqConflict
      ? b.seq
      : Number.MAX_SAFE_INTEGER;
    if (aSeq !== bSeq) return aSeq - bSeq;
    return compareUtf8(a.memberId, b.memberId);
  });
  return sorted.map((member) => {
    let displayName: string;
    if (member.displayNameConflict) displayName = PUBLIC_ROSTER_CONFLICT_PLACEHOLDER;
    else if (typeof member.displayName === 'string' && member.displayName.length > 0) displayName = member.displayName;
    else displayName = PUBLIC_ROSTER_MISSING_PLACEHOLDER;
    return { display_name: displayName };
  });
}

/** 公开花名册的稳定 JSON 文本（固定键序、固定成员顺序）。 */
export function derivePublicRosterJson(members: readonly ProjectedMemberInput[]): string {
  return JSON.stringify(derivePublicRoster(members));
}

/**
 * `plans.owner_user_id` 派生：必须恰好存在一个 `role = owner` 且生命周期 `active` 的成员，
 * 并且该成员在账号链接表中存在非空 `userId`；否则返回 `null`（由调用方拒绝或走资格校验，不猜测）。
 */
export function deriveOwnerUserId(
  members: readonly ProjectedMemberInput[],
  accountLinks: Readonly<Record<string, string | null | undefined>> = {},
): string | null {
  const activeOwners = members.filter(
    (member) => member.status === 'active' && !member.roleConflict && member.role === 'owner',
  );
  if (activeOwners.length !== 1) return null;
  const owner = activeOwners[0];
  if (!owner) return null;
  const linked = accountLinks[owner.memberId];
  return typeof linked === 'string' && linked.trim().length > 0 ? linked : null;
}

/* ── 从 PlanProjection 收集成员 ─────────────────────────── */

/** 从投影寄存器解析出的成员摘要（字段级状态显式记录）。 */
export interface ProjectedPlanMember extends ProjectedMemberInput {
  roleConflict: boolean;
  seqConflict: boolean;
  displayNameConflict: boolean;
}

export function collectProjectedMembers(projection: PlanProjection): ProjectedPlanMember[] {
  const collected = new Map<string, {
    displayName: string | null;
    displayNameConflict: boolean;
    seq: number | null;
    seqConflict: boolean;
    role: MemberRole | null;
    roleConflict: boolean;
    status: ProjectedMemberInput['status'];
  }>();

  const ensure = (memberId: string) => {
    let item = collected.get(memberId);
    if (!item) {
      item = {
        displayName: null,
        displayNameConflict: false,
        seq: null,
        seqConflict: false,
        role: null,
        roleConflict: false,
        status: 'absent',
      };
      collected.set(memberId, item);
    }
    return item;
  };

  for (const path of Object.keys(projection.registers)) {
    let parsed: ReturnType<typeof parseRegisterPath>;
    try {
      parsed = parseRegisterPath(path);
    } catch {
      continue;
    }
    if (parsed.kind !== 'member') continue;
    const register = projection.registers[path];
    if (!register) continue;
    const member = ensure(parsed.entityId);
    if (parsed.field === 'profile') {
      if (register.status === 'conflict') {
        member.displayNameConflict = true;
        member.seqConflict = true;
      } else if (register.status === 'resolved') {
        const value = register.value;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const displayName = value['displayName'];
          const seq = value['seq'];
          member.displayName = typeof displayName === 'string' ? displayName : null;
          member.seq = typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : null;
        }
      }
    } else if (parsed.field === 'role') {
      if (register.status === 'conflict') {
        member.roleConflict = true;
      } else if (register.status === 'resolved') {
        const value = register.value;
        if (value === 'owner' || value === 'admin' || value === 'participant') member.role = value;
      }
    } else if (parsed.field === 'lifecycle') {
      if (register.status === 'conflict') {
        member.status = 'conflict';
      } else if (register.status === 'resolved') {
        const value = register.value;
        const status = value && typeof value === 'object' && !Array.isArray(value) ? value['status'] : undefined;
        if (status === 'active' || status === 'left') {
          member.status = status as MemberLifecycleStatus;
        }
      }
    }
  }

  return [...collected.entries()]
    .map(([memberId, item]) => ({ memberId, ...item }))
    .sort(compareMembersByMemberId);
}

/* ── 确定性 revision / etag ─────────────────────────────── */

function projectionCanonicalSnapshot(projection: PlanProjection): CanonicalObject {
  const registerPaths = Object.keys(projection.registers).sort(compareUtf8);
  const registers = registerPaths.map((registerPath) => {
    const register: ProjectedRegister | undefined = projection.registers[registerPath];
    const candidates = [...(register?.candidates ?? [])]
      .sort((a, b) => compareUtf8(a.opId, b.opId))
      .map((candidate) => ({ opId: candidate.opId, valueHash: candidate.valueHash }));
    return {
      register: registerPath,
      status: register?.status ?? 'absent',
      valueHash: register?.status === 'resolved' ? (register.valueHash ?? null) : null,
      candidates,
    };
  });
  return {
    planId: projection.planId,
    lifecycle: projection.lifecycle,
    deleted: projection.deleted,
    activeVersionId: projection.activeVersionId,
    activeVersionStatus: projection.activeVersionStatus,
    registers,
  };
}

/** 确定性投影 etag：`sha256:<hex>`，投影内容或候选集合变化即变化。 */
export function derivePlanProjectionEtag(projection: PlanProjection): string {
  const hex = sha256HexText(PROJECTION_ETAG_DOMAIN + canonicalJson(projectionCanonicalSnapshot(projection)));
  return `sha256:${hex}`;
}

/**
 * 确定性整数 `revision`：取域分隔哈希前 13 位十六进制（52 位，安全整数范围内）。
 * 同一投影永远得到同一 revision；任意寄存器值 / 冲突候选 / 生效指针变化都会改变它。
 */
export function deriveProjectionRevision(projection: PlanProjection): number {
  const hex = sha256HexText(PROJECTION_REVISION_DOMAIN + canonicalJson(projectionCanonicalSnapshot(projection)));
  return Number.parseInt(hex.slice(0, 13), 16);
}

/* ── PlanProjection → 旧表投影列 ────────────────────────── */

export interface PlanProjectionColumns {
  name: string | null;
  origin: string | null;
  destinations: string[];
  destinations_json: string;
  start_date: string | null;
  end_date: string | null;
  headcount: number | null;
  budget_low_cents: number | null;
  budget_high_cents: number | null;
  roles: string[];
  roles_json: string;
  preferences_json: string;
  accommodation_standard: string | null;
  origin_coords_json: string | null;
  notes: string | null;
  active_version_id: string | null;
  active_version_status: ActiveVersionStatus;
  lifecycle: PlanLifecycleStatus;
  status: 'active' | 'archived';
  deleted_at: string | null;
  owner_user_id: string | null;
  public_roster_json: string;
  search_text: string;
  revision: number;
  projection_etag: string;
  member_count: number;
}

export interface DerivePlanProjectionColumnsOptions {
  /** 成员账号链接：memberId → userId（服务端账号链接表，不进入同步寄存器）。 */
  accountLinks?: Readonly<Record<string, string | null | undefined>>;
}

function resolvedPlanRegister(projection: PlanProjection, field: string): ProjectedRegister | undefined {
  const register = projection.registers[`plan/${field}`];
  return register && register.status === 'resolved' ? register : undefined;
}

function stringField(projection: PlanProjection, field: string): string | null {
  const value = resolvedPlanRegister(projection, field)?.value;
  return typeof value === 'string' ? value : null;
}

function nullableStringField(projection: PlanProjection, field: string): string | null {
  const register = resolvedPlanRegister(projection, field);
  if (!register) return null;
  return typeof register.value === 'string' ? register.value : null;
}

function destinationsField(projection: PlanProjection): string[] {
  const value = resolvedPlanRegister(projection, 'destinations')?.value;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function yuanToCents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  const cents = value * 100;
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * 从共享合并引擎投影派生服务端 `plans` 表投影列。
 * 字段状态：寄存器缺失 → 空值 / 空数组；寄存器冲突 → 该字段不参与派生（null / 空 / 省略搜索词）。
 */
export function derivePlanProjectionColumns(
  projection: PlanProjection,
  options: DerivePlanProjectionColumnsOptions = {},
): PlanProjectionColumns {
  const name = stringField(projection, 'title');
  const origin = nullableStringField(projection, 'origin');
  const destinations = destinationsField(projection);
  const notes = nullableStringField(projection, 'notes');
  const accommodation = nullableStringField(projection, 'accommodationStandard');
  const originCoordsValue = resolvedPlanRegister(projection, 'originCoords')?.value;
  const originCoordsJson =
    originCoordsValue && typeof originCoordsValue === 'object' && !Array.isArray(originCoordsValue)
      ? canonicalJson(originCoordsValue)
      : null;

  const datesValue = resolvedPlanRegister(projection, 'dates')?.value;
  const dates = datesValue && typeof datesValue === 'object' && !Array.isArray(datesValue) ? datesValue : undefined;
  const startDate = typeof dates?.['from'] === 'string' ? dates['from'] : null;
  const endDate = typeof dates?.['to'] === 'string' ? dates['to'] : null;

  const travelersValue = resolvedPlanRegister(projection, 'travelers')?.value;
  const headcount = typeof travelersValue === 'number' && Number.isSafeInteger(travelersValue) && travelersValue >= 0
    ? travelersValue
    : null;

  const budgetValue = resolvedPlanRegister(projection, 'budget')?.value;
  const budget = budgetValue && typeof budgetValue === 'object' && !Array.isArray(budgetValue) ? budgetValue : undefined;
  const budgetLow = yuanToCents(budget?.['minYuan']);
  const budgetHigh = yuanToCents(budget?.['maxYuan']);

  const rolesValue = resolvedPlanRegister(projection, 'memberRoles')?.value;
  const roles = Array.isArray(rolesValue)
    ? rolesValue.filter((item): item is string => typeof item === 'string')
    : [];

  const preferencesValue = resolvedPlanRegister(projection, 'preferences')?.value;
  const preferences = preferencesValue && typeof preferencesValue === 'object' && !Array.isArray(preferencesValue)
    ? preferencesValue
    : {};
  const preferencesJson = canonicalJson(preferences);

  const lifecycleRegister = resolvedPlanRegister(projection, 'lifecycle');
  const lifecycleValue = lifecycleRegister?.value;
  const lifecycleObject = lifecycleValue && typeof lifecycleValue === 'object' && !Array.isArray(lifecycleValue)
    ? lifecycleValue
    : undefined;
  const deleted = projection.lifecycle === 'deleted' || lifecycleObject?.['deleted'] === true;
  const deletedAtRaw = lifecycleObject?.['deletedAt'];
  const deletedAt = deleted && typeof deletedAtRaw === 'string' ? deletedAtRaw : null;

  const members: ProjectedMemberInput[] = collectProjectedMembers(projection).map((member) => ({
    memberId: member.memberId,
    displayName: member.displayName,
    displayNameConflict: member.displayNameConflict,
    seq: member.seq,
    seqConflict: member.seqConflict,
    role: member.role,
    roleConflict: member.roleConflict,
    status: member.status,
  }));
  const activeMembers = members.filter((member) => member.status === 'active');

  return {
    name,
    origin,
    destinations,
    destinations_json: JSON.stringify(destinations),
    start_date: startDate,
    end_date: endDate,
    headcount,
    budget_low_cents: budgetLow,
    budget_high_cents: budgetHigh,
    roles,
    roles_json: JSON.stringify(roles),
    preferences_json: preferencesJson,
    accommodation_standard: accommodation,
    origin_coords_json: originCoordsJson,
    notes,
    active_version_id: projection.activeVersionId,
    active_version_status: projection.activeVersionStatus,
    lifecycle: projection.lifecycle,
    status: deleted ? 'archived' : 'active',
    deleted_at: deletedAt,
    owner_user_id: deriveOwnerUserId(members, options.accountLinks ?? {}),
    public_roster_json: derivePublicRosterJson(members),
    search_text: derivePlanSearchText({ title: name, origin, destinations, notes }),
    revision: deriveProjectionRevision(projection),
    projection_etag: derivePlanProjectionEtag(projection),
    member_count: activeMembers.length,
  };
}

/* ── 分享缓存指纹 ───────────────────────────────────────── */

export interface ShareCacheTagInput {
  planRevision: number;
  name: string | null;
  subtitle?: string | null;
  origin?: string | null;
  destinationsJson?: string;
  headcount?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  days?: number | null;
  publicRosterJson?: string;
  deletedAt?: string | null;
  itineraryVersionId?: string | null;
  itineraryFingerprint?: string | null;
}

/**
 * 分享页缓存标签：哈希计划全部公开字段 + 花名册 + 计划 revision + 当前/冻结行程版本 ID。
 * 计划资料、成员花名册或生效版本任一变化都会生成新键，缓存自然失效；不再只按版本 ID。
 */
export function computePlanShareCacheTag(input: ShareCacheTagInput): string {
  const payload = {
    planRevision: input.planRevision,
    name: input.name ?? null,
    subtitle: input.subtitle ?? null,
    origin: input.origin ?? null,
    destinationsJson: input.destinationsJson ?? '[]',
    headcount: input.headcount ?? null,
    startDate: input.startDate ?? null,
    endDate: input.endDate ?? null,
    days: input.days ?? null,
    publicRosterJson: input.publicRosterJson ?? '[]',
    deletedAt: input.deletedAt ?? null,
    itineraryVersionId: input.itineraryVersionId ?? null,
    itineraryFingerprint: input.itineraryFingerprint ?? null,
  };
  return sha256HexText(SHARE_CACHE_TAG_DOMAIN + canonicalJson(payload));
}

/* ── 管理员读模型 ───────────────────────────────────────── */

export interface AdminPlanProjectionReadModel {
  plan_id: string;
  name: string | null;
  origin: string | null;
  destinations: string[];
  start_date: string | null;
  end_date: string | null;
  owner_user_id: string | null;
  lifecycle: PlanLifecycleStatus;
  status: 'active' | 'archived';
  deleted: boolean;
  active_version_id: string | null;
  active_version_status: ActiveVersionStatus;
  member_count: number;
  itinerary_version_count: number;
  has_expenses: boolean;
  revision: number;
  projection_etag: string;
}

/**
 * 管理员计划读模型（只从投影派生摘要字段；`created_at` / `updated_at` 等由服务端元数据补充）。
 * - `member_count`：生命周期 resolved 为 active 的成员数；
 * - `itinerary_version_count`：内容寄存器存在且未明确软删除的版本数（含内容冲突版本，仍可见）；
 * - `has_expenses`：存在未软删除且修订寄存器 resolved 的账单。
 */
export function deriveAdminPlanReadModel(
  projection: PlanProjection,
  options: DerivePlanProjectionColumnsOptions = {},
): AdminPlanProjectionReadModel {
  const columns = derivePlanProjectionColumns(projection, options);
  const versionIds = new Set<string>();
  const expenseIds = new Map<string, { hasResolvedRevision: boolean; deleted: boolean }>();

  for (const path of Object.keys(projection.registers)) {
    let parsed: ReturnType<typeof parseRegisterPath>;
    try {
      parsed = parseRegisterPath(path);
    } catch {
      continue;
    }
    const register = projection.registers[path];
    if (!register) continue;
    if (parsed.kind === 'itineraryVersion') {
      if (parsed.field === 'content' && register.status !== 'absent') {
        const lifecyclePath = itineraryVersionRegisterPath(parsed.entityId, 'lifecycle');
        const lifecycle = projection.registers[lifecyclePath];
        const deletedValue = lifecycle?.status === 'resolved' ? lifecycle.value : undefined;
        const deleted = Boolean(
          deletedValue && typeof deletedValue === 'object' && !Array.isArray(deletedValue) && deletedValue['deleted'] === true,
        );
        if (!deleted) versionIds.add(parsed.entityId);
      }
    } else if (parsed.kind === 'expense') {
      const entry = expenseIds.get(parsed.entityId) ?? { hasResolvedRevision: false, deleted: false };
      if (parsed.field === 'revision' && register.status === 'resolved') entry.hasResolvedRevision = true;
      if (parsed.field === 'lifecycle' && register.status === 'resolved') {
        const value = register.value;
        entry.deleted = Boolean(
          value && typeof value === 'object' && !Array.isArray(value) && value['deleted'] === true,
        );
      }
      expenseIds.set(parsed.entityId, entry);
    }
  }

  const hasExpenses = [...expenseIds.values()].some((entry) => entry.hasResolvedRevision && !entry.deleted);

  return {
    plan_id: projection.planId,
    name: columns.name,
    origin: columns.origin,
    destinations: columns.destinations,
    start_date: columns.start_date,
    end_date: columns.end_date,
    owner_user_id: columns.owner_user_id,
    lifecycle: projection.lifecycle,
    status: columns.status,
    deleted: projection.deleted,
    active_version_id: columns.active_version_id,
    active_version_status: columns.active_version_status,
    member_count: columns.member_count,
    itinerary_version_count: versionIds.size,
    has_expenses: hasExpenses,
    revision: columns.revision,
    projection_etag: columns.projection_etag,
  };
}

/* ── 账单附件投影 receipts_json ─────────────────────────── */

/**
 * `expenses.receipts_json` 派生：读取账单修订的 `attachmentIds`，过滤掉元数据未解析（冲突/缺失）
 * 或生命周期明确为墓碑的附件，保留修订内原始顺序。
 */
export function deriveExpenseAttachmentIds(projection: PlanProjection, expenseId: string): string[] {
  const revisionRegister = projection.registers[expenseRegisterPath(expenseId, 'revision')];
  if (!revisionRegister || revisionRegister.status !== 'resolved') return [];
  const revision = revisionRegister.value;
  if (!revision || typeof revision !== 'object' || Array.isArray(revision)) return [];
  const attachmentIds = revision['attachmentIds'];
  if (!Array.isArray(attachmentIds)) return [];

  const result: string[] = [];
  for (const item of attachmentIds) {
    if (typeof item !== 'string' || item.length === 0) continue;
    const metaPath = attachmentRegisterPath(item, 'meta');
    const lifecyclePath = attachmentRegisterPath(item, 'lifecycle');
    const meta = projection.registers[metaPath];
    if (!meta || meta.status !== 'resolved') continue;
    const lifecycle = projection.registers[lifecyclePath];
    if (lifecycle?.status === 'conflict') continue;
    if (lifecycle?.status === 'resolved') {
      const value = lifecycle.value;
      if (value && typeof value === 'object' && !Array.isArray(value) && value['deleted'] === true) continue;
    }
    result.push(item);
  }
  return result;
}

/** 避免误用未使用的寄存器路径辅助（保持与寄存器路径文法一致的显式导出）。 */
export const PROJECTION_PATHS = {
  member: memberRegisterPath,
  itineraryVersion: itineraryVersionRegisterPath,
  expense: expenseRegisterPath,
  attachment: attachmentRegisterPath,
} as const;
