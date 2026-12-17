/**
 * 首次绑定快照 fork 合并（`SnapshotForkMerge`）。
 *
 * 规则：
 * - 缺失不等于删除：本地缺少的寄存器不产生写入；远端缺少的寄存器写入基线；
 * - 同 ID 计划比较规范化值哈希：与远端任一候选相同则无操作；远端无候选则新增；
 *   远端有候选但都不相同则写入与远端全部存活候选并发的 fork 候选（基线操作不覆盖它们）；
 * - 同 ID 计划若本地 owner 与服务端 owner 不同，只重映射“类型化的成员引用字段”，
 *   不重写自由文本，也不上传本地占位 owner 的成员寄存器；
 * - 基线操作按 `(planId, register)` 字节序排列，使用 `bind:<bindingSessionId>` 副本、
 *   连续序号 1..n、仅含前序基线操作的前沿上下文、Lamport = 序号、确定性 opId；
 * - 同一 bindingSessionId 与输入完全确定；服务端每次预览尝试必须签发新的会话 ID。
 */

import {
  canonicalizeValue,
  compareUtf8,
  computeBaselineOpId,
  computePreviewHash,
  hashCanonicalValue,
  type CanonicalValue,
} from './canonical';
import { SYNC_ERROR_CODES, SyncKernelError } from './errors';
import {
  isCanonicalIdentifier,
  memberRegisterPath,
  validateRegisterValue,
  type RegisterDescriptor,
} from './registers';
import {
  authorOp,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type Candidate,
  type SyncOp,
} from './merge';

export interface RemotePlanEntry {
  ownerMemberId?: string;
  registers: Record<string, Candidate[]>;
}

export interface SnapshotForkMergeInput {
  libraryId: string;
  protocolVersion: number;
  mergeRulesVersion: number;
  bindingSessionId: string;
  localPlans: Record<string, Record<string, unknown>>;
  remotePlans: Record<string, RemotePlanEntry>;
}

export interface ForkMergeStats {
  localPlans: number;
  remoteOnlyPlans: number;
  localOnlyPlans: number;
  sameIdPlans: number;
  baselineOps: number;
  equalRegisters: number;
  localOnlyRegisters: number;
  remappedPlans: number;
  concurrentRegisters: number;
}

export interface ForkMergeResult {
  ops: SyncOp[];
  stats: ForkMergeStats;
  /** 会产生并发冲突的基线寄存器数量（与并发写入数一致）。 */
  conflictsIntroduced: number;
  previewHash: string;
}

interface ParsedLocalRegister {
  path: string;
  descriptor: RegisterDescriptor;
  value: CanonicalValue;
  valueHash: string;
}

interface EffectiveRegister {
  path: string;
  value: CanonicalValue;
  valueHash: string;
}

interface BaselineWrite {
  planId: string;
  register: string;
  value: CanonicalValue;
  actorMemberId: string;
}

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

function forkError(code: (typeof SYNC_ERROR_CODES)[keyof typeof SYNC_ERROR_CODES], message: string, details: Record<string, unknown> = {}): SyncKernelError {
  return new SyncKernelError(code, message, details);
}

function requireIdentifier(value: unknown, label: string, code: Parameters<typeof forkError>[0] = SYNC_ERROR_CODES.INVALID_OP): string {
  if (!isCanonicalIdentifier(value)) {
    throw forkError(code, `${label} 必须是非空 NFC 字符串`);
  }
  return value;
}

function sortedKeys(object: object): string[] {
  return Object.keys(object).sort(compareUtf8);
}

/** 绑定会话对应的基线副本 ID。 */
export function baselineReplicaId(bindingSessionId: string): string {
  return `bind:${bindingSessionId}`;
}

/* ── 本地寄存器解析与 owner 判定 ─────────────────────────── */

function parseLocalPlan(
  planId: string,
  rawRegisters: Record<string, unknown>,
): Map<string, ParsedLocalRegister> {
  if (!isPlainObject(rawRegisters)) {
    throw forkError(SYNC_ERROR_CODES.INVALID_OP, '本地计划的寄存器映射必须是普通对象', { planId });
  }
  const registers = new Map<string, ParsedLocalRegister>();
  for (const path of sortedKeys(rawRegisters)) {
    const result = validateRegisterValue(path, getOwn(rawRegisters, path));
    if (!result.ok) {
      throw forkError(result.code, result.message, { planId, register: path });
    }
    registers.set(result.path, {
      path: result.path,
      descriptor: result.descriptor,
      value: result.value,
      valueHash: result.valueHash,
    });
  }
  return registers;
}

function memberLifecycleIsActive(
  registers: Map<string, ParsedLocalRegister>,
  memberId: string,
): boolean {
  const lifecycle = registers.get(memberRegisterPath(memberId, 'lifecycle'));
  if (!lifecycle) return false;
  const value = lifecycle.value;
  return isPlainObject(value) && value['status'] === 'active';
}

function resolveLocalOwner(
  planId: string,
  registers: Map<string, ParsedLocalRegister>,
): string {
  const owners: string[] = [];
  for (const path of Array.from(registers.keys()).sort(compareUtf8)) {
    const entry = registers.get(path);
    if (!entry) continue;
    if (entry.descriptor.kind !== 'member' || entry.descriptor.field !== 'role') continue;
    if (entry.value !== 'owner') continue;
    if (memberLifecycleIsActive(registers, entry.descriptor.entityId)) {
      owners.push(entry.descriptor.entityId);
    }
  }
  const uniqueOwners = Array.from(new Set(owners)).sort(compareUtf8);
  if (uniqueOwners.length === 0) {
    throw forkError(SYNC_ERROR_CODES.MISSING_LOCAL_OWNER, '本地计划缺少 active 状态的所有者成员', {
      planId,
    });
  }
  if (uniqueOwners.length > 1) {
    throw forkError(SYNC_ERROR_CODES.MULTIPLE_LOCAL_OWNERS, '本地计划存在多个 active 状态的所有者成员', {
      planId,
      owners: uniqueOwners,
    });
  }
  return uniqueOwners[0] as string;
}

/* ── owner 重映射（仅类型化成员引用字段） ─────────────────── */

function remapItineraryContent(
  value: CanonicalValue,
  localOwnerId: string,
  remoteOwnerId: string,
): CanonicalValue {
  if (!isPlainObject(value)) return value;
  if (getOwn(value, 'createdByMemberId') !== localOwnerId) return value;
  const clone: Record<string, unknown> = {};
  for (const key of sortedKeys(value)) {
    setOwn(clone, key, key === 'createdByMemberId' ? remoteOwnerId : getOwn(value, key));
  }
  return canonicalizeValue(clone);
}

function remapExpenseRevision(
  value: CanonicalValue,
  localOwnerId: string,
  remoteOwnerId: string,
  context: { planId: string; register: string },
): CanonicalValue {
  if (!isPlainObject(value)) return value;
  const clone: Record<string, unknown> = {};
  for (const key of sortedKeys(value)) setOwn(clone, key, getOwn(value, key));

  if (getOwn(clone, 'payerId') === localOwnerId) setOwn(clone, 'payerId', remoteOwnerId);

  const participants = getOwn(value, 'participants');
  if (Array.isArray(participants)) {
    const mapped: string[] = [];
    const seen = new Set<string>();
    for (const participant of participants) {
      if (typeof participant !== 'string') continue;
      const id = participant === localOwnerId ? remoteOwnerId : participant;
      if (seen.has(id)) continue;
      seen.add(id);
      mapped.push(id);
    }
    setOwn(clone, 'participants', mapped);
  }

  const shares = getOwn(value, 'shares');
  if (isPlainObject(shares)) {
    const hasLocal = hasOwn(shares, localOwnerId);
    const hasRemote = hasOwn(shares, remoteOwnerId);
    if (hasLocal && hasRemote) {
      throw forkError(
        SYNC_ERROR_CODES.OWNER_MEMBER_ID_COLLISION,
        '本地 owner 重映射时分摊键发生冲突',
        { ...context, localOwnerId, remoteOwnerId },
      );
    }
    const mappedShares: Record<string, CanonicalValue> = {};
    for (const key of sortedKeys(shares)) {
      const nextKey = key === localOwnerId ? remoteOwnerId : key;
      setOwn(mappedShares, nextKey, getOwn(shares, key) ?? null);
    }
    setOwn(clone, 'shares', mappedShares);
  }

  return canonicalizeValue(clone);
}

function remapRegisterValue(
  entry: ParsedLocalRegister,
  localOwnerId: string,
  remoteOwnerId: string,
  planId: string,
): CanonicalValue {
  const descriptor = entry.descriptor;
  if (descriptor.kind === 'itineraryVersion' && descriptor.field === 'content') {
    return remapItineraryContent(entry.value, localOwnerId, remoteOwnerId);
  }
  if (descriptor.kind === 'expense' && descriptor.field === 'revision') {
    return remapExpenseRevision(entry.value, localOwnerId, remoteOwnerId, {
      planId,
      register: entry.path,
    });
  }
  return entry.value;
}

function applyOwnerRemap(
  planId: string,
  registers: Map<string, ParsedLocalRegister>,
  localOwnerId: string,
  remoteOwnerId: string,
): EffectiveRegister[] {
  // 本地若存在另一个 ID 等于服务端 owner 的成员，重映射会造成两个成员合并。
  for (const entry of registers.values()) {
    if (
      entry.descriptor.kind === 'member' &&
      entry.descriptor.entityId === remoteOwnerId
    ) {
      throw forkError(
        SYNC_ERROR_CODES.OWNER_MEMBER_ID_COLLISION,
        '本地计划已存在与服务端 owner 同 ID 的另一成员',
        { planId, remoteOwnerId },
      );
    }
  }

  const effective: EffectiveRegister[] = [];
  for (const path of Array.from(registers.keys()).sort(compareUtf8)) {
    const entry = registers.get(path);
    if (!entry) continue;
    // 本地占位 owner 的成员寄存器不上传，服务端 owner 成员保持不变。
    if (entry.descriptor.kind === 'member' && entry.descriptor.entityId === localOwnerId) {
      continue;
    }
    const value = remapRegisterValue(entry, localOwnerId, remoteOwnerId, planId);
    effective.push({
      path: entry.path,
      value,
      valueHash: hashCanonicalValue(value),
    });
  }
  return effective;
}

/* ── 远端候选辅助 ────────────────────────────────────────── */

function remoteCandidateHashes(
  planId: string,
  register: string,
  remoteRegisters: Record<string, unknown>,
): string[] {
  if (!hasOwn(remoteRegisters, register)) return [];
  const raw = getOwn(remoteRegisters, register);
  if (!Array.isArray(raw)) {
    throw forkError(SYNC_ERROR_CODES.INVALID_OP, '远端寄存器候选必须是数组', { planId, register });
  }
  return raw.map((candidate) => {
    if (!isPlainObject(candidate)) {
      throw forkError(SYNC_ERROR_CODES.INVALID_OP, '远端候选必须是对象', { planId, register });
    }
    const valueHash = candidate['valueHash'];
    if (typeof valueHash === 'string' && valueHash.length > 0) return valueHash;
    return hashCanonicalValue(candidate['value']);
  });
}

/* ── 主入口 ──────────────────────────────────────────────── */

/** 计算首次绑定时的快照 fork 合并结果（纯函数、确定性，无随机数与时间调用）。 */
export function computeSnapshotForkMerge(input: SnapshotForkMergeInput): ForkMergeResult {
  if (!isPlainObject(input)) {
    throw forkError(SYNC_ERROR_CODES.INVALID_OP, 'fork 合并输入必须是普通对象');
  }
  const libraryId = requireIdentifier(input.libraryId, 'libraryId');
  const bindingSessionId = requireIdentifier(input.bindingSessionId, 'bindingSessionId');
  if (input.protocolVersion !== SYNC_PROTOCOL_VERSION) {
    throw forkError(
      SYNC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
      `不支持的同步协议版本：${String(input.protocolVersion)}`,
    );
  }
  if (input.mergeRulesVersion !== SYNC_MERGE_RULES_VERSION) {
    throw forkError(
      SYNC_ERROR_CODES.UNSUPPORTED_MERGE_RULES_VERSION,
      `不支持的合并规则版本：${String(input.mergeRulesVersion)}`,
    );
  }
  if (!isPlainObject(input.localPlans)) {
    throw forkError(SYNC_ERROR_CODES.INVALID_OP, 'localPlans 必须是普通对象');
  }
  if (!isPlainObject(input.remotePlans)) {
    throw forkError(SYNC_ERROR_CODES.INVALID_OP, 'remotePlans 必须是普通对象');
  }

  const localPlanIds = sortedKeys(input.localPlans);
  const remotePlanIds = sortedKeys(input.remotePlans);

  // 先校验全部计划 ID（与操作作者相同的非空 NFC 标识符规则），
  // 即使后续差异为零写入或本地为空也必须在入口失败。
  for (const planId of localPlanIds) {
    if (!isCanonicalIdentifier(planId)) {
      throw forkError(SYNC_ERROR_CODES.INVALID_OP, '本地计划 ID 必须是非空 NFC 字符串', {
        side: 'local',
        planId,
      });
    }
  }
  for (const planId of remotePlanIds) {
    if (!isCanonicalIdentifier(planId)) {
      throw forkError(SYNC_ERROR_CODES.INVALID_OP, '远端计划 ID 必须是非空 NFC 字符串', {
        side: 'remote',
        planId,
      });
    }
  }

  let remoteOnlyPlans = 0;
  for (const planId of remotePlanIds) {
    if (!hasOwn(input.localPlans, planId)) remoteOnlyPlans += 1;
  }

  const writes: BaselineWrite[] = [];
  let localOnlyPlans = 0;
  let sameIdPlans = 0;
  let equalRegisters = 0;
  let localOnlyRegisters = 0;
  let remappedPlans = 0;
  let concurrentRegisters = 0;

  for (const planId of localPlanIds) {
    const parsed = parseLocalPlan(
      planId,
      getOwn(input.localPlans, planId) as Record<string, unknown>,
    );
    const localOwnerId = resolveLocalOwner(planId, parsed);
    const hasRemote = hasOwn(input.remotePlans, planId);

    if (!hasRemote) {
      // 本地独有：保留本地 owner ID，上传全部寄存器。
      localOnlyPlans += 1;
      for (const path of Array.from(parsed.keys()).sort(compareUtf8)) {
        const entry = parsed.get(path);
        if (!entry) continue;
        localOnlyRegisters += 1;
        writes.push({
          planId,
          register: entry.path,
          value: entry.value,
          actorMemberId: localOwnerId,
        });
      }
      continue;
    }

    const remotePlan = getOwn(input.remotePlans, planId);
    if (!isPlainObject(remotePlan)) {
      throw forkError(SYNC_ERROR_CODES.INVALID_OP, '远端计划条目必须是普通对象', { planId });
    }
    sameIdPlans += 1;
    const remoteOwnerId = getOwn(remotePlan, 'ownerMemberId');
    if (!isCanonicalIdentifier(remoteOwnerId)) {
      throw forkError(SYNC_ERROR_CODES.MISSING_REMOTE_OWNER, '同 ID 远端计划缺少 ownerMemberId', {
        planId,
      });
    }
    const remoteRegisters = getOwn(remotePlan, 'registers');
    if (!isPlainObject(remoteRegisters)) {
      throw forkError(SYNC_ERROR_CODES.INVALID_OP, '远端计划 registers 必须是普通对象', { planId });
    }

    let effective: EffectiveRegister[];
    if (localOwnerId === remoteOwnerId) {
      effective = Array.from(parsed.values())
        .sort((a, b) => compareUtf8(a.path, b.path))
        .map((entry) => ({ path: entry.path, value: entry.value, valueHash: entry.valueHash }));
    } else {
      effective = applyOwnerRemap(planId, parsed, localOwnerId, remoteOwnerId);
      remappedPlans += 1;
    }

    for (const entry of effective) {
      const hashes = remoteCandidateHashes(planId, entry.path, remoteRegisters);
      if (hashes.some((hash) => hash === entry.valueHash)) {
        equalRegisters += 1;
        continue;
      }
      if (hashes.length === 0) {
        localOnlyRegisters += 1;
      } else {
        concurrentRegisters += 1;
      }
      writes.push({
        planId,
        register: entry.path,
        value: entry.value,
        actorMemberId: remoteOwnerId,
      });
    }
  }

  // 收集的写入按 (planId, register) 字节序排序。
  writes.sort((a, b) => {
    const byPlan = compareUtf8(a.planId, b.planId);
    return byPlan !== 0 ? byPlan : compareUtf8(a.register, b.register);
  });

  const replicaId = baselineReplicaId(bindingSessionId);
  const ops: SyncOp[] = [];
  for (let index = 0; index < writes.length; index += 1) {
    const write = writes[index];
    if (!write) continue;
    const replicaSeq = index + 1;
    const knowledge =
      replicaSeq === 1
        ? { frontier: {}, sparse: [] }
        : { frontier: { [replicaId]: replicaSeq - 1 }, sparse: [] };
    const opId = computeBaselineOpId({
      protocolVersion: input.protocolVersion,
      mergeRulesVersion: input.mergeRulesVersion,
      libraryId,
      bindingSessionId,
      planId: write.planId,
      register: write.register,
    });
    const op = authorOp({
      protocolVersion: input.protocolVersion,
      mergeRulesVersion: input.mergeRulesVersion,
      libraryId,
      planId: write.planId,
      replicaId,
      replicaSeq,
      actorMemberId: write.actorMemberId,
      writes: [{ register: write.register, value: write.value }],
      knowledge,
      maxLamport: replicaSeq - 1,
      opId,
    });
    ops.push(op);
  }

  const previewHash = computePreviewHash({
    libraryId,
    protocolVersion: input.protocolVersion,
    mergeRulesVersion: input.mergeRulesVersion,
    bindingSessionId,
    ops: ops.map((op) => ({ opId: op.opId, payloadHash: op.payloadHash })),
  });

  return {
    ops,
    stats: {
      localPlans: localPlanIds.length,
      remoteOnlyPlans,
      localOnlyPlans,
      sameIdPlans,
      baselineOps: ops.length,
      equalRegisters,
      localOnlyRegisters,
      remappedPlans,
      concurrentRegisters,
    },
    conflictsIntroduced: concurrentRegisters,
    previewHash,
  };
}

