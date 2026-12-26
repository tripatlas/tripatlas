/**
 * 共享合并内核：操作信封校验、因果就绪、寄存器候选覆盖、冲突列举与计划投影。
 *
 * 状态只包含 JSON 安全的普通对象与数组，可直接经 JSON 往返克隆。
 * 规则要点：
 * - 候选项身份是 `(register, opId)`；同一寄存器中未被因果后代覆盖的活跃候选 >= 2 即冲突；
 * - 一个操作只覆盖它实际写入的那些寄存器上的旧候选，其他寄存器不受影响；
 * - 值相等但并发的两次写入仍保留两个候选，由上层显式解决；
 * - 解决操作声明目标寄存器、被解决候选集与选定候选或显式值，不因存在未覆盖的第三个并发候选而拒绝；
 * - 生命周期（删除/恢复）与内容编辑是不同寄存器，并发时双方均保留；
 * - `purgePlan` 移除计划候选并保留已应用历史，使未应用或来自快照重放的旧计划操作返回
 *   `ORPHANED_BY_PURGE`（已应用过的精确重复仍先按幂等返回 `duplicate`）。
 */

import {
  CanonicalError,
  canonicalizeValue,
  cloneCanonicalValue,
  compareUtf8,
  computeConflictId,
  computePayloadHash,
  hashCanonicalValue,
  type CanonicalValue,
} from './canonical';
import {
  addOriginToKnowledge,
  causalContextSatisfiesOwnSequence,
  isOriginCoveredByContext,
  isOriginKnown,
  missingDependencies,
  normalizeCausalContext,
  originKey,
  sameOrigin,
  type CausalContext,
  type OpOrigin,
} from './causal';
import { SYNC_ERROR_CODES, SyncKernelError, type SyncErrorCode } from './errors';
import { SYNC_MERGE_RULES_VERSION, SYNC_PROTOCOL_VERSION } from './protocol';
import { generateUuidV7 } from './ids';
import {
  isCanonicalIdentifier,
  itineraryVersionRegisterPath,
  parseRegisterPath,
  validateRegisterValue,
} from './registers';

export { SYNC_PROTOCOL_VERSION, SYNC_MERGE_RULES_VERSION } from './protocol';

/** 活跃候选：某个操作对某寄存器的写入。 */
export interface Candidate {
  opId: string;
  origin: OpOrigin;
  value: CanonicalValue;
  valueHash: string;
}

export interface AppliedOpWrite {
  register: string;
  valueHash: string;
}

/** 已应用操作元数据（用于幂等、等价性检查、解决校验与 Lamport 检查）。 */
export interface AppliedOpMeta {
  opId: string;
  /** 操作所属计划；解决操作只能引用同一计划的候选写入。 */
  planId: string;
  origin: OpOrigin;
  payloadHash: string;
  lamport: number;
  writes: AppliedOpWrite[];
  /**
   * 快照水合生成的占位元数据：仅保留活跃候选的 origin/payload 摘要。
   * 其 `lamport` 记为水合时快照的 `maxLamport`，作为压缩历史的保守上界。
   */
  hydrated?: boolean;
}

export interface PlanState {
  registers: Record<string, Candidate[]>;
}

/** 快照中单个计划压缩后的因果历史：全部已知来源点与 Lamport 深度上界。 */
export interface PlanHistory {
  knowledge: CausalContext;
  maxLamport: number;
}

/** 合并内核完整状态（JSON 安全）。 */
export interface MergeState {
  libraryId: string;
  protocolVersion: number;
  mergeRulesVersion: number;
  knowledge: CausalContext;
  maxLamport: number;
  plans: Record<string, PlanState>;
  appliedOps: Record<string, AppliedOpMeta>;
  /** 来源点键 -> opId。 */
  origins: Record<string, string>;
  purgedPlanIds: string[];
  /** 计划作用域状态：只接受该计划的操作与因果知识。 */
  scopePlanId?: string;
  /** 水合基线保留的分计划因果历史（供压缩历史来源点归类与 Lamport 边界判断）。 */
  planHistory?: Record<string, PlanHistory>;
}

export interface OpWrite {
  register: string;
  value: CanonicalValue;
}

export type ResolutionChosen = { candidateId: string } | { value: CanonicalValue };

export interface OpResolution {
  register: string;
  resolvedCandidateIds: string[];
  chosen: ResolutionChosen;
}

/** 同步操作信封。 */
export interface SyncOp {
  protocolVersion: number;
  mergeRulesVersion: number;
  libraryId: string;
  planId: string;
  opId: string;
  replicaId: string;
  replicaSeq: number;
  causalContext: CausalContext;
  lamport: number;
  actorMemberId: string;
  writes: OpWrite[];
  resolution?: OpResolution;
  payloadHash: string;
}

export interface ApplyOpResult {
  status: 'applied' | 'duplicate' | 'deferred' | 'orphaned' | 'invalid';
  code?: SyncErrorCode;
  message?: string;
  missing?: OpOrigin[];
}

export interface ConflictCandidate {
  opId: string;
  origin: OpOrigin;
  value: CanonicalValue;
  valueHash: string;
}

export interface Conflict {
  planId: string;
  register: string;
  conflictId: string;
  candidates: ConflictCandidate[];
}

export interface ProjectedRegister {
  status: 'resolved' | 'conflict' | 'absent';
  value?: CanonicalValue;
  valueHash?: string;
  candidates: ConflictCandidate[];
}

export type PlanLifecycleStatus = 'alive' | 'deleted' | 'conflict' | 'absent';

export type ActiveVersionStatus =
  | 'active'
  | 'none'
  | 'conflict'
  | 'tombstoned'
  | 'missing'
  | 'content_conflict';

export interface PlanProjection {
  planId: string;
  registers: Record<string, ProjectedRegister>;
  conflicts: Conflict[];
  resolvedValues: Record<string, CanonicalValue>;
  lifecycle: PlanLifecycleStatus;
  deleted: boolean;
  activeVersionId: string | null;
  activeVersionStatus: ActiveVersionStatus;
}

export interface MergeSnapshot {
  libraryId: string;
  protocolVersion: number;
  mergeRulesVersion: number;
  knowledge: CausalContext;
  maxLamport: number;
  plans: Record<string, { registers: Record<string, Candidate[]> }>;
  purgedPlanIds: string[];
  /** 共享计划快照标记：快照只包含该计划的候选与因果历史。 */
  scopePlanId?: string;
  /** 全库快照中每个计划的压缩因果历史与 Lamport 上界；计划作用域快照省略（由顶层字段表达）。 */
  planHistory?: Record<string, PlanHistory>;
}

export interface CreateMergeStateInput {
  libraryId: string;
  protocolVersion?: number;
  mergeRulesVersion?: number;
  knowledge?: CausalContext;
  maxLamport?: number;
  purgedPlanIds?: readonly string[];
  scopePlanId?: string;
  planHistory?: Record<string, PlanHistory>;
}

/* ── 内部辅助 ────────────────────────────────────────────── */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** 只读自有属性；避免 `constructor` / `toString` / `__proto__` 等键命中原型链。 */
function getOwn<T>(record: Record<string, T> | undefined | null, key: string): T | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  return record[key];
}

/** 以自有数据属性写入，兼容 `__proto__` 等键且不改变对象原型。 */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function opError(code: SyncErrorCode, message: string, details: Record<string, unknown> = {}): SyncKernelError {
  return new SyncKernelError(code, message, details);
}

function assertIdentifier(value: unknown, label: string, code: SyncErrorCode = SYNC_ERROR_CODES.INVALID_OP): string {
  if (!isCanonicalIdentifier(value)) {
    throw opError(code, `${label} 必须是非空 NFC 字符串`);
  }
  return value;
}

function assertSupportedVersions(protocolVersion: number, mergeRulesVersion: number): void {
  if (protocolVersion !== SYNC_PROTOCOL_VERSION) {
    throw opError(
      SYNC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
      `不支持的同步协议版本：${String(protocolVersion)}`,
      { protocolVersion },
    );
  }
  if (mergeRulesVersion !== SYNC_MERGE_RULES_VERSION) {
    throw opError(
      SYNC_ERROR_CODES.UNSUPPORTED_MERGE_RULES_VERSION,
      `不支持的合并规则版本：${String(mergeRulesVersion)}`,
      { mergeRulesVersion },
    );
  }
}

function cloneOrigin(origin: OpOrigin): OpOrigin {
  return { replicaId: origin.replicaId, replicaSeq: origin.replicaSeq };
}

function cloneCandidate(candidate: Candidate): Candidate {
  return {
    opId: candidate.opId,
    origin: cloneOrigin(candidate.origin),
    value: cloneCanonicalValue(candidate.value),
    valueHash: candidate.valueHash,
  };
}

function cloneConflictCandidate(candidate: Candidate): ConflictCandidate {
  return {
    opId: candidate.opId,
    origin: cloneOrigin(candidate.origin),
    value: cloneCanonicalValue(candidate.value),
    valueHash: candidate.valueHash,
  };
}

function compareCandidatesByOpId(a: Candidate, b: Candidate): number {
  return compareUtf8(a.opId, b.opId);
}

function sortedPlanIds(state: MergeState): string[] {
  return Object.keys(state.plans).sort(compareUtf8);
}

function sortedRegisterKeys(registers: Record<string, Candidate[]>): string[] {
  return Object.keys(registers).sort(compareUtf8);
}

function lifecycleDeleted(value: CanonicalValue): boolean {
  if (isPlainObject(value) && typeof value['deleted'] === 'boolean') return value['deleted'];
  return false;
}

function normalizePlanHistory(
  raw: unknown,
  scopePlanId?: string,
): Record<string, PlanHistory> {
  if (!isPlainObject(raw)) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'planHistory 必须是普通对象');
  }
  const normalized: Record<string, PlanHistory> = {};
  for (const rawKey of Object.keys(raw).sort(compareUtf8)) {
    const planId = assertIdentifier(rawKey, 'planHistory.planId');
    if (scopePlanId !== undefined && planId !== scopePlanId) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, '计划作用域状态的历史只能包含目标计划', {
        scopePlanId,
        planId,
      });
    }
    const entry = getOwn(raw, rawKey);
    if (!isPlainObject(entry)) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, `planHistory.${planId} 必须是普通对象`);
    }
    if (!hasOwn(entry, 'knowledge') || !hasOwn(entry, 'maxLamport')) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, `planHistory.${planId} 缺少 knowledge 或 maxLamport`);
    }
    const knowledge = normalizeCausalContext(entry['knowledge'] as CausalContext);
    const maxLamport = entry['maxLamport'];
    if (typeof maxLamport !== 'number' || !Number.isSafeInteger(maxLamport) || maxLamport < 0) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, `planHistory.${planId}.maxLamport 必须是非负安全整数`);
    }
    setOwn(normalized, planId, { knowledge, maxLamport });
  }
  return normalized;
}

function clonePlanForSnapshot(plan: PlanState): { registers: Record<string, Candidate[]> } {
  const registers: Record<string, Candidate[]> = {};
  for (const register of sortedRegisterKeys(plan.registers)) {
    const candidates = [...(getOwn(plan.registers, register) ?? [])].sort(compareCandidatesByOpId);
    setOwn(registers, register, candidates.map(cloneCandidate));
  }
  return { registers };
}

/**
 * 汇总各计划的压缩因果历史：保留基线 `planHistory`（若有），并入 `appliedOps`
 * 中仍可用的逐操作来源点与 Lamport 记录。
 */
function buildPlanHistories(state: MergeState): Record<string, PlanHistory> {
  const histories: Record<string, PlanHistory> = {};
  const ensure = (planId: string): PlanHistory => {
    const existing = getOwn(histories, planId);
    if (existing) return existing;
    const created: PlanHistory = {
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
    };
    setOwn(histories, planId, created);
    return created;
  };

  if (state.planHistory) {
    for (const planId of Object.keys(state.planHistory).sort(compareUtf8)) {
      const entry = getOwn(state.planHistory, planId);
      if (!entry) continue;
      setOwn(histories, planId, {
        knowledge: normalizeCausalContext(entry.knowledge),
        maxLamport: entry.maxLamport,
      });
    }
  }
  if (state.scopePlanId !== undefined) {
    const scoped = ensure(state.scopePlanId);
    scoped.knowledge = normalizeCausalContext(state.knowledge);
    if (state.maxLamport > scoped.maxLamport) scoped.maxLamport = state.maxLamport;
  }
  for (const meta of Object.values(state.appliedOps)) {
    const history = ensure(meta.planId);
    history.knowledge = addOriginToKnowledge(history.knowledge, meta.origin);
    if (meta.lamport > history.maxLamport) history.maxLamport = meta.lamport;
  }
  return histories;
}

/* ── 状态创建 ────────────────────────────────────────────── */

export function createMergeState(input: CreateMergeStateInput): MergeState {
  if (!isPlainObject(input)) throw opError(SYNC_ERROR_CODES.INVALID_OP, '合并状态参数必须是对象');
  const libraryId = assertIdentifier(input.libraryId, 'libraryId');
  const protocolVersion = input.protocolVersion ?? SYNC_PROTOCOL_VERSION;
  const mergeRulesVersion = input.mergeRulesVersion ?? SYNC_MERGE_RULES_VERSION;
  assertSupportedVersions(protocolVersion, mergeRulesVersion);

  const knowledge = normalizeCausalContext(input.knowledge ?? { frontier: {}, sparse: [] });
  const maxLamport = input.maxLamport ?? 0;
  if (!Number.isSafeInteger(maxLamport) || maxLamport < 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'maxLamport 必须是非负安全整数');
  }

  const purgedPlanIds: string[] = [];
  const seenPurged = new Set<string>();
  for (const id of input.purgedPlanIds ?? []) {
    const planId = assertIdentifier(id, 'purgedPlanId');
    if (seenPurged.has(planId)) continue;
    seenPurged.add(planId);
    purgedPlanIds.push(planId);
  }
  purgedPlanIds.sort(compareUtf8);

  const scopePlanId =
    input.scopePlanId === undefined ? undefined : assertIdentifier(input.scopePlanId, 'scopePlanId');
  if (scopePlanId !== undefined && purgedPlanIds.length > 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, '计划作用域状态不支持 purgedPlanIds');
  }
  const planHistory =
    input.planHistory === undefined ? undefined : normalizePlanHistory(input.planHistory, scopePlanId);

  return {
    libraryId,
    protocolVersion,
    mergeRulesVersion,
    knowledge,
    maxLamport,
    plans: {},
    appliedOps: {},
    origins: {},
    purgedPlanIds,
    ...(scopePlanId !== undefined ? { scopePlanId } : {}),
    ...(planHistory !== undefined ? { planHistory } : {}),
  };
}

/* ── 操作校验 ────────────────────────────────────────────── */

interface NormalizedWrite {
  register: string;
  value: CanonicalValue;
  valueHash: string;
}

interface NormalizedResolution {
  register: string;
  resolvedCandidateIds: string[];
  chosen: ResolutionChosen;
}

interface NormalizedIncomingOp {
  protocolVersion: number;
  mergeRulesVersion: number;
  libraryId: string;
  planId: string;
  opId: string;
  origin: OpOrigin;
  causalContext: CausalContext;
  lamport: number;
  actorMemberId: string;
  writes: NormalizedWrite[];
  resolution?: NormalizedResolution;
  payloadHash: string;
}

const ENVELOPE_KEYS = [
  'protocolVersion',
  'mergeRulesVersion',
  'libraryId',
  'planId',
  'opId',
  'replicaId',
  'replicaSeq',
  'causalContext',
  'lamport',
  'actorMemberId',
  'writes',
  'resolution',
  'payloadHash',
] as const;

function parseResolutionShape(raw: unknown): NormalizedResolution {
  if (!isPlainObject(raw)) throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution 必须是普通对象');
  for (const key of Object.keys(raw)) {
    if (key !== 'register' && key !== 'resolvedCandidateIds' && key !== 'chosen') {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, `resolution 不允许字段 ${key}`);
    }
  }
  if (!hasOwn(raw, 'register') || !hasOwn(raw, 'resolvedCandidateIds') || !hasOwn(raw, 'chosen')) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution 缺少必填字段');
  }
  const register = raw['register'];
  if (typeof register !== 'string' || !isCanonicalIdentifier(register)) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.register 必须是非空 NFC 寄存器路径');
  }
  try {
    parseRegisterPath(register);
  } catch {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.register 不是合法寄存器路径', { register });
  }

  const rawIds = raw['resolvedCandidateIds'];
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.resolvedCandidateIds 必须是非空数组');
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of rawIds) {
    if (!isCanonicalIdentifier(item)) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 元素必须是非空 NFC 字符串');
    }
    if (seen.has(item)) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 不能包含重复 ID', { opId: item });
    }
    seen.add(item);
    ids.push(item);
  }

  const rawChosen = raw['chosen'];
  if (!isPlainObject(rawChosen)) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen 必须是普通对象');
  }
  const chosenKeys = Object.keys(rawChosen);
  if (chosenKeys.length !== 1) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen 必须且只能包含 candidateId 或 value');
  }
  const chosenKey = chosenKeys[0];
  if (chosenKey === 'candidateId') {
    const candidateId = rawChosen['candidateId'];
    if (!isCanonicalIdentifier(candidateId)) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen.candidateId 必须是非空 NFC 字符串');
    }
    return { register, resolvedCandidateIds: ids, chosen: { candidateId } };
  }
  if (chosenKey === 'value') {
    if (!hasOwn(rawChosen, 'value') || rawChosen['value'] === undefined) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen.value 不能是 undefined');
    }
    try {
      const value = canonicalizeValue(rawChosen['value']);
      return { register, resolvedCandidateIds: ids, chosen: { value } };
    } catch (error) {
      if (error instanceof CanonicalError) {
        throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, `resolution.chosen.value 非法：${error.message}`);
      }
      throw error;
    }
  }
  throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen 只允许 candidateId 或 value');
}

function validateIncomingOp(state: MergeState, raw: unknown): NormalizedIncomingOp {
  if (!isPlainObject(raw)) throw opError(SYNC_ERROR_CODES.INVALID_OP, '操作信封必须是普通对象');

  // 1) 协议与合并规则版本优先判断。
  const protocolVersion = raw['protocolVersion'];
  if (typeof protocolVersion !== 'number') {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'protocolVersion 必须是数字');
  }
  if (protocolVersion !== SYNC_PROTOCOL_VERSION) {
    throw opError(
      SYNC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
      `不支持的同步协议版本：${String(protocolVersion)}`,
      { protocolVersion },
    );
  }
  const mergeRulesVersion = raw['mergeRulesVersion'];
  if (typeof mergeRulesVersion !== 'number') {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'mergeRulesVersion 必须是数字');
  }
  if (mergeRulesVersion !== SYNC_MERGE_RULES_VERSION) {
    throw opError(
      SYNC_ERROR_CODES.UNSUPPORTED_MERGE_RULES_VERSION,
      `不支持的合并规则版本：${String(mergeRulesVersion)}`,
      { mergeRulesVersion },
    );
  }
  if (protocolVersion !== state.protocolVersion || mergeRulesVersion !== state.mergeRulesVersion) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, '操作版本与合并状态版本不一致');
  }

  for (const key of Object.keys(raw)) {
    if (!(ENVELOPE_KEYS as readonly string[]).includes(key)) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, `操作信封不允许字段 ${key}`);
    }
  }
  for (const key of ENVELOPE_KEYS) {
    if (key === 'resolution') continue;
    if (!hasOwn(raw, key)) throw opError(SYNC_ERROR_CODES.INVALID_OP, `操作信封缺少字段 ${key}`);
  }

  const libraryId = assertIdentifier(raw['libraryId'], 'libraryId');
  if (libraryId !== state.libraryId) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, '操作不属于当前账号计划库', {
      expected: state.libraryId,
      actual: libraryId,
    });
  }
  const planId = assertIdentifier(raw['planId'], 'planId');
  if (state.scopePlanId !== undefined && planId !== state.scopePlanId) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, '计划作用域状态只接受目标计划的操作', {
      scopePlanId: state.scopePlanId,
      planId,
    });
  }
  const opId = assertIdentifier(raw['opId'], 'opId');
  const replicaId = assertIdentifier(raw['replicaId'], 'replicaId');
  const replicaSeq = raw['replicaSeq'];
  if (typeof replicaSeq !== 'number' || !Number.isSafeInteger(replicaSeq) || replicaSeq < 1) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'replicaSeq 必须是正整数');
  }
  const actorMemberId = assertIdentifier(raw['actorMemberId'], 'actorMemberId');
  const lamport = raw['lamport'];
  if (typeof lamport !== 'number' || !Number.isSafeInteger(lamport) || lamport < 1) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'lamport 必须是正整数');
  }

  // 2) 因果上下文与自副本前缀连续约束。
  const rawContext = raw['causalContext'];
  if (!isPlainObject(rawContext)) {
    throw opError(SYNC_ERROR_CODES.INVALID_CAUSAL_CONTEXT, 'causalContext 必须是普通对象');
  }
  for (const key of Object.keys(rawContext)) {
    if (key !== 'frontier' && key !== 'sparse') {
      throw opError(SYNC_ERROR_CODES.INVALID_CAUSAL_CONTEXT, `causalContext 不允许字段 ${key}`);
    }
  }
  if (!hasOwn(rawContext, 'frontier') || !hasOwn(rawContext, 'sparse')) {
    throw opError(SYNC_ERROR_CODES.INVALID_CAUSAL_CONTEXT, 'causalContext 必须包含 frontier 与 sparse');
  }
  const causalContext = normalizeCausalContext(rawContext as unknown as CausalContext);
  if (!causalContextSatisfiesOwnSequence(causalContext, replicaId, replicaSeq)) {
    throw opError(
      SYNC_ERROR_CODES.NON_SEQUENTIAL_REPLICA_SEQ,
      '因果上下文不满足作者自身前缀连续约束',
      { replicaId, replicaSeq },
    );
  }

  // 3) 写入列表：非空、唯一、按路径字节序严格排序、寄存器路径与值均合法。
  const rawWrites = raw['writes'];
  if (!Array.isArray(rawWrites) || rawWrites.length === 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'writes 必须是非空数组');
  }
  const writes: NormalizedWrite[] = [];
  const seenRegisters = new Set<string>();
  for (const item of rawWrites) {
    if (!isPlainObject(item)) throw opError(SYNC_ERROR_CODES.INVALID_OP, 'write 必须是普通对象');
    for (const key of Object.keys(item)) {
      if (key !== 'register' && key !== 'value') {
        throw opError(SYNC_ERROR_CODES.INVALID_OP, `write 不允许字段 ${key}`);
      }
    }
    if (!hasOwn(item, 'register') || !hasOwn(item, 'value')) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, 'write 必须包含 register 与 value');
    }
    const register = item['register'];
    if (typeof register !== 'string') {
      throw opError(SYNC_ERROR_CODES.INVALID_REGISTER_PATH, 'write.register 必须是字符串');
    }
    if (seenRegisters.has(register)) {
      throw opError(SYNC_ERROR_CODES.DUPLICATE_WRITE, '同一操作重复写入同一寄存器', { register });
    }
    seenRegisters.add(register);
    const validation = validateRegisterValue(register, item['value']);
    if (!validation.ok) {
      throw opError(validation.code, validation.message, { register });
    }
    writes.push({
      register: validation.path,
      value: validation.value,
      valueHash: validation.valueHash,
    });
  }
  for (let i = 1; i < writes.length; i += 1) {
    const previous = writes[i - 1];
    const current = writes[i];
    if (!previous || !current) continue;
    if (compareUtf8(previous.register, current.register) >= 0) {
      throw opError(
        SYNC_ERROR_CODES.UNSORTED_WRITES,
        'writes 必须按寄存器路径 UTF-8 字节序严格排序',
        { previous: previous.register, current: current.register },
      );
    }
  }

  // 4) 解决载荷形状。
  let resolution: NormalizedResolution | undefined;
  if (hasOwn(raw, 'resolution') && raw['resolution'] !== undefined) {
    resolution = parseResolutionShape(raw['resolution']);
  }

  // 5) 载荷哈希：域分隔哈希覆盖去掉 payloadHash 的规范信封。
  const payloadHash = raw['payloadHash'];
  if (typeof payloadHash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(payloadHash)) {
    throw opError(SYNC_ERROR_CODES.PAYLOAD_HASH_MISMATCH, 'payloadHash 缺失或格式不合法');
  }
  const hashBase: Record<string, unknown> = {
    protocolVersion,
    mergeRulesVersion,
    libraryId,
    planId,
    opId,
    replicaId,
    replicaSeq,
    causalContext: {
      frontier: rawContext['frontier'],
      sparse: rawContext['sparse'],
    },
    lamport,
    actorMemberId,
    writes: writes.map((write) => ({ register: write.register, value: write.value })),
  };
  if (resolution) {
    hashBase['resolution'] = {
      register: resolution.register,
      resolvedCandidateIds: resolution.resolvedCandidateIds,
      chosen:
        'candidateId' in resolution.chosen
          ? { candidateId: resolution.chosen.candidateId }
          : { value: resolution.chosen.value },
    };
  }
  let expectedPayloadHash: string;
  try {
    expectedPayloadHash = computePayloadHash(hashBase);
  } catch (error) {
    if (error instanceof CanonicalError) {
      throw opError(SYNC_ERROR_CODES.INVALID_OP, `信封无法规范化：${error.message}`);
    }
    throw error;
  }
  if (payloadHash !== expectedPayloadHash) {
    throw opError(SYNC_ERROR_CODES.PAYLOAD_HASH_MISMATCH, '操作载荷哈希与信封内容不一致', {
      expected: expectedPayloadHash,
      actual: payloadHash,
    });
  }

  return {
    protocolVersion,
    mergeRulesVersion,
    libraryId,
    planId,
    opId,
    origin: { replicaId, replicaSeq },
    causalContext,
    lamport,
    actorMemberId,
    writes,
    ...(resolution ? { resolution } : {}),
    payloadHash,
  };
}

/* ── 操作应用 ────────────────────────────────────────────── */

function validateResolutionAgainstState(
  state: MergeState,
  op: NormalizedIncomingOp,
): void {
  const resolution = op.resolution;
  if (!resolution) return;
  if (op.writes.length !== 1) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, '解决操作必须且只能写入一个寄存器');
  }
  const write = op.writes[0];
  if (!write || write.register !== resolution.register) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, '解决操作声明的寄存器与实际写入不一致', {
      declared: resolution.register,
      written: write?.register,
    });
  }

  for (const candidateId of resolution.resolvedCandidateIds) {
    const meta = getOwn(state.appliedOps, candidateId);
    if (!meta) {
      throw opError(
        SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE,
        '解决操作引用了未知候选操作',
        { candidateId, planId: op.planId, register: resolution.register },
      );
    }
    if (meta.planId !== op.planId) {
      throw opError(
        SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE,
        '被解决候选不属于当前计划',
        {
          candidateId,
          planId: op.planId,
          candidatePlanId: meta.planId,
          register: resolution.register,
        },
      );
    }
    const registerWrite = meta.writes.find((entry) => entry.register === resolution.register);
    if (!registerWrite) {
      throw opError(
        SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE,
        '被解决候选并非目标寄存器的写入',
        { candidateId, planId: op.planId, register: resolution.register },
      );
    }
    if (!isOriginCoveredByContext(op.causalContext, meta.origin)) {
      throw opError(
        SYNC_ERROR_CODES.RESOLUTION_NOT_COVERED,
        '被解决候选未被解决操作的因果上下文覆盖',
        { candidateId, planId: op.planId, register: resolution.register },
      );
    }
  }

  if ('candidateId' in resolution.chosen) {
    const chosenId = resolution.chosen.candidateId;
    if (!resolution.resolvedCandidateIds.includes(chosenId)) {
      throw opError(
        SYNC_ERROR_CODES.INVALID_RESOLUTION,
        '选定的候选 ID 必须包含在 resolvedCandidateIds 中',
        { chosenCandidateId: chosenId },
      );
    }
    const meta = getOwn(state.appliedOps, chosenId);
    if (!meta || meta.planId !== op.planId) {
      throw opError(SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE, '选定候选不属于当前计划', {
        candidateId: chosenId,
        planId: op.planId,
        candidatePlanId: meta?.planId,
        register: resolution.register,
      });
    }
    const registerWrite = meta.writes.find((entry) => entry.register === resolution.register);
    if (!registerWrite) {
      throw opError(SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE, '选定候选不是目标寄存器的写入', {
        candidateId: chosenId,
        planId: op.planId,
        register: resolution.register,
      });
    }
    if (registerWrite.valueHash !== write.valueHash) {
      throw opError(
        SYNC_ERROR_CODES.CHOSEN_VALUE_MISMATCH,
        '选定候选的值与解决操作写入值不一致',
        { chosenCandidateId: chosenId },
      );
    }
  } else {
    const chosenHash = hashCanonicalValue(resolution.chosen.value);
    if (chosenHash !== write.valueHash) {
      throw opError(
        SYNC_ERROR_CODES.CHOSEN_VALUE_MISMATCH,
        '显式选定值与解决操作写入值不一致',
      );
    }
  }
}

function validateLamportAgainstContext(
  state: MergeState,
  op: NormalizedIncomingOp,
): void {
  let maxDependencyLamport = 0;
  let hydratedMaxLamport: number | null = null;
  const trustedOrigins = new Set<string>();
  for (const meta of Object.values(state.appliedOps)) {
    const key = originKey(meta.origin);
    trustedOrigins.add(key);
    if (meta.hydrated === true) {
      // 水合元数据没有逐操作 Lamport；读取时统一记为快照 maxLamport 作为保守上界。
      hydratedMaxLamport = Math.max(hydratedMaxLamport ?? 0, meta.lamport);
    }
    if (isOriginCoveredByContext(op.causalContext, meta.origin) && meta.lamport > maxDependencyLamport) {
      maxDependencyLamport = meta.lamport;
    }
  }

  // 上下文包含快照已压缩、当前状态没有逐操作历史的来源点时，
  // 用对应计划历史（或快照水合时的 maxLamport）作保守下界。
  // 注意不能直接使用已被后续并发操作抬高的 state.maxLamport，否则先离线生成、
  // 后落地远端并发操作的待发操作会被误判为 Lamport 非单调。
  const unknownOrigins: OpOrigin[] = [];
  const seenUnknown = new Set<string>();
  const recordUnknown = (origin: OpOrigin): void => {
    const key = originKey(origin);
    if (trustedOrigins.has(key) || seenUnknown.has(key)) return;
    // 计划作用域状态只对本计划知识内的来源点负责；范围外（其他计划）来源点忽略。
    if (state.scopePlanId !== undefined && !isOriginKnown(state.knowledge, origin)) return;
    seenUnknown.add(key);
    unknownOrigins.push(origin);
  };
  for (const replicaId of Object.keys(op.causalContext.frontier)) {
    const target = getOwn(op.causalContext.frontier, replicaId) ?? 0;
    for (let seq = 1; seq <= target; seq += 1) {
      recordUnknown({ replicaId, replicaSeq: seq });
    }
  }
  for (const dot of op.causalContext.sparse) {
    recordUnknown(dot);
  }

  let requiredMax = maxDependencyLamport;
  if (unknownOrigins.length > 0) {
    let unknownHistoryBound: number | null = null;
    if (state.planHistory) {
      let maxPlanBound = 0;
      let allClassified = true;
      for (const origin of unknownOrigins) {
        let originBound: number | null = null;
        for (const history of Object.values(state.planHistory)) {
          if (isOriginKnown(history.knowledge, origin)) {
            originBound = Math.max(originBound ?? 0, history.maxLamport);
          }
        }
        if (originBound === null) {
          allClassified = false;
          break;
        }
        maxPlanBound = Math.max(maxPlanBound, originBound);
      }
      if (allClassified) unknownHistoryBound = maxPlanBound;
    }
    if (unknownHistoryBound === null) {
      unknownHistoryBound = hydratedMaxLamport ?? state.maxLamport;
    }
    requiredMax = Math.max(maxDependencyLamport, unknownHistoryBound);
  }
  if (op.lamport <= requiredMax) {
    throw opError(
      SYNC_ERROR_CODES.LAMPORT_NOT_MONOTONIC,
      '操作 Lamport 深度必须大于其因果依赖的最大 Lamport 深度',
      { lamport: op.lamport, requiredGreaterThan: requiredMax },
    );
  }
}

/** 应用单个操作；校验失败或延迟时不修改状态，成功时原子更新。 */
export function applyOp(state: MergeState, rawOp: SyncOp): ApplyOpResult {
  let op: NormalizedIncomingOp;
  try {
    op = validateIncomingOp(state, rawOp);
  } catch (error) {
    if (error instanceof SyncKernelError) {
      return { status: 'invalid', code: error.code, message: error.message };
    }
    throw error;
  }

  // 幂等与操作 ID / 来源点一致性。
  const existingOp = getOwn(state.appliedOps, op.opId);
  if (existingOp) {
    if (sameOrigin(existingOp.origin, op.origin) && existingOp.payloadHash === op.payloadHash) {
      return { status: 'duplicate' };
    }
    return {
      status: 'invalid',
      code: SYNC_ERROR_CODES.OP_ID_REUSE,
      message: '操作 ID 已被不同来源或不同载荷使用',
    };
  }
  const existingOriginKey = originKey(op.origin);
  const existingOriginOpId = getOwn(state.origins, existingOriginKey);
  if (existingOriginOpId !== undefined && existingOriginOpId !== op.opId) {
    return {
      status: 'invalid',
      code: SYNC_ERROR_CODES.ORIGIN_EQUIVOCATION,
      message: '同一副本序号出现了不同操作',
    };
  }

  // 已彻底清除计划上的新操作不再应用（优先于快照知识冲突判断，保证旧计划重放为 orphaned）。
  if (state.purgedPlanIds.includes(op.planId)) {
    return {
      status: 'orphaned',
      code: SYNC_ERROR_CODES.ORPHANED_BY_PURGE,
      message: '操作所属计划已被彻底清除',
    };
  }
  if (isOriginKnown(state.knowledge, op.origin)) {
    return {
      status: 'invalid',
      code: SYNC_ERROR_CODES.ORIGIN_EQUIVOCATION,
      message: '来源点已在知识中（可能来自快照），不能用新操作覆盖',
    };
  }

  // 因果依赖未闭合：延迟，不修改状态。
  // 计划作用域状态仅依赖有序投递（服务端按 library_seq 升序下发，本地发件箱按序重放），
  // 不对范围外其他计划的因果点做等待判定。
  if (state.scopePlanId === undefined) {
    const missing = missingDependencies(op.causalContext, state.knowledge);
    if (missing.length > 0) {
      return { status: 'deferred', missing };
    }
  }

  try {
    validateLamportAgainstContext(state, op);
    validateResolutionAgainstState(state, op);
  } catch (error) {
    if (error instanceof SyncKernelError) {
      return { status: 'invalid', code: error.code, message: error.message };
    }
    throw error;
  }

  // 原子应用：先完整暂存，再一次性写入状态。
  const nextKnowledge = addOriginToKnowledge(state.knowledge, op.origin);
  const existingPlan = getOwn(state.plans, op.planId);
  const nextRegisters: Record<string, Candidate[]> = { ...(existingPlan?.registers ?? {}) };

  for (const write of op.writes) {
    const current = getOwn(nextRegisters, write.register) ?? [];
    const retained = current.filter(
      (candidate) => !isOriginCoveredByContext(op.causalContext, candidate.origin),
    );
    retained.push({
      opId: op.opId,
      origin: cloneOrigin(op.origin),
      value: write.value,
      valueHash: write.valueHash,
    });
    retained.sort(compareCandidatesByOpId);
    setOwn(nextRegisters, write.register, retained);
  }

  setOwn(state.plans, op.planId, { registers: nextRegisters });
  state.knowledge = nextKnowledge;
  setOwn(state.appliedOps, op.opId, {
    opId: op.opId,
    planId: op.planId,
    origin: cloneOrigin(op.origin),
    payloadHash: op.payloadHash,
    lamport: op.lamport,
    writes: op.writes.map((write) => ({ register: write.register, valueHash: write.valueHash })),
  });
  setOwn(state.origins, existingOriginKey, op.opId);
  if (op.lamport > state.maxLamport) state.maxLamport = op.lamport;

  return { status: 'applied' };
}

/** 按给定顺序应用一批操作；延迟操作可随后重试。 */
export function applyOps(state: MergeState, ops: readonly SyncOp[]): ApplyOpResult[] {
  return ops.map((op) => applyOp(state, op));
}

/* ── 操作编写 ────────────────────────────────────────────── */

export interface AuthorOpParams {
  protocolVersion: number;
  mergeRulesVersion: number;
  libraryId: string;
  planId: string;
  replicaId: string;
  replicaSeq: number;
  actorMemberId: string;
  writes: ReadonlyArray<{ register: string; value: unknown }>;
  resolution?: {
    register: string;
    resolvedCandidateIds: readonly string[];
    chosen: { candidateId: string } | { value: unknown };
  };
  knowledge: CausalContext;
  maxLamport: number;
  /** 可显式指定操作 ID（基线/测试）；否则用 UUIDv7 生成。 */
  opId?: string;
}

/** 构造规范且带正确载荷哈希的操作信封。 */
export function authorOp(params: AuthorOpParams): SyncOp {
  assertSupportedVersions(params.protocolVersion, params.mergeRulesVersion);
  const libraryId = assertIdentifier(params.libraryId, 'libraryId');
  const planId = assertIdentifier(params.planId, 'planId');
  const replicaId = assertIdentifier(params.replicaId, 'replicaId');
  const actorMemberId = assertIdentifier(params.actorMemberId, 'actorMemberId');
  const opId =
    params.opId === undefined ? generateUuidV7() : assertIdentifier(params.opId, 'opId');

  if (!Number.isSafeInteger(params.replicaSeq) || params.replicaSeq < 1) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'replicaSeq 必须是正整数');
  }
  if (!Number.isSafeInteger(params.maxLamport) || params.maxLamport < 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'maxLamport 必须是非负安全整数');
  }
  if (params.maxLamport >= Number.MAX_SAFE_INTEGER) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'Lamport 深度已达安全整数上限');
  }

  const causalContext = normalizeCausalContext(params.knowledge);
  if (!causalContextSatisfiesOwnSequence(causalContext, replicaId, params.replicaSeq)) {
    throw opError(
      SYNC_ERROR_CODES.NON_SEQUENTIAL_REPLICA_SEQ,
      '因果上下文必须恰好覆盖自副本前序序号且不含自副本稀疏点',
      { replicaId, replicaSeq: params.replicaSeq },
    );
  }

  if (!Array.isArray(params.writes) || params.writes.length === 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, 'writes 必须是非空数组');
  }
  const writes: NormalizedWrite[] = [];
  const seenRegisters = new Set<string>();
  for (const item of params.writes) {
    if (!isPlainObject(item)) throw opError(SYNC_ERROR_CODES.INVALID_OP, 'write 必须是对象');
    const register = item['register'];
    if (typeof register !== 'string') {
      throw opError(SYNC_ERROR_CODES.INVALID_REGISTER_PATH, 'write.register 必须是字符串');
    }
    if (seenRegisters.has(register)) {
      throw opError(SYNC_ERROR_CODES.DUPLICATE_WRITE, '同一操作重复写入同一寄存器', { register });
    }
    seenRegisters.add(register);
    const validation = validateRegisterValue(register, item['value']);
    if (!validation.ok) throw opError(validation.code, validation.message, { register });
    writes.push({ register: validation.path, value: validation.value, valueHash: validation.valueHash });
  }
  writes.sort((a, b) => compareUtf8(a.register, b.register));

  let resolution: NormalizedResolution | undefined;
  if (params.resolution !== undefined) {
    const raw: Record<string, unknown> = params.resolution as unknown as Record<string, unknown>;
    if (!isPlainObject(raw)) throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution 必须是普通对象');
    const register = assertIdentifier(raw['register'], 'resolution.register', SYNC_ERROR_CODES.INVALID_RESOLUTION);
    try {
      parseRegisterPath(register);
    } catch {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.register 不是合法寄存器路径');
    }
    if (writes.length !== 1 || writes[0]?.register !== register) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, '解决操作必须且只能写入声明的一个寄存器');
    }
    const rawIds = raw['resolvedCandidateIds'];
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 必须是非空数组');
    }
    const ids: string[] = [];
    const seenIds = new Set<string>();
    for (const id of rawIds) {
      if (!isCanonicalIdentifier(id)) {
        throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 元素必须是非空 NFC 字符串');
      }
      if (seenIds.has(id)) {
        throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 不能重复', { opId: id });
      }
      seenIds.add(id);
      ids.push(id);
    }
    ids.sort(compareUtf8);

    const chosenRaw = raw['chosen'];
    if (!isPlainObject(chosenRaw)) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen 必须是对象');
    }
    const chosenKeys = Object.keys(chosenRaw);
    if (chosenKeys.length !== 1) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen 必须且只能包含 candidateId 或 value');
    }
    if (chosenKeys[0] === 'candidateId') {
      const candidateId = assertIdentifier(
        chosenRaw['candidateId'],
        'resolution.chosen.candidateId',
        SYNC_ERROR_CODES.INVALID_RESOLUTION,
      );
      resolution = { register, resolvedCandidateIds: ids, chosen: { candidateId } };
    } else if (chosenKeys[0] === 'value') {
      if (chosenRaw['value'] === undefined) {
        throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen.value 不能是 undefined');
      }
      let chosenValue: CanonicalValue;
      try {
        chosenValue = canonicalizeValue(chosenRaw['value']);
      } catch (error) {
        if (error instanceof CanonicalError) {
          throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, `resolution.chosen.value 非法：${error.message}`);
        }
        throw error;
      }
      resolution = { register, resolvedCandidateIds: ids, chosen: { value: chosenValue } };
    } else {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolution.chosen 只允许 candidateId 或 value');
    }
  }

  const lamport = params.maxLamport + 1;
  const hashBase: Record<string, unknown> = {
    protocolVersion: params.protocolVersion,
    mergeRulesVersion: params.mergeRulesVersion,
    libraryId,
    planId,
    opId,
    replicaId,
    replicaSeq: params.replicaSeq,
    causalContext,
    lamport,
    actorMemberId,
    writes: writes.map((write) => ({ register: write.register, value: write.value })),
  };
  if (resolution) {
    hashBase['resolution'] = {
      register: resolution.register,
      resolvedCandidateIds: resolution.resolvedCandidateIds,
      chosen:
        'candidateId' in resolution.chosen
          ? { candidateId: resolution.chosen.candidateId }
          : { value: resolution.chosen.value },
    };
  }
  const payloadHash = computePayloadHash(hashBase);

  const op: SyncOp = {
    protocolVersion: params.protocolVersion,
    mergeRulesVersion: params.mergeRulesVersion,
    libraryId,
    planId,
    opId,
    replicaId,
    replicaSeq: params.replicaSeq,
    causalContext,
    lamport,
    actorMemberId,
    writes: writes.map((write) => ({ register: write.register, value: write.value })),
    ...(resolution
      ? {
          resolution: {
            register: resolution.register,
            resolvedCandidateIds: resolution.resolvedCandidateIds,
            chosen:
              'candidateId' in resolution.chosen
                ? { candidateId: resolution.chosen.candidateId }
                : { value: resolution.chosen.value },
          },
        }
      : {}),
    payloadHash,
  };
  return op;
}

export interface AuthorResolutionParams {
  planId: string;
  replicaId: string;
  replicaSeq: number;
  actorMemberId: string;
  register: string;
  /** 必须与当前活跃候选 ID 集合完全相等。 */
  resolvedCandidateIds: readonly string[];
  chosenCandidateId?: string;
  chosenValue?: unknown;
  knowledge?: CausalContext;
  maxLamport?: number;
  opId?: string;
  libraryId?: string;
  protocolVersion?: number;
  mergeRulesVersion?: number;
}

/**
 * 基于当前合并状态编写解决操作：
 * 声明的候选集必须恰好等于目标寄存器当前活跃候选集合；
 * 选定候选必须活跃（取其值），或给出显式值；写入恰好一个寄存器。
 */
export function authorResolution(state: MergeState, params: AuthorResolutionParams): SyncOp {
  if (state.scopePlanId !== undefined && params.planId !== state.scopePlanId) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, '计划作用域状态只能为目标计划编写解决操作', {
      scopePlanId: state.scopePlanId,
      planId: params.planId,
    });
  }
  const descriptorPath = parseRegisterPath(params.register).path;

  const activePlan = getOwn(state.plans, params.planId);
  const activeCandidates =
    (activePlan ? getOwn(activePlan.registers, descriptorPath) : undefined) ?? [];
  const activeIds = activeCandidates.map((candidate) => candidate.opId).sort(compareUtf8);
  if (activeIds.length === 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, '目标寄存器当前没有可解决的候选', {
      planId: params.planId,
      register: descriptorPath,
    });
  }

  if (!Array.isArray(params.resolvedCandidateIds) || params.resolvedCandidateIds.length === 0) {
    throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 必须是非空数组');
  }
  const declaredIds: string[] = [];
  const declaredSet = new Set<string>();
  for (const id of params.resolvedCandidateIds) {
    if (!isCanonicalIdentifier(id)) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 元素必须是非空 NFC 字符串');
    }
    if (declaredSet.has(id)) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, 'resolvedCandidateIds 不能重复', { opId: id });
    }
    declaredSet.add(id);
    declaredIds.push(id);
  }
  const declaredSorted = [...declaredIds].sort(compareUtf8);
  if (
    declaredSorted.length !== activeIds.length ||
    declaredSorted.some((id, index) => id !== activeIds[index])
  ) {
    throw opError(
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
      'resolvedCandidateIds 必须与当前活跃候选集合完全一致',
      { activeIds, declared: declaredSorted },
    );
  }

  const hasCandidateId = params.chosenCandidateId !== undefined;
  const hasChosenValue = params.chosenValue !== undefined;
  if (hasCandidateId === hasChosenValue) {
    throw opError(
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
      '必须且只能提供 chosenCandidateId 或 chosenValue 之一',
    );
  }

  let chosenValue: CanonicalValue;
  let chosen: { candidateId: string } | { value: CanonicalValue };
  if (hasCandidateId) {
    const candidateId = params.chosenCandidateId;
    if (!isCanonicalIdentifier(candidateId) || !declaredSet.has(candidateId)) {
      throw opError(
        SYNC_ERROR_CODES.INVALID_RESOLUTION,
        'chosenCandidateId 必须是当前活跃候选之一',
        { chosenCandidateId: String(candidateId) },
      );
    }
    const candidate = activeCandidates.find((entry) => entry.opId === candidateId);
    if (!candidate) {
      throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, '选定候选不存在', { chosenCandidateId: candidateId });
    }
    chosenValue = candidate.value;
    chosen = { candidateId };
  } else {
    try {
      chosenValue = canonicalizeValue(params.chosenValue);
    } catch (error) {
      if (error instanceof CanonicalError) {
        throw opError(SYNC_ERROR_CODES.INVALID_RESOLUTION, `chosenValue 非法：${error.message}`);
      }
      throw error;
    }
    chosen = { value: chosenValue };
  }

  return authorOp({
    protocolVersion: params.protocolVersion ?? state.protocolVersion,
    mergeRulesVersion: params.mergeRulesVersion ?? state.mergeRulesVersion,
    libraryId: params.libraryId ?? state.libraryId,
    planId: params.planId,
    replicaId: params.replicaId,
    replicaSeq: params.replicaSeq,
    actorMemberId: params.actorMemberId,
    writes: [{ register: descriptorPath, value: chosenValue }],
    resolution: {
      register: descriptorPath,
      resolvedCandidateIds: declaredSorted,
      chosen,
    },
    knowledge: params.knowledge ?? state.knowledge,
    maxLamport: params.maxLamport ?? state.maxLamport,
    ...(params.opId !== undefined ? { opId: params.opId } : {}),
  });
}

/* ── 冲突与投影 ──────────────────────────────────────────── */

function buildConflict(planId: string, register: string, candidates: readonly Candidate[]): Conflict {
  const sorted = [...candidates].sort(compareCandidatesByOpId);
  return {
    planId,
    register,
    conflictId: computeConflictId({
      planId,
      register,
      opIds: sorted.map((candidate) => candidate.opId),
    }),
    candidates: sorted.map((candidate) => cloneConflictCandidate(candidate)),
  };
}

/** 列举全部冲突，按 planId、register 字节序排序；候选按 opId 字节序排序，不替用户选值。 */
export function listConflicts(state: MergeState): Conflict[] {
  const conflicts: Conflict[] = [];
  for (const planId of sortedPlanIds(state)) {
    const plan = getOwn(state.plans, planId);
    if (!plan) continue;
    for (const register of sortedRegisterKeys(plan.registers)) {
      const candidates = getOwn(plan.registers, register) ?? [];
      if (candidates.length >= 2) conflicts.push(buildConflict(planId, register, candidates));
    }
  }
  return conflicts;
}

function projectRegister(candidates: readonly Candidate[] | undefined): ProjectedRegister {
  if (!candidates || candidates.length === 0) {
    return { status: 'absent', candidates: [] };
  }
  const sorted = [...candidates].sort(compareCandidatesByOpId).map(cloneConflictCandidate);
  if (sorted.length === 1) {
    const only = sorted[0];
    if (!only) return { status: 'absent', candidates: [] };
    return {
      status: 'resolved',
      value: cloneCanonicalValue(only.value),
      valueHash: only.valueHash,
      candidates: sorted,
    };
  }
  return {
    status: 'conflict',
    candidates: sorted,
  };
}

/** 读取任意寄存器投影；不存在的寄存器返回 `absent`。 */
export function getProjectedRegister(projection: PlanProjection, register: string): ProjectedRegister {
  return getOwn(projection.registers, register) ?? { status: 'absent', candidates: [] };
}

/** 投影单个计划的通用寄存器解析、冲突、派生生命周期与生效版本状态。 */
export function projectPlan(state: MergeState, planId: string): PlanProjection {
  const plan = getOwn(state.plans, planId);
  const registers: Record<string, ProjectedRegister> = {};
  const resolvedValues: Record<string, CanonicalValue> = {};
  const conflicts: Conflict[] = [];

  if (plan) {
    for (const register of sortedRegisterKeys(plan.registers)) {
      const candidates = getOwn(plan.registers, register) ?? [];
      if (candidates.length === 0) continue;
      const projected = projectRegister(candidates);
      setOwn(registers, register, projected);
      if (projected.status === 'resolved') {
        setOwn(resolvedValues, register, cloneCanonicalValue(projected.value ?? null));
      } else if (projected.status === 'conflict') {
        conflicts.push(buildConflict(planId, register, candidates));
      }
    }
  }

  // 派生生命周期（plan/lifecycle）。
  const lifecycleReg = getOwn(registers, 'plan/lifecycle');
  let lifecycle: PlanLifecycleStatus;
  let deleted = false;
  if (!lifecycleReg || lifecycleReg.status === 'absent') {
    lifecycle = 'absent';
  } else if (lifecycleReg.status === 'conflict') {
    lifecycle = 'conflict';
  } else {
    deleted = lifecycleDeleted(lifecycleReg.value ?? null);
    lifecycle = deleted ? 'deleted' : 'alive';
  }

  // 派生生效版本（plan/activeVersionId -> itineraryVersion/<id>/content 与 lifecycle）。
  const pointerReg = getOwn(registers, 'plan/activeVersionId');
  let activeVersionId: string | null = null;
  let activeVersionStatus: ActiveVersionStatus = 'none';

  if (pointerReg && pointerReg.status === 'conflict') {
    activeVersionId = null;
    activeVersionStatus = 'conflict';
  } else if (pointerReg && pointerReg.status === 'resolved') {
    const pointerValue = pointerReg.value ?? null;
    if (typeof pointerValue === 'string') {
      activeVersionId = pointerValue;
      const contentReg = getOwn(registers, itineraryVersionRegisterPath(pointerValue, 'content'));
      const versionLifecycleReg = getOwn(
        registers,
        itineraryVersionRegisterPath(pointerValue, 'lifecycle'),
      );
      const contentAbsent = !contentReg || contentReg.status === 'absent';
      const contentConflict = contentReg?.status === 'conflict';
      const lifecycleConflict = versionLifecycleReg?.status === 'conflict';
      const versionDeleted =
        versionLifecycleReg?.status === 'resolved'
          ? lifecycleDeleted(versionLifecycleReg.value ?? null)
          : false;

      if (contentAbsent) {
        activeVersionStatus = 'missing';
      } else if (versionDeleted) {
        activeVersionStatus = 'tombstoned';
      } else if (lifecycleConflict || contentConflict) {
        activeVersionStatus = 'content_conflict';
      } else {
        activeVersionStatus = 'active';
      }
    } else {
      activeVersionId = null;
      activeVersionStatus = 'none';
    }
  }

  return {
    planId,
    registers,
    conflicts,
    resolvedValues,
    lifecycle,
    deleted,
    activeVersionId,
    activeVersionStatus,
  };
}

/* ── 清除与快照 ──────────────────────────────────────────── */

/** 彻底清除计划的候选，标记为 purged，保留已应用历史与知识。 */
export function purgePlan(state: MergeState, planId: string): MergeState {
  const id = assertIdentifier(planId, 'planId');
  if (hasOwn(state.plans, id)) delete state.plans[id];
  if (!state.purgedPlanIds.includes(id)) {
    state.purgedPlanIds.push(id);
    state.purgedPlanIds.sort(compareUtf8);
  }
  return state;
}

/** 导出 JSON 安全的合并快照；知识为完整压缩前沿 + 稀疏集，候选值深拷贝。 */
export function exportSnapshot(state: MergeState): MergeSnapshot {
  const plans: Record<string, { registers: Record<string, Candidate[]> }> = {};
  for (const planId of sortedPlanIds(state)) {
    const plan = getOwn(state.plans, planId);
    if (!plan) continue;
    setOwn(plans, planId, clonePlanForSnapshot(plan));
  }
  const planHistory = buildPlanHistories(state);
  return {
    libraryId: state.libraryId,
    protocolVersion: state.protocolVersion,
    mergeRulesVersion: state.mergeRulesVersion,
    knowledge: normalizeCausalContext(state.knowledge),
    maxLamport: state.maxLamport,
    plans,
    purgedPlanIds: [...state.purgedPlanIds].sort(compareUtf8),
    ...(state.scopePlanId !== undefined ? { scopePlanId: state.scopePlanId } : {}),
    ...(Object.keys(planHistory).length > 0 ? { planHistory } : {}),
  };
}

/**
 * 导出只面向单个共享计划的快照：仅包含目标计划候选、该计划压缩因果历史
 * 与 Lamport 上界；不携带其他计划来源点、库级 maxLamport 或 purgedPlanIds。
 */
export function exportPlanSnapshot(state: MergeState, planId: string): MergeSnapshot {
  const id = assertIdentifier(planId, 'planId');
  if (state.scopePlanId !== undefined && state.scopePlanId !== id) {
    throw opError(SYNC_ERROR_CODES.INVALID_OP, '计划作用域状态不能导出其他计划的快照', {
      scopePlanId: state.scopePlanId,
      planId: id,
    });
  }
  const histories = buildPlanHistories(state);
  const history = getOwn(histories, id);
  const knowledge = history ? normalizeCausalContext(history.knowledge) : { frontier: {}, sparse: [] };
  const maxLamport = history?.maxLamport ?? 0;
  const plans: Record<string, { registers: Record<string, Candidate[]> }> = {};
  const plan = getOwn(state.plans, id);
  if (plan) setOwn(plans, id, clonePlanForSnapshot(plan));
  return {
    libraryId: state.libraryId,
    protocolVersion: state.protocolVersion,
    mergeRulesVersion: state.mergeRulesVersion,
    knowledge,
    maxLamport,
    plans,
    purgedPlanIds: [],
    scopePlanId: id,
  };
}


