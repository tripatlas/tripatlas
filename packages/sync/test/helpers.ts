import {
  canonicalizeValue,
  computePayloadHash,
  hashCanonicalValue,
  type CanonicalValue,
} from '../src/canonical';
import {
  attachmentRegisterPath,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  memberRegisterPath,
} from '../src/registers';
import type { Candidate, SyncOp } from '../src/merge';

/** 确定性 PRNG（mulberry32），仅用于测试中的排列与随机数据。 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const a = result[i];
    const b = result[j];
    if (a !== undefined && b !== undefined) {
      result[i] = b;
      result[j] = a;
    }
  }
  return result;
}

export function bytesFromRng(rng: () => number, length: number, offset = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = Math.floor(rng() * 256);
  }
  for (let i = 0; i < Math.min(offset, length); i += 1) {
    bytes[i] = i + 1;
  }
  return bytes;
}

export const SHA_FINGERPRINT_A = `sha256:${'a'.repeat(64)}`;
export const SHA_FINGERPRINT_B = `sha256:${'b'.repeat(64)}`;
export const SHA_ATTACHMENT = `sha256:${'c'.repeat(64)}`;

export function lifecycle(deleted = false, deletedAt: string | null = null): Record<string, unknown> {
  return { deleted, deletedAt };
}

export function memberProfile(displayName = 'Alice', seq = 0): Record<string, unknown> {
  return { displayName, seq };
}

export function itineraryContent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Trip Version',
    dayCount: 2,
    data: { contract_version: '2.0', title: 'Trip' },
    phases: [{ id: 'phase-1', title: 'Phase 1' }],
    fingerprint: SHA_FINGERPRINT_A,
    contractVersion: '2.0',
    rendererVersion: '1.5',
    source: 'manual',
    importLevel: 'L2',
    note: null,
    createdByMemberId: null,
    ...overrides,
  };
}

export function expenseRevision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    occurredOn: '2026-01-02',
    phaseId: null,
    phaseAuto: true,
    category: '餐饮',
    paymentMethod: '微信',
    payerId: 'm-owner',
    amountCents: 12000,
    amountCnyCents: 12000,
    currency: 'CNY',
    fxRate: null,
    unitBasis: 'per_person',
    unitPriceCents: 6000,
    quantity: '2',
    splitMode: 'equal',
    participants: ['m-owner', 'm-other'],
    shares: { 'm-owner': 6000, 'm-other': 6000 },
    note: null,
    attachmentIds: [],
    relatedExpenseId: null,
    budgetItemId: null,
    nodeKey: null,
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

export function attachmentMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fileName: 'receipt.png',
    mimeType: 'image/png',
    byteSize: 1024,
    sha256: SHA_ATTACHMENT,
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

export function makeLocalPlan(
  ownerId = 'm-owner',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    [memberRegisterPath(ownerId, 'role')]: 'owner',
    [memberRegisterPath(ownerId, 'lifecycle')]: { status: 'active' },
    [memberRegisterPath(ownerId, 'profile')]: memberProfile('Owner', 0),
    'plan/title': 'Trip',
    ...extra,
  };
}

export function makeRemoteCandidate(
  opId: string,
  value: unknown,
  replicaSeq = 1,
  replicaId = 'srv-replica',
): Candidate {
  const canonical = canonicalizeValue(value);
  return {
    opId,
    origin: { replicaId, replicaSeq },
    value: canonical,
    valueHash: hashCanonicalValue(canonical),
  };
}

/** 为手工构造的异常操作重新封上正确载荷哈希，便于测试结构/因果类失败。 */
export function sealOp(fields: Record<string, unknown>): SyncOp {
  const base: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key !== 'payloadHash') base[key] = value;
  }
  const payloadHash = computePayloadHash(base);
  return { ...base, payloadHash } as unknown as SyncOp;
}

/** 手工构造合法信封的最小字段集合（测试中覆盖局部字段）。 */
export function baseEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: 1,
    mergeRulesVersion: 1,
    libraryId: 'lib-1',
    planId: 'plan-1',
    opId: 'op-base',
    replicaId: 'replica-a',
    replicaSeq: 1,
    causalContext: { frontier: {}, sparse: [] },
    lamport: 1,
    actorMemberId: 'm-owner',
    writes: [{ register: 'plan/title', value: 'Trip' }],
    ...overrides,
  };
}

export function registerFixture(planId: string, ownerId: string): Record<string, unknown> {
  return {
    [memberRegisterPath(ownerId, 'role')]: 'owner',
    [memberRegisterPath(ownerId, 'lifecycle')]: { status: 'active' },
    [itineraryVersionRegisterPath(`${planId}-v1`, 'content')]: itineraryContent({
      createdByMemberId: ownerId,
    }),
    [expenseRegisterPath(`${planId}-e1`, 'revision')]: expenseRevision({ payerId: ownerId }),
    [attachmentRegisterPath(`${planId}-a1`, 'meta')]: attachmentMeta(),
  };
}

export function hashValue(value: unknown): string {
  return hashCanonicalValue(value);
}

export function canonical(value: unknown): CanonicalValue {
  return canonicalizeValue(value);
}

/** 以自有数据属性构造对象，允许 `__proto__` 等原型同名键作为普通键。 */
export function ownRecord<T>(entries: ReadonlyArray<readonly [string, T]>): Record<string, T> {
  const record: Record<string, T> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(record, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return record;
}

/** 只读自有属性，测试中避免原型链干扰。 */
export function ownValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function hasOwnKey(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}
