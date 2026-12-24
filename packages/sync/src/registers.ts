/**
 * 规范寄存器路径与值校验。
 *
 * 路径语法：`/` 分隔的非空段，段内采用 JSON Pointer 风格转义（`~` → `~0`，`/` → `~1`），
 * 整条路径与解码后的段均须为 NFC。路径布局固定为以下五类：
 *
 * - `plan/<field>`
 * - `member/<id>/{profile|role|lifecycle}`
 * - `itineraryVersion/<id>/{content|lifecycle}`
 * - `expense/<id>/{revision|lifecycle}`
 * - `attachment/<id>/{meta|lifecycle}`
 *
 * 服务端派生的冗余字段（owner_user_id、账号关联/联系方式、整数 revision、
 * receipts_json、search_text、public_roster_json、numeric version_no）
 * 不是寄存器，出现即按未知路径拒绝。
 */

import {
  CanonicalError,
  canonicalizeValue,
  hashCanonicalValue,
  type CanonicalObject,
  type CanonicalValue,
} from './canonical';
import { SYNC_ERROR_CODES, SyncKernelError } from './errors';

/* ── 枚举与字段清单 ─────────────────────────────────────── */

export const MEMBER_ROLES = ['owner', 'admin', 'participant'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const MEMBER_LIFECYCLE_STATUSES = ['active', 'left'] as const;
export type MemberLifecycleStatus = (typeof MEMBER_LIFECYCLE_STATUSES)[number];

export const ITINERARY_VERSION_SOURCES = ['manual', 'import', 'ai', 'restore'] as const;
export type ItineraryVersionSource = (typeof ITINERARY_VERSION_SOURCES)[number];

export const ITINERARY_IMPORT_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type ItineraryImportLevel = (typeof ITINERARY_IMPORT_LEVELS)[number];

export const ITINERARY_ARCHIVE_KINDS = ['named', 'auto'] as const;
export type ItineraryArchiveKind = (typeof ITINERARY_ARCHIVE_KINDS)[number];

export const ITINERARY_ARCHIVE_TRIGGERS = [
  'draft_apply',
  'archive_restore',
  'import_overwrite',
  'ai_direct_write',
  'mcp_direct_write',
] as const;
export type ItineraryArchiveTrigger = (typeof ITINERARY_ARCHIVE_TRIGGERS)[number];

/** 与 `@tripatlas/core` 的 `COST_CATEGORIES` 保持一致。 */
export const EXPENSE_CATEGORIES = [
  '城际交通',
  '住宿',
  '当地交通',
  '门票',
  '餐饮',
  '购物',
  '娱乐',
  '其他',
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

/** 与 `@tripatlas/core` 的 `PAYMENT_METHODS` 保持一致。 */
export const PAYMENT_METHODS = [
  '未指定',
  '现金',
  '微信',
  '支付宝',
  '银行卡',
  '信用卡',
  '平台代付',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const SPLIT_MODES = ['equal', 'by_amount', 'by_ratio', 'exclude_all'] as const;
export type SplitMode = (typeof SPLIT_MODES)[number];

export const UNIT_BASES = ['per_person', 'per_group', 'per_item'] as const;
export type UnitBasis = (typeof UNIT_BASES)[number];

export const PLAN_REGISTER_FIELDS = [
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
] as const;
export type PlanRegisterField = (typeof PLAN_REGISTER_FIELDS)[number];

export const MEMBER_REGISTER_FIELDS = ['profile', 'role', 'lifecycle'] as const;
export type MemberRegisterField = (typeof MEMBER_REGISTER_FIELDS)[number];

export const ITINERARY_VERSION_REGISTER_FIELDS = ['content', 'lifecycle'] as const;
export type ItineraryVersionRegisterField = (typeof ITINERARY_VERSION_REGISTER_FIELDS)[number];

export const EXPENSE_REGISTER_FIELDS = ['revision', 'lifecycle'] as const;
export type ExpenseRegisterField = (typeof EXPENSE_REGISTER_FIELDS)[number];

export const ATTACHMENT_REGISTER_FIELDS = ['meta', 'lifecycle'] as const;
export type AttachmentRegisterField = (typeof ATTACHMENT_REGISTER_FIELDS)[number];

/* ── 值类型 ─────────────────────────────────────────────── */

export type PlanDates = { from: string | null; to: string | null };
export type PlanBudget = { minYuan: number | null; maxYuan: number | null };

export type LifecycleValue = { deleted: boolean; deletedAt: string | null };

export type MemberProfileValue = { displayName: string; seq: number };
export type MemberLifecycleValue = { status: MemberLifecycleStatus };

export type ItineraryVersionKind = 'version' | 'snapshot';

export type ItineraryVersionContentValue = {
  /** 行种类；缺省视为编号版本，快照不占版本号。 */
  kind?: ItineraryVersionKind;
  /** 派生来源编号版本 ID；快照指向其基线版本。 */
  derivedFromVersionId?: string | null;
  title: string;
  dayCount: number;
  data: CanonicalObject;
  phases: CanonicalObject[];
  fingerprint: string;
  contractVersion: string;
  rendererVersion: string;
  source: ItineraryVersionSource;
  importLevel: ItineraryImportLevel;
  importReport?: CanonicalValue;
  archiveKind?: ItineraryArchiveKind;
  archiveName?: string;
  archiveTrigger?: ItineraryArchiveTrigger;
  note: string | null;
  createdByMemberId: string | null;
};

export type ExpenseRevisionValue = {
  occurredOn: string;
  phaseId: string | null;
  phaseAuto: boolean;
  category: ExpenseCategory;
  paymentMethod: PaymentMethod;
  payerId: string;
  amountCents: number;
  amountCnyCents: number;
  currency: string;
  fxRate: string | null;
  unitBasis: UnitBasis;
  unitPriceCents: number | null;
  quantity: string | null;
  splitMode: SplitMode;
  participants: string[];
  shares: Record<string, number>;
  note: string | null;
  attachmentIds: string[];
  relatedExpenseId: string | null;
  budgetItemId: string | null;
  nodeKey: string | null;
  createdAt: string;
};

export type AttachmentMetaValue = {
  fileName: string;
  mimeType: string;
  byteSize: number;
  sha256: string;
  createdAt: string;
};

/* ── 路径语法 ────────────────────────────────────────────── */

function invalidPath(message: string, details: Record<string, unknown> = {}): SyncKernelError {
  return new SyncKernelError(SYNC_ERROR_CODES.INVALID_REGISTER_PATH, message, details);
}

function invalidValue(message: string, register?: string): SyncKernelError {
  return new SyncKernelError(
    SYNC_ERROR_CODES.INVALID_REGISTER_VALUE,
    message,
    register === undefined ? {} : { register },
  );
}

function isWellFormedNfc(text: string): boolean {
  if (text.length === 0) return false;
  if (text !== text.normalize('NFC')) return false;
  // 拒绝孤立代理项（normalize 不会修复它们）。
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** 转义单个已解码路径段。 */
export function escapePathSegment(segment: string): string {
  if (typeof segment !== 'string' || !isWellFormedNfc(segment)) {
    throw invalidPath('路径段必须是非空 NFC 字符串');
  }
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** 反转义单个路径段；非法转义序列抛出 `INVALID_REGISTER_PATH`。 */
export function unescapePathSegment(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw invalidPath('路径段不能为空');
  }
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '~') {
      const next = raw[i + 1];
      if (next === '0') out += '~';
      else if (next === '1') out += '/';
      else throw invalidPath('路径段包含非法转义序列');
      i += 1;
    } else if (ch === '/') {
      throw invalidPath('单个路径段不能包含未转义的斜杠');
    } else {
      out += ch ?? '';
    }
  }
  if (out.length === 0 || !isWellFormedNfc(out)) {
    throw invalidPath('解码后的路径段必须是非空 NFC 字符串');
  }
  return out;
}

/** 解析路径为解码后的段数组。 */
export function parsePath(path: string): string[] {
  if (typeof path !== 'string' || path.length === 0 || path !== path.normalize('NFC')) {
    throw invalidPath('路径必须是非空 NFC 字符串');
  }
  if (isPathNfcSafe(path) === false) {
    throw invalidPath('路径不能包含孤立代理项');
  }
  const rawSegments = path.split('/');
  if (rawSegments.some((segment) => segment.length === 0)) {
    throw invalidPath('路径段不能为空');
  }
  return rawSegments.map((segment) => unescapePathSegment(segment));
}

function isPathNfcSafe(path: string): boolean {
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < path.length ? path.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** 将解码后的段数组编码为规范路径。 */
export function unparsePath(segments: readonly string[]): string {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw invalidPath('路径至少需要一个段');
  }
  const path = segments.map((segment) => escapePathSegment(segment)).join('/');
  if (path !== path.normalize('NFC')) throw invalidPath('路径必须是 NFC');
  return path;
}

/* ── 描述符与建造器 ──────────────────────────────────────── */

export type RegisterKind = 'plan' | 'member' | 'itineraryVersion' | 'expense' | 'attachment';

export type RegisterDescriptor =
  | { kind: 'plan'; field: PlanRegisterField; path: string }
  | { kind: 'member'; entityId: string; field: MemberRegisterField; path: string }
  | { kind: 'itineraryVersion'; entityId: string; field: ItineraryVersionRegisterField; path: string }
  | { kind: 'expense'; entityId: string; field: ExpenseRegisterField; path: string }
  | { kind: 'attachment'; entityId: string; field: AttachmentRegisterField; path: string };

function isMemberOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

export function planRegisterPath(field: PlanRegisterField): string {
  if (!isMemberOf(PLAN_REGISTER_FIELDS, field)) {
    throw invalidPath(`未知计划寄存器字段：${String(field)}`);
  }
  return `plan/${field}`;
}

export function memberRegisterPath(memberId: string, field: MemberRegisterField): string {
  if (!isMemberOf(MEMBER_REGISTER_FIELDS, field)) {
    throw invalidPath(`未知成员寄存器字段：${String(field)}`);
  }
  return unparsePath(['member', memberId, field]);
}

export function itineraryVersionRegisterPath(
  versionId: string,
  field: ItineraryVersionRegisterField,
): string {
  if (!isMemberOf(ITINERARY_VERSION_REGISTER_FIELDS, field)) {
    throw invalidPath(`未知行程版本寄存器字段：${String(field)}`);
  }
  return unparsePath(['itineraryVersion', versionId, field]);
}

export function expenseRegisterPath(expenseId: string, field: ExpenseRegisterField): string {
  if (!isMemberOf(EXPENSE_REGISTER_FIELDS, field)) {
    throw invalidPath(`未知账单寄存器字段：${String(field)}`);
  }
  return unparsePath(['expense', expenseId, field]);
}

export function attachmentRegisterPath(attachmentId: string, field: AttachmentRegisterField): string {
  if (!isMemberOf(ATTACHMENT_REGISTER_FIELDS, field)) {
    throw invalidPath(`未知附件寄存器字段：${String(field)}`);
  }
  return unparsePath(['attachment', attachmentId, field]);
}

/** 解析并分类寄存器路径；未知布局或未知字段抛出 `INVALID_REGISTER_PATH`。 */
export function parseRegisterPath(path: string): RegisterDescriptor {
  const segments = parsePath(path);
  const [kind, second, third] = segments;

  if (kind === 'plan') {
    if (segments.length !== 2 || !isMemberOf(PLAN_REGISTER_FIELDS, second)) {
      throw invalidPath('未知计划寄存器路径', { path });
    }
    return { kind: 'plan', field: second, path };
  }

  if (kind === 'member') {
    if (segments.length !== 3 || second === undefined || !isMemberOf(MEMBER_REGISTER_FIELDS, third)) {
      throw invalidPath('未知成员寄存器路径', { path });
    }
    return { kind: 'member', entityId: second, field: third, path };
  }

  if (kind === 'itineraryVersion') {
    if (
      segments.length !== 3 ||
      second === undefined ||
      !isMemberOf(ITINERARY_VERSION_REGISTER_FIELDS, third)
    ) {
      throw invalidPath('未知行程版本寄存器路径', { path });
    }
    return { kind: 'itineraryVersion', entityId: second, field: third, path };
  }

  if (kind === 'expense') {
    if (segments.length !== 3 || second === undefined || !isMemberOf(EXPENSE_REGISTER_FIELDS, third)) {
      throw invalidPath('未知账单寄存器路径', { path });
    }
    return { kind: 'expense', entityId: second, field: third, path };
  }

  if (kind === 'attachment') {
    if (
      segments.length !== 3 ||
      second === undefined ||
      !isMemberOf(ATTACHMENT_REGISTER_FIELDS, third)
    ) {
      throw invalidPath('未知附件寄存器路径', { path });
    }
    return { kind: 'attachment', entityId: second, field: third, path };
  }

  throw invalidPath('未知寄存器类别', { path });
}

/** `parseRegisterPath` 的别名，便于按语义选择调用名。 */
export function classifyRegisterPath(path: string): RegisterDescriptor {
  return parseRegisterPath(path);
}

/** 提取路径中的实体 ID（计划级寄存器没有实体 ID，返回 null）。 */
export function registerEntityId(descriptor: RegisterDescriptor): string | null {
  return descriptor.kind === 'plan' ? null : descriptor.entityId;
}

/* ── 值校验辅助 ──────────────────────────────────────────── */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_STRING_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const SHA256_DIGEST_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/;
const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isPlainCanonicalObject(value: CanonicalValue): value is CanonicalObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectPlainObject(value: CanonicalValue, label: string): CanonicalObject {
  if (!isPlainCanonicalObject(value)) throw invalidValue(`${label} 必须是普通对象`);
  return value;
}

function checkExactKeys(
  object: CanonicalObject,
  label: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(object)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw invalidValue(`${label} 不允许字段 ${key}`);
    }
  }
  for (const key of required) {
    if (!hasOwn(object, key)) throw invalidValue(`${label} 缺少字段 ${key}`);
  }
}

function expectString(value: CanonicalValue | undefined, label: string): string {
  if (typeof value !== 'string') throw invalidValue(`${label} 必须是字符串`);
  return value;
}

function expectNonEmptyString(value: CanonicalValue | undefined, label: string): string {
  const text = expectString(value, label);
  if (text.length === 0) throw invalidValue(`${label} 不能为空字符串`);
  return text;
}

function expectNullableString(value: CanonicalValue | undefined, label: string): string | null {
  if (value === null) return null;
  return expectNonEmptyString(value, label);
}

function expectBoolean(value: CanonicalValue | undefined, label: string): boolean {
  if (typeof value !== 'boolean') throw invalidValue(`${label} 必须是布尔值`);
  return value;
}

function expectInteger(value: CanonicalValue | undefined, label: string, min?: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw invalidValue(`${label} 必须是安全整数`);
  }
  if (min !== undefined && value < min) throw invalidValue(`${label} 不能小于 ${min}`);
  return value;
}

function expectNullableInteger(value: CanonicalValue | undefined, label: string): number | null {
  if (value === null) return null;
  return expectInteger(value, label);
}

function expectStringArray(value: CanonicalValue | undefined, label: string): string[] {
  if (!Array.isArray(value)) throw invalidValue(`${label} 必须是字符串数组`);
  return value.map((item, index) => expectNonEmptyStringOrEmpty(item, `${label}[${index}]`));
}

/** 数组字段允许空字符串（如目的地/标签）时使用。 */
function expectNonEmptyStringOrEmpty(value: CanonicalValue, label: string): string {
  return expectString(value, label);
}

function expectIdArray(value: CanonicalValue | undefined, label: string): string[] {
  if (!Array.isArray(value)) throw invalidValue(`${label} 必须是字符串数组`);
  return value.map((item, index) => expectNonEmptyString(item, `${label}[${index}]`));
}

function expectDateString(value: CanonicalValue | undefined, label: string): string {
  const text = expectString(value, label);
  if (!DATE_PATTERN.test(text)) throw invalidValue(`${label} 必须是 YYYY-MM-DD 日期字符串`);
  return text;
}

function expectNullableDateString(value: CanonicalValue | undefined, label: string): string | null {
  if (value === null) return null;
  return expectDateString(value, label);
}

function expectDecimalString(value: CanonicalValue | undefined, label: string): string {
  const text = expectString(value, label);
  if (!DECIMAL_STRING_PATTERN.test(text)) {
    throw invalidValue(`${label} 必须是无指数非负十进制字符串`);
  }
  return text;
}

function expectEnum<T extends string>(
  value: CanonicalValue | undefined,
  values: readonly T[],
  label: string,
): T {
  if (!isMemberOf(values, value)) throw invalidValue(`${label} 不是允许的枚举值`);
  return value;
}

function expectLifecycle(value: CanonicalValue): LifecycleValue {
  const object = expectPlainObject(value, 'lifecycle');
  checkExactKeys(object, 'lifecycle', ['deleted', 'deletedAt']);
  expectBoolean(object['deleted'], 'lifecycle.deleted');
  expectNullableString(object['deletedAt'], 'lifecycle.deletedAt');
  return object as LifecycleValue;
}

/* ── 按类别校验 ──────────────────────────────────────────── */

function validatePlanField(field: PlanRegisterField, value: CanonicalValue): CanonicalValue {
  switch (field) {
    case 'title':
    case 'origin':
    case 'notes':
      if (field === 'notes' && value === null) return null;
      return expectString(value, `plan/${field}`);
    case 'destinations':
      expectStringArray(value, 'plan/destinations');
      return value;
    case 'dates': {
      const object = expectPlainObject(value, 'plan/dates');
      checkExactKeys(object, 'plan/dates', ['from', 'to']);
      expectNullableDateString(object['from'], 'plan/dates.from');
      expectNullableDateString(object['to'], 'plan/dates.to');
      return value;
    }
    case 'travelers':
      expectInteger(value, 'plan/travelers', 0);
      return value;
    case 'budget': {
      const object = expectPlainObject(value, 'plan/budget');
      checkExactKeys(object, 'plan/budget', ['minYuan', 'maxYuan']);
      expectNullableInteger(object['minYuan'], 'plan/budget.minYuan');
      expectNullableInteger(object['maxYuan'], 'plan/budget.maxYuan');
      return value;
    }
    case 'preferences':
      expectPlainObject(value, 'plan/preferences');
      return value;
    case 'accommodationStandard':
      expectNullableString(value, 'plan/accommodationStandard');
      return value;
    case 'originCoords': {
      if (value === null) return null;
      const object = expectPlainObject(value, 'plan/originCoords');
      checkExactKeys(object, 'plan/originCoords', ['lat', 'lng', 'crs'], ['precision']);
      const lat = object['lat'];
      const lng = object['lng'];
      if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
        throw invalidValue('plan/originCoords.lat 必须是 -90 到 90 的有效数字', 'plan/originCoords');
      }
      if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        throw invalidValue('plan/originCoords.lng 必须是 -180 到 180 的有效数字', 'plan/originCoords');
      }
      if (object['crs'] !== 'gcj02') {
        throw invalidValue('plan/originCoords.crs 只能是 gcj02', 'plan/originCoords');
      }
      if (object['precision'] !== undefined && object['precision'] !== 'exact' && object['precision'] !== 'approximate') {
        throw invalidValue('plan/originCoords.precision 只能是 exact 或 approximate', 'plan/originCoords');
      }
      return value;
    }
    case 'memberRoles':
      expectStringArray(value, 'plan/memberRoles');
      return value;
    case 'lifecycle':
      expectLifecycle(value);
      return value;
    case 'activeVersionId':
      expectNullableString(value, 'plan/activeVersionId');
      return value;
    default:
      throw invalidValue(`未知计划字段 ${String(field)}`);
  }
}

function validateMemberField(field: MemberRegisterField, value: CanonicalValue): CanonicalValue {
  switch (field) {
    case 'profile': {
      const object = expectPlainObject(value, 'member/profile');
      checkExactKeys(object, 'member/profile', ['displayName', 'seq']);
      expectString(object['displayName'], 'member/profile.displayName');
      expectInteger(object['seq'], 'member/profile.seq', 0);
      return value;
    }
    case 'role':
      expectEnum(value, MEMBER_ROLES, 'member/role');
      return value;
    case 'lifecycle': {
      const object = expectPlainObject(value, 'member/lifecycle');
      checkExactKeys(object, 'member/lifecycle', ['status']);
      expectEnum(object['status'], MEMBER_LIFECYCLE_STATUSES, 'member/lifecycle.status');
      return value;
    }
    default:
      throw invalidValue(`未知成员字段 ${String(field)}`);
  }
}

function validateItineraryVersionContent(value: CanonicalValue): CanonicalValue {
  const object = expectPlainObject(value, 'itineraryVersion/content');
  checkExactKeys(
    object,
    'itineraryVersion/content',
    [
      'title',
      'dayCount',
      'data',
      'phases',
      'fingerprint',
      'contractVersion',
      'rendererVersion',
      'source',
      'importLevel',
      'note',
      'createdByMemberId',
    ],
    ['importReport', 'kind', 'derivedFromVersionId', 'archiveKind', 'archiveName', 'archiveTrigger'],
  );
  if (hasOwn(object, 'kind')) {
    expectEnum(object['kind'], ['version', 'snapshot'] as const, 'itineraryVersion/content.kind');
  }
  if (hasOwn(object, 'derivedFromVersionId')) {
    expectNullableString(object['derivedFromVersionId'], 'itineraryVersion/content.derivedFromVersionId');
  }
  if (hasOwn(object, 'archiveKind')) {
    expectEnum(object['archiveKind'], ITINERARY_ARCHIVE_KINDS, 'itineraryVersion/content.archiveKind');
  }
  if (hasOwn(object, 'archiveName')) {
    expectNonEmptyString(object['archiveName'], 'itineraryVersion/content.archiveName');
  }
  if (hasOwn(object, 'archiveTrigger')) {
    expectEnum(object['archiveTrigger'], ITINERARY_ARCHIVE_TRIGGERS, 'itineraryVersion/content.archiveTrigger');
  }
  if (
    object['kind'] === 'snapshot' &&
    typeof object['derivedFromVersionId'] !== 'string' &&
    !hasOwn(object, 'archiveKind')
  ) {
    throw invalidValue('itineraryVersion/content 快照必须指向基线编号版本');
  }
  expectString(object['title'], 'itineraryVersion/content.title');
  expectInteger(object['dayCount'], 'itineraryVersion/content.dayCount', 0);
  expectPlainObject(object['data'] ?? null, 'itineraryVersion/content.data');
  const phases = object['phases'];
  if (!Array.isArray(phases)) throw invalidValue('itineraryVersion/content.phases 必须是数组');
  phases.forEach((phase, index) => {
    expectPlainObject(phase, `itineraryVersion/content.phases[${index}]`);
  });
  const fingerprint = expectString(object['fingerprint'], 'itineraryVersion/content.fingerprint');
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    throw invalidValue('itineraryVersion/content.fingerprint 必须是 sha256:<64 位小写十六进制>');
  }
  expectNonEmptyString(object['contractVersion'], 'itineraryVersion/content.contractVersion');
  expectNonEmptyString(object['rendererVersion'], 'itineraryVersion/content.rendererVersion');
  expectEnum(object['source'], ITINERARY_VERSION_SOURCES, 'itineraryVersion/content.source');
  expectEnum(object['importLevel'], ITINERARY_IMPORT_LEVELS, 'itineraryVersion/content.importLevel');
  if (hasOwn(object, 'importReport')) {
    const report = object['importReport'];
    if (report !== null && report !== undefined) expectPlainObject(report, 'itineraryVersion/content.importReport');
  }
  if (object['note'] !== null) expectString(object['note'], 'itineraryVersion/content.note');
  expectNullableString(object['createdByMemberId'], 'itineraryVersion/content.createdByMemberId');
  return object;
}

function validateExpenseRevision(value: CanonicalValue): CanonicalValue {
  const object = expectPlainObject(value, 'expense/revision');
  checkExactKeys(object, 'expense/revision', [
    'occurredOn',
    'phaseId',
    'phaseAuto',
    'category',
    'paymentMethod',
    'payerId',
    'amountCents',
    'amountCnyCents',
    'currency',
    'fxRate',
    'unitBasis',
    'unitPriceCents',
    'quantity',
    'splitMode',
    'participants',
    'shares',
    'note',
    'attachmentIds',
    'relatedExpenseId',
    'budgetItemId',
    'nodeKey',
    'createdAt',
  ]);
  expectDateString(object['occurredOn'], 'expense/revision.occurredOn');
  expectNullableString(object['phaseId'], 'expense/revision.phaseId');
  expectBoolean(object['phaseAuto'], 'expense/revision.phaseAuto');
  expectEnum(object['category'], EXPENSE_CATEGORIES, 'expense/revision.category');
  expectEnum(object['paymentMethod'], PAYMENT_METHODS, 'expense/revision.paymentMethod');
  expectNonEmptyString(object['payerId'], 'expense/revision.payerId');
  expectInteger(object['amountCents'], 'expense/revision.amountCents', 0);
  expectInteger(object['amountCnyCents'], 'expense/revision.amountCnyCents', 0);
  expectNonEmptyString(object['currency'], 'expense/revision.currency');
  if (object['fxRate'] !== null) expectDecimalString(object['fxRate'], 'expense/revision.fxRate');
  expectEnum(object['unitBasis'], UNIT_BASES, 'expense/revision.unitBasis');
  const unitPriceCents = expectNullableInteger(object['unitPriceCents'], 'expense/revision.unitPriceCents');
  if (unitPriceCents !== null && unitPriceCents < 0) {
    throw invalidValue('expense/revision.unitPriceCents 不能为负数');
  }
  if (object['quantity'] !== null) expectDecimalString(object['quantity'], 'expense/revision.quantity');
  expectEnum(object['splitMode'], SPLIT_MODES, 'expense/revision.splitMode');
  expectIdArray(object['participants'], 'expense/revision.participants');
  const shares = expectPlainObject(object['shares'] ?? null, 'expense/revision.shares');
  for (const key of Object.keys(shares)) {
    if (key.length === 0) throw invalidValue('expense/revision.shares 成员 ID 不能为空');
    expectInteger(shares[key], `expense/revision.shares.${key}`, 0);
  }
  expectNullableString(object['note'], 'expense/revision.note');
  expectIdArray(object['attachmentIds'], 'expense/revision.attachmentIds');
  expectNullableString(object['relatedExpenseId'], 'expense/revision.relatedExpenseId');
  expectNullableString(object['budgetItemId'], 'expense/revision.budgetItemId');
  expectNullableString(object['nodeKey'], 'expense/revision.nodeKey');
  expectNonEmptyString(object['createdAt'], 'expense/revision.createdAt');
  return object;
}

function validateAttachmentMeta(value: CanonicalValue): CanonicalValue {
  const object = expectPlainObject(value, 'attachment/meta');
  checkExactKeys(object, 'attachment/meta', ['fileName', 'mimeType', 'byteSize', 'sha256', 'createdAt']);
  expectNonEmptyString(object['fileName'], 'attachment/meta.fileName');
  expectNonEmptyString(object['mimeType'], 'attachment/meta.mimeType');
  expectInteger(object['byteSize'], 'attachment/meta.byteSize', 0);
  const sha256 = expectString(object['sha256'], 'attachment/meta.sha256');
  if (!SHA256_DIGEST_PATTERN.test(sha256)) {
    throw invalidValue('attachment/meta.sha256 必须是 64 位小写十六进制或 sha256:<hex>');
  }
  expectNonEmptyString(object['createdAt'], 'attachment/meta.createdAt');
  return object;
}

/* ── 对外校验入口 ────────────────────────────────────────── */

export type RegisterValidationResult =
  | {
      ok: true;
      descriptor: RegisterDescriptor;
      path: string;
      value: CanonicalValue;
      valueHash: string;
    }
  | {
      ok: false;
      code: typeof SYNC_ERROR_CODES.INVALID_REGISTER_PATH | typeof SYNC_ERROR_CODES.INVALID_REGISTER_VALUE;
      message: string;
    };

/** 校验键（如 member ID）是否为非空 NFC 字符串；供 fork 重映射与校验复用。 */
export function isCanonicalIdentifier(value: unknown): value is string {
  return typeof value === 'string' && isWellFormedNfc(value);
}

/**
 * 校验寄存器路径与值。路径错误返回 `INVALID_REGISTER_PATH`，值错误返回
 * `INVALID_REGISTER_VALUE`；成功时返回规范化后的值与哈希。
 */
export function validateRegisterValue(path: string, value: unknown): RegisterValidationResult {
  let descriptor: RegisterDescriptor;
  try {
    descriptor = parseRegisterPath(path);
  } catch (error) {
    if (error instanceof SyncKernelError) {
      return {
        ok: false,
        code: SYNC_ERROR_CODES.INVALID_REGISTER_PATH,
        message: error.message,
      };
    }
    throw error;
  }

  let canonical: CanonicalValue;
  try {
    canonical = canonicalizeValue(value);
  } catch (error) {
    if (error instanceof CanonicalError) {
      return {
        ok: false,
        code: SYNC_ERROR_CODES.INVALID_REGISTER_VALUE,
        message: `${path}: ${error.message}`,
      };
    }
    throw error;
  }

  try {
    switch (descriptor.kind) {
      case 'plan':
        validatePlanField(descriptor.field, canonical);
        break;
      case 'member':
        validateMemberField(descriptor.field, canonical);
        break;
      case 'itineraryVersion':
        if (descriptor.field === 'content') validateItineraryVersionContent(canonical);
        else expectLifecycle(canonical);
        break;
      case 'expense':
        if (descriptor.field === 'revision') validateExpenseRevision(canonical);
        else expectLifecycle(canonical);
        break;
      case 'attachment':
        if (descriptor.field === 'meta') validateAttachmentMeta(canonical);
        else expectLifecycle(canonical);
        break;
      default:
        throw invalidValue('未知寄存器类别');
    }
  } catch (error) {
    if (error instanceof SyncKernelError) {
      return {
        ok: false,
        code: SYNC_ERROR_CODES.INVALID_REGISTER_VALUE,
        message: `${path}: ${error.message}`,
      };
    }
    throw error;
  }

  return {
    ok: true,
    descriptor,
    path: descriptor.path,
    value: canonical,
    valueHash: hashCanonicalValue(canonical),
  };
}
