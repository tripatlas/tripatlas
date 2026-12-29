/**
 * 同步冲突的纯视图模型（两端共享，不依赖 React / MUI）。
 *
 * 输入是合并引擎给出的冲突（寄存器路径与全部活跃候选），输出是界面可直接展示的
 * 标签、候选摘要与解决提示；不决定合并结果，也不访问任何服务。
 */

export type SyncConflictRegisterKind = 'plan' | 'member' | 'itineraryVersion' | 'expense' | 'attachment' | 'unknown';

export interface SyncConflictOriginInput {
  replicaId: string;
  replicaSeq: number;
}

export interface SyncConflictCandidateInput {
  opId: string;
  origin: SyncConflictOriginInput;
  value: unknown;
  valueHash?: string;
}

export interface SyncConflictInput {
  conflictId: string;
  planId: string;
  register: string;
  candidates: readonly SyncConflictCandidateInput[];
  /** 服务端或本地端口按当前成员权限下发的可解决性；缺省按候选数量兼容旧调用。 */
  resolvable?: boolean;
  unresolvableReason?: string | null;
  unresolvableReasonText?: string | null;
}

export interface SyncRegisterPathDescription {
  kind: SyncConflictRegisterKind;
  entityId: string | null;
  field: string | null;
  /** 字段的中文名称，如「计划标题」「账单内容」。 */
  fieldLabel: string;
  /** 包含实体标识的完整中文标签。 */
  label: string;
}

export interface SyncConflictCandidateView {
  candidateId: string;
  opId: string;
  /** 候选来源副本与序号（保留真实来源，供移动端等映射回在线冲突模型）。 */
  origin?: SyncConflictOriginInput;
  originLabel: string;
  summary: string;
  value: unknown;
  valueHash: string;
}

export interface SyncConflictView {
  conflictId: string;
  planId: string;
  register: string;
  registerKind: SyncConflictRegisterKind;
  entityId: string | null;
  fieldLabel: string;
  /** 界面标题，如「计划标题存在并发修改」。 */
  title: string;
  description: string;
  candidates: readonly SyncConflictCandidateView[];
  /** 界面可预先聚焦的候选（仅在提供了有效 preferredCandidateId 时非空）。 */
  recommendedCandidateId: string | null;
  canResolve: boolean;
  resolutionHint: string;
}

const PLAN_FIELD_LABELS: Readonly<Record<string, string>> = {
  title: '计划标题',
  origin: '出发地',
  destinations: '目的地',
  dates: '日期',
  travelers: '同行人数',
  budget: '预算',
  preferences: '偏好',
  accommodationStandard: '住宿标准',
  memberRoles: '成员角色',
  notes: '备注',
  lifecycle: '删除状态',
  activeVersionId: '生效行程版本',
};

const MEMBER_FIELD_LABELS: Readonly<Record<string, string>> = {
  profile: '成员资料',
  role: '成员角色',
  lifecycle: '成员状态',
};

const ITINERARY_FIELD_LABELS: Readonly<Record<string, string>> = {
  content: '行程内容',
  lifecycle: '版本删除状态',
};

const EXPENSE_FIELD_LABELS: Readonly<Record<string, string>> = {
  revision: '账单内容',
  lifecycle: '账单删除状态',
};

const ATTACHMENT_FIELD_LABELS: Readonly<Record<string, string>> = {
  meta: '附件信息',
  lifecycle: '附件删除状态',
};

const ENTITY_LABELS: Readonly<Record<Exclude<SyncConflictRegisterKind, 'plan' | 'unknown'>, string>> = {
  member: '成员',
  itineraryVersion: '行程版本',
  expense: '账单',
  attachment: '附件',
};

function decodeSegment(raw: string): string {
  return raw.replace(/~[01]/g, (match) => (match === '~1' ? '/' : '~'));
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isField(value: string | undefined, labels: Readonly<Record<string, string>>): value is string {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(labels, value);
}

/**
 * 解析由合并引擎产出的寄存器路径并生成中文标签。
 *
 * 路径不是合法同步寄存器时返回 `unknown` 而不抛错，界面仍可展示未知冲突。
 */
export function describeSyncRegisterPath(register: string): SyncRegisterPathDescription {
  const segments = String(register ?? '')
    .split('/')
    .map(decodeSegment);

  if (segments.length === 2 && segments[0] === 'plan' && isField(segments[1], PLAN_FIELD_LABELS)) {
    const field = segments[1];
    const fieldLabel = PLAN_FIELD_LABELS[field] ?? '同步数据';
    return { kind: 'plan', entityId: null, field, fieldLabel, label: fieldLabel };
  }

  if (segments.length === 3 && segments[1]) {
    const kind = segments[0];
    const field = segments[2];
    if (kind === 'member' && isField(field, MEMBER_FIELD_LABELS)) {
      const fieldLabel = MEMBER_FIELD_LABELS[field] ?? '同步数据';
      return {
        kind,
        entityId: segments[1],
        field,
        fieldLabel,
        label: `${ENTITY_LABELS.member} ${shortId(segments[1])} · ${fieldLabel}`,
      };
    }
    if (kind === 'itineraryVersion' && isField(field, ITINERARY_FIELD_LABELS)) {
      const fieldLabel = ITINERARY_FIELD_LABELS[field] ?? '同步数据';
      return {
        kind,
        entityId: segments[1],
        field,
        fieldLabel,
        label: `${ENTITY_LABELS.itineraryVersion} ${shortId(segments[1])} · ${fieldLabel}`,
      };
    }
    if (kind === 'expense' && isField(field, EXPENSE_FIELD_LABELS)) {
      const fieldLabel = EXPENSE_FIELD_LABELS[field] ?? '同步数据';
      return {
        kind,
        entityId: segments[1],
        field,
        fieldLabel,
        label: `${ENTITY_LABELS.expense} ${shortId(segments[1])} · ${fieldLabel}`,
      };
    }
    if (kind === 'attachment' && isField(field, ATTACHMENT_FIELD_LABELS)) {
      const fieldLabel = ATTACHMENT_FIELD_LABELS[field] ?? '同步数据';
      return {
        kind,
        entityId: segments[1],
        field,
        fieldLabel,
        label: `${ENTITY_LABELS.attachment} ${shortId(segments[1])} · ${fieldLabel}`,
      };
    }
  }

  return { kind: 'unknown', entityId: null, field: null, fieldLabel: '同步数据', label: '同步数据' };
}

/** 与服务端读模型隔离口径一致：同一账单的修订、删除状态冲突只计一次。 */
export function collectExpenseConflicts(conflicts: readonly { register: string }[]) {
  const expenseIds = new Set<string>();
  let hasUnknown = false;
  for (const { register } of conflicts) {
    const { kind, entityId } = describeSyncRegisterPath(register);
    if (kind === 'expense' && entityId) expenseIds.add(entityId);
    if (kind === 'unknown') hasUnknown = true;
  }
  return { expenseIds, hasUnknown };
}

function text(value: unknown, empty = '（空）'): string {
  if (value === null || value === undefined || value === '') return empty;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return compactJson(value);
}

function compactJson(value: unknown): string {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return '（空）';
    return encoded.length > 160 ? `${encoded.slice(0, 157)}…` : encoded;
  } catch {
    return '（无法展示的内容）';
  }
}

function formatYuan(cents: number | null | undefined): string {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '未设置';
  return `¥${(cents / 100).toFixed(2)}`;
}

function summarizeLifecycle(value: unknown): string {
  if (!isRecord(value)) return text(value);
  return value['deleted'] === true ? '已删除（进入回收站）' : '未删除';
}

/**
 * 按寄存器类别与值生成候选的单行摘要。
 *
 * 该摘要只用于识别与比较，不替代原始值；界面需要完整内容时可直接展示 `value`。
 */
export function summarizeSyncConflictValue(kind: SyncConflictRegisterKind, field: string | null, value: unknown): string {
  if (kind === 'plan') {
    switch (field) {
      case 'dates': {
        if (!isRecord(value)) return text(value);
        const from = typeof value['from'] === 'string' ? value['from'] : '未定';
        const to = typeof value['to'] === 'string' ? value['to'] : '未定';
        return `日期：${from} 至 ${to}`;
      }
      case 'budget': {
        if (!isRecord(value)) return text(value);
        const min = typeof value['minYuan'] === 'number' ? value['minYuan'] : null;
        const max = typeof value['maxYuan'] === 'number' ? value['maxYuan'] : null;
        return `预算：${min === null ? '未设下限' : `¥${min}`} ～ ${max === null ? '未设上限' : `¥${max}`}`;
      }
      case 'destinations':
        return `目的地：${Array.isArray(value) ? value.map((item) => text(item, '')).filter(Boolean).join('、') || '（空）' : text(value)}`;
      case 'memberRoles':
        return `成员角色：${Array.isArray(value) ? value.map((item) => text(item, '')).join('、') || '（空）' : text(value)}`;
      case 'preferences':
        return `偏好：${compactJson(value)}`;
      case 'travelers':
        return `同行人数：${text(value)}`;
      case 'lifecycle':
        return summarizeLifecycle(value);
      default:
        return `${PLAN_FIELD_LABELS[field ?? ''] ?? '计划内容'}：${text(value)}`;
    }
  }

  if (kind === 'member') {
    if (field === 'profile' && isRecord(value)) {
      return `显示名「${text(value['displayName'])}」，顺序 ${text(value['seq'])}`;
    }
    if (field === 'role') return `角色：${text(value)}`;
    if (field === 'lifecycle' && isRecord(value)) {
      return value['status'] === 'left' ? '成员已离开' : '成员正常';
    }
    return text(value);
  }

  if (kind === 'itineraryVersion') {
    if (field === 'content' && isRecord(value)) {
      const title = text(value['title']);
      const dayCount = text(value['dayCount']);
      const fingerprint = typeof value['fingerprint'] === 'string' ? value['fingerprint'] : '';
      const shortFingerprint = fingerprint.length > 18 ? `${fingerprint.slice(0, 18)}…` : fingerprint;
      return `行程「${title}」· ${dayCount} 天${shortFingerprint ? ` · 指纹 ${shortFingerprint}` : ''}`;
    }
    if (field === 'lifecycle') return summarizeLifecycle(value);
    return text(value);
  }

  if (kind === 'expense') {
    if (field === 'revision' && isRecord(value)) {
      const amount = typeof value['amountCnyCents'] === 'number' ? value['amountCnyCents'] : null;
      const category = text(value['category'], '');
      const occurredOn = text(value['occurredOn'], '');
      const note = typeof value['note'] === 'string' && value['note'] ? ` · ${value['note']}` : '';
      return `账单 ${text(occurredOn, '')} · ${category || '未分类'} · ${formatYuan(amount)}${note}`;
    }
    if (field === 'lifecycle') return summarizeLifecycle(value);
    return text(value);
  }

  if (kind === 'attachment') {
    if (field === 'meta' && isRecord(value)) {
      const size = typeof value['byteSize'] === 'number' ? `${value['byteSize']} 字节` : '大小未知';
      return `附件「${text(value['fileName'])}」· ${size}`;
    }
    if (field === 'lifecycle') return summarizeLifecycle(value);
    return text(value);
  }

  return compactJson(value);
}

/**
 * 把冲突候选的原始值格式化为界面展示文本。
 *
 * 两端冲突页共用同一实现：空值、undefined 与不可序列化对象都有稳定兜底，
 * 不因单个异常候选导致整个冲突列表渲染失败。
 */
export function formatSyncConflictValue(value: unknown): string {
  try {
    const encoded = JSON.stringify(value, null, 2);
    return encoded === undefined ? '（空）' : encoded;
  } catch {
    return '（无法展示的内容）';
  }
}

function normalizeHash(value: unknown, fallbackSource: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value;
  // 缺少哈希时只展示空串，调用方仍可通过 value 区分候选。
  void fallbackSource;
  return '';
}

/**
 * 构造一条冲突的展示模型。
 */
export function buildSyncConflictView(
  input: SyncConflictInput,
  options: { preferredCandidateId?: string | null } = {},
): SyncConflictView {
  const descriptor = describeSyncRegisterPath(input.register);
  const candidates: SyncConflictCandidateView[] = input.candidates.map((candidate) => ({
    candidateId: candidate.opId,
    opId: candidate.opId,
    ...(candidate.origin ? { origin: candidate.origin } : {}),
    originLabel: `来自副本 ${candidate.origin?.replicaId ?? '未知'} · 第 ${String(candidate.origin?.replicaSeq ?? '?')} 次操作`,
    summary: summarizeSyncConflictValue(descriptor.kind, descriptor.field, candidate.value),
    value: candidate.value,
    valueHash: normalizeHash(candidate.valueHash, candidate.value),
  }));

  const preferred = options.preferredCandidateId ?? null;
  const recommendedCandidateId =
    preferred !== null && candidates.some((candidate) => candidate.candidateId === preferred) ? preferred : null;

  const enoughCandidates = candidates.length >= 2;
  const canResolve = enoughCandidates && input.resolvable !== false;
  const permissionHint =
    input.unresolvableReasonText ??
    (input.resolvable === false
      ? '当前角色无权处理此冲突，需对应权限的成员处理。'
      : input.unresolvableReason === 'expense_not_own'
        ? '这是其他成员付款的账单，需对应权限的成员处理。'
        : '当前角色无权处理此冲突，需对应权限的成员处理。');
  return {
    conflictId: input.conflictId,
    planId: input.planId,
    register: input.register,
    registerKind: descriptor.kind,
    entityId: descriptor.entityId,
    fieldLabel: descriptor.fieldLabel,
    title: `${descriptor.fieldLabel}存在并发修改`,
    description: `同一项内容在多个端被同时修改，以下是保留的 ${candidates.length} 个候选；在显式选择前不会自动覆盖任何一方。`,
    candidates,
    recommendedCandidateId,
    canResolve,
    resolutionHint: !enoughCandidates
      ? '当前冲突候选不足两个，暂时无法选择保留项；请刷新冲突列表后再试。'
      : canResolve
        ? '选择一个候选作为最终内容；后续再有并发修改时会重新形成冲突，候选不会丢失。'
        : permissionHint,
  };
}

/** 批量构造冲突视图，保持输入顺序。 */
export function buildSyncConflictViews(
  inputs: readonly SyncConflictInput[],
  options: { preferredCandidateByConflictId?: Readonly<Record<string, string | null>> } = {},
): SyncConflictView[] {
  return inputs.map((input) =>
    buildSyncConflictView(input, {
      preferredCandidateId: options.preferredCandidateByConflictId?.[input.conflictId] ?? null,
    }),
  );
}
