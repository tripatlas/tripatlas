/**
 * 点状因果上下文（压缩前沿 + 稀疏已应用集）与确定性拓扑线性化。
 *
 * 模型：
 * - 每个操作有一个来源点 `OpOrigin = (replicaId, replicaSeq)`；
 * - 知识由每个副本的连续前沿 `frontier[replicaId]` 与前沿之外的稀疏点 `sparse[]` 表示；
 * - 操作信封携带作者写作时的知识作为因果上下文，因此所有被该操作看见的写入都成为其依赖。
 *
 * 作者约束（前缀连续）：操作写作时自己的因果上下文必须满足
 * `frontier[ownReplica] === replicaSeq - 1` 且稀疏集中不能包含自己的副本点。
 * 若某副本的操作被永久拒绝或依赖被阻塞，继续用同一副本号写作会留下序号空洞，
 * 因此必须换用新的 `replicaId` 重新开始书写；本模块不自动改写副本身份。
 */

import { compareUtf8 } from './canonical';
import { SYNC_ERROR_CODES, SyncKernelError } from './errors';

/** 操作的来源点：副本 ID 与副本内连续序号（从 1 开始）。 */
export interface OpOrigin {
  replicaId: string;
  replicaSeq: number;
}

/** 点状因果上下文：压缩前沿 + 稀疏点。 */
export interface CausalContext {
  frontier: Record<string, number>;
  sparse: OpOrigin[];
}

/** 线性化所需的最小操作形状。 */
export interface CausalOp {
  opId: string;
  replicaId: string;
  replicaSeq: number;
  causalContext: CausalContext;
  lamport: number;
}

export interface LinearizeResult<T extends CausalOp> {
  /** 按确定性 Kahn 顺序排好的就绪操作。 */
  ordered: T[];
  /** 仍有缺失依赖（或来源点已知）而无法排入的操作，保持输入顺序。 */
  unresolved: T[];
}

function invalidCausal(message: string, details: Record<string, unknown> = {}): SyncKernelError {
  return new SyncKernelError(SYNC_ERROR_CODES.INVALID_CAUSAL_CONTEXT, message, details);
}

function isNonEmptyNfc(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value !== value.normalize('NFC')) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function ownValue<T>(record: Record<string, T>, key: string): T | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  return record[key];
}

/**
 * 读取前沿中某副本的序号；只认自有属性，避免 `constructor` / `toString` /
 * `__proto__` 等副本 ID 命中对象原型链上的属性。
 */
function frontierSeq(frontier: Record<string, number>, replicaId: string): number {
  const value = ownValue(frontier, replicaId);
  return typeof value === 'number' ? value : 0;
}

/** 校验单个来源点。 */
export function validateOrigin(value: unknown): OpOrigin {
  if (!isPlainObject(value)) throw invalidCausal('来源点必须是普通对象');
  const replicaId = value['replicaId'];
  const replicaSeq = value['replicaSeq'];
  if (!isNonEmptyNfc(replicaId)) throw invalidCausal('replicaId 必须是非空 NFC 字符串');
  if (
    typeof replicaSeq !== 'number' ||
    !Number.isSafeInteger(replicaSeq) ||
    replicaSeq < 1
  ) {
    throw invalidCausal('replicaSeq 必须是正整数', { replicaId });
  }
  return { replicaId, replicaSeq };
}

/**
 * 规范化因果上下文：
 * - 校验 frontier 键/值为非负安全整数，丢弃值为 0 的条目；
 * - 校验 sparse 中每个来源点合法；
 * - 去重、丢弃已被前沿覆盖的稀疏点；
 * - frontier 键按 UTF-8 字节序排列，sparse 按 `(replicaId 字节序, replicaSeq)` 排列。
 */
export function normalizeCausalContext(context: CausalContext): CausalContext {
  if (!isPlainObject(context)) throw invalidCausal('因果上下文必须是普通对象');
  for (const key of Object.keys(context)) {
    if (key !== 'frontier' && key !== 'sparse') {
      throw invalidCausal(`因果上下文不允许字段 ${key}`);
    }
  }
  const rawFrontier = context.frontier;
  const rawSparse = context.sparse;
  if (!isPlainObject(rawFrontier)) throw invalidCausal('causalContext.frontier 必须是普通对象');
  if (!Array.isArray(rawSparse)) throw invalidCausal('causalContext.sparse 必须是数组');

  const frontierEntries: Array<[string, number]> = [];
  for (const key of Object.keys(rawFrontier)) {
    if (!isNonEmptyNfc(key)) throw invalidCausal('frontier 副本 ID 必须是非空 NFC 字符串');
    const value = ownValue(rawFrontier, key);
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw invalidCausal('frontier 值必须是非负安全整数', { replicaId: key });
    }
    if (value > 0) frontierEntries.push([key, value]);
  }
  frontierEntries.sort((a, b) => compareUtf8(a[0], b[0]));

  const frontier: Record<string, number> = {};
  for (const [key, value] of frontierEntries) {
    Object.defineProperty(frontier, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  const seen = new Set<string>();
  const sparse: OpOrigin[] = [];
  for (const raw of rawSparse) {
    const origin = validateOrigin(raw);
    if (origin.replicaSeq <= frontierSeq(frontier, origin.replicaId)) continue;
    const key = originKey(origin);
    if (seen.has(key)) continue;
    seen.add(key);
    sparse.push(origin);
  }
  sparse.sort((a, b) => {
    const byReplica = compareUtf8(a.replicaId, b.replicaId);
    return byReplica !== 0 ? byReplica : a.replicaSeq - b.replicaSeq;
  });

  return { frontier, sparse };
}

/** 来源点的无歧义映射键，适合放入普通对象。 */
export function originKey(origin: OpOrigin): string {
  return `${encodeURIComponent(origin.replicaId)}#${origin.replicaSeq}`;
}

/** 两个来源点是否相同。 */
export function sameOrigin(a: OpOrigin, b: OpOrigin): boolean {
  return a.replicaId === b.replicaId && a.replicaSeq === b.replicaSeq;
}

/** 来源点是否已被知识覆盖。 */
export function isOriginKnown(knowledge: CausalContext, origin: OpOrigin): boolean {
  if (origin.replicaSeq <= frontierSeq(knowledge.frontier, origin.replicaId)) return true;
  return knowledge.sparse.some((dot) => sameOrigin(dot, origin));
}

/** 某个来源点是否被给定因果上下文覆盖（即该上下文看见了它）。 */
export function isOriginCoveredByContext(context: CausalContext, origin: OpOrigin): boolean {
  return isOriginKnown(context, origin);
}

/**
 * 把来源点加入知识：已在知识中则原样返回规范化副本；
 * 恰好接续前沿则推进前沿并吸收后续连续稀疏点；否则进入稀疏集。
 */
export function addOriginToKnowledge(knowledge: CausalContext, origin: OpOrigin): CausalContext {
  const validated = validateOrigin(origin);
  const normalized = normalizeCausalContext(knowledge);
  if (isOriginKnown(normalized, validated)) return normalized;

  const frontier: Record<string, number> = { ...normalized.frontier };
  const sparse = normalized.sparse.filter((dot) => !sameOrigin(dot, validated));
  const current = frontierSeq(frontier, validated.replicaId);

  if (validated.replicaSeq === current + 1) {
    let next = validated.replicaSeq;
    // 吸收该副本后续连续稀疏点。
    for (;;) {
      const index = sparse.findIndex(
        (dot) => dot.replicaId === validated.replicaId && dot.replicaSeq === next + 1,
      );
      if (index < 0) break;
      sparse.splice(index, 1);
      next += 1;
    }
    Object.defineProperty(frontier, validated.replicaId, {
      value: next,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    sparse.push(validated);
  }

  return normalizeCausalContext({ frontier, sparse });
}

/**
 * 由一组来源点构造最小的因果知识上下文：
 * 每个副本从 1 起连续已知的序号进入 frontier，其余进入 sparse。
 */
export function causalContextFromOrigins(origins: Iterable<OpOrigin>): CausalContext {
  const seqsByReplica = new Map<string, Set<number>>();
  for (const raw of origins) {
    const origin = validateOrigin(raw);
    let seqs = seqsByReplica.get(origin.replicaId);
    if (!seqs) {
      seqs = new Set<number>();
      seqsByReplica.set(origin.replicaId, seqs);
    }
    seqs.add(origin.replicaSeq);
  }
  const frontier: Record<string, number> = {};
  const sparse: OpOrigin[] = [];
  for (const replicaId of [...seqsByReplica.keys()].sort(compareUtf8)) {
    const seqs = [...(seqsByReplica.get(replicaId) ?? [])].sort((a, b) => a - b);
    let contiguous = 0;
    for (const seq of seqs) {
      if (seq !== contiguous + 1) break;
      contiguous = seq;
    }
    if (contiguous > 0) {
      Object.defineProperty(frontier, replicaId, {
        value: contiguous,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    for (const seq of seqs) {
      if (seq > contiguous) sparse.push({ replicaId, replicaSeq: seq });
    }
  }
  return normalizeCausalContext({ frontier, sparse });
}

/** 检查上下文是否已被知识完整覆盖（内部快速路径，输入均假定已规范化）。 */
function contextCoveredByKnowledge(context: CausalContext, knowledge: CausalContext): boolean {
  for (const replicaId of Object.keys(context.frontier)) {
    const target = frontierSeq(context.frontier, replicaId);
    const known = frontierSeq(knowledge.frontier, replicaId);
    if (known >= target) continue;
    for (let seq = known + 1; seq <= target; seq += 1) {
      if (!isOriginKnown(knowledge, { replicaId, replicaSeq: seq })) return false;
    }
  }
  for (const dot of context.sparse) {
    if (!isOriginKnown(knowledge, dot)) return false;
  }
  return true;
}

/** 计算上下文中隐含但知识尚未覆盖的全部来源点，按 `(replicaId 字节序, replicaSeq)` 排序。 */
export function missingDependencies(context: CausalContext, knowledge: CausalContext): OpOrigin[] {
  const normalizedContext = normalizeCausalContext(context);
  const normalizedKnowledge = normalizeCausalContext(knowledge);
  const missing: OpOrigin[] = [];
  const seen = new Set<string>();

  const pushIfMissing = (origin: OpOrigin): void => {
    if (isOriginKnown(normalizedKnowledge, origin)) return;
    const key = originKey(origin);
    if (seen.has(key)) return;
    seen.add(key);
    missing.push(origin);
  };

  const replicaIds = Object.keys(normalizedContext.frontier);
  for (const replicaId of replicaIds) {
    const target = frontierSeq(normalizedContext.frontier, replicaId);
    const known = frontierSeq(normalizedKnowledge.frontier, replicaId);
    for (let seq = known + 1; seq <= target; seq += 1) {
      pushIfMissing({ replicaId, replicaSeq: seq });
    }
  }
  for (const dot of normalizedContext.sparse) {
    pushIfMissing(dot);
  }

  missing.sort((a, b) => {
    const byReplica = compareUtf8(a.replicaId, b.replicaId);
    return byReplica !== 0 ? byReplica : a.replicaSeq - b.replicaSeq;
  });
  return missing;
}

/** 上下文是否已完全被知识覆盖。 */
export function contextIsKnown(context: CausalContext, knowledge: CausalContext): boolean {
  const normalizedContext = normalizeCausalContext(context);
  const normalizedKnowledge = normalizeCausalContext(knowledge);
  return contextCoveredByKnowledge(normalizedContext, normalizedKnowledge);
}

/**
 * 校验操作的作者前缀连续约束：自副本前沿必须正好是 `replicaSeq - 1`，
 * 且稀疏集不包含自副本点。调用前上下文应已可规范化。
 */
export function causalContextSatisfiesOwnSequence(
  context: CausalContext,
  replicaId: string,
  replicaSeq: number,
): boolean {
  if (!isNonEmptyNfc(replicaId) || !Number.isSafeInteger(replicaSeq) || replicaSeq < 1) {
    return false;
  }
  let normalized: CausalContext;
  try {
    normalized = normalizeCausalContext(context);
  } catch {
    return false;
  }
  const ownFrontier = frontierSeq(normalized.frontier, replicaId);
  if (ownFrontier !== replicaSeq - 1) return false;
  return !normalized.sparse.some((dot) => dot.replicaId === replicaId);
}

/**
 * 确定性 Kahn 拓扑线性化：
 * - 依赖 = 操作因果上下文隐含的全部来源点；
 * - 就绪集按 `(lamport, opId 字节序)` 取最小；
 * - 初始知识可覆盖快照已包含的来源点；来源点已在初始知识中的操作不会重复排入，
 *   与仍缺依赖的操作一起留在 `unresolved`。
 */
export function linearizeOps<T extends CausalOp>(
  ops: readonly T[],
  initialKnowledge: CausalContext,
): LinearizeResult<T> {
  let knowledge = normalizeCausalContext(initialKnowledge);
  const seenOpIds = new Set<string>();
  const seenOrigins = new Set<string>();

  const prepared = ops.map((op) => {
    if (typeof op.opId !== 'string' || !isNonEmptyNfc(op.opId)) {
      throw invalidCausal('操作 ID 必须是非空 NFC 字符串');
    }
    if (seenOpIds.has(op.opId)) throw invalidCausal('线性化输入存在重复操作 ID', { opId: op.opId });
    seenOpIds.add(op.opId);
    const origin = validateOrigin({ replicaId: op.replicaId, replicaSeq: op.replicaSeq });
    const key = originKey(origin);
    if (seenOrigins.has(key)) throw invalidCausal('线性化输入存在重复来源点', { opId: op.opId });
    seenOrigins.add(key);
    if (typeof op.lamport !== 'number' || !Number.isSafeInteger(op.lamport) || op.lamport < 1) {
      throw invalidCausal('操作 Lamport 深度必须是正整数', { opId: op.opId });
    }
    return {
      op,
      origin,
      context: normalizeCausalContext(op.causalContext),
    };
  });

  const remaining = new Set<number>(prepared.map((_, index) => index));
  const ordered: T[] = [];

  for (;;) {
    let bestIndex = -1;
    for (const index of remaining) {
      const entry = prepared[index];
      if (!entry) continue;
      if (isOriginKnown(knowledge, entry.origin)) continue;
      if (!contextCoveredByKnowledge(entry.context, knowledge)) continue;
      if (bestIndex < 0) {
        bestIndex = index;
        continue;
      }
      const best = prepared[bestIndex];
      if (!best) continue;
      if (entry.op.lamport < best.op.lamport) {
        bestIndex = index;
      } else if (
        entry.op.lamport === best.op.lamport &&
        compareUtf8(entry.op.opId, best.op.opId) < 0
      ) {
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    const chosen = prepared[bestIndex];
    if (!chosen) break;
    remaining.delete(bestIndex);
    ordered.push(chosen.op);
    knowledge = addOriginToKnowledge(knowledge, chosen.origin);
  }

  const unresolved = prepared.filter((_, index) => remaining.has(index)).map((entry) => entry.op);
  return { ordered, unresolved };
}
