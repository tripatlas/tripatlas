import { describe, expect, it } from 'vitest';
import { compareUtf8, computeConflictId, hashCanonicalValue } from '../src/canonical';
import {
  addOriginToKnowledge,
  isOriginKnown,
  originKey,
  type CausalContext,
  type OpOrigin,
} from '../src/causal';
import { SYNC_ERROR_CODES, SyncKernelError } from '../src/errors';
import {
  authorOp,
  authorResolution,
  applyOp,
  applyOps,
  createMergeState,
  exportSnapshot,
  getProjectedRegister,
  listConflicts,
  projectPlan,
  purgePlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type CreateMergeStateInput,
  type MergeState,
  type SyncOp,
} from '../src/merge';
import {
  attachmentRegisterPath,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  memberRegisterPath,
} from '../src/registers';
import {
  baseEnvelope,
  expenseRevision,
  hasOwnKey,
  itineraryContent,
  lifecycle,
  mulberry32,
  ownRecord,
  ownValue,
  shuffle,
  sealOp,
  SHA_FINGERPRINT_A,
} from './helpers';

const LIB = 'lib-1';
const PLAN = 'plan-1';
const ACTOR = 'm-owner';
const EMPTY: CausalContext = { frontier: {}, sparse: [] };

function freshState(overrides: Partial<CreateMergeStateInput> = {}): MergeState {
  return createMergeState({ libraryId: LIB, ...overrides });
}

function cloneState(state: MergeState): MergeState {
  return JSON.parse(JSON.stringify(state)) as MergeState;
}

function writeOp(
  options: {
    planId?: string;
    replicaId: string;
    replicaSeq: number;
    writes: ReadonlyArray<{ register: string; value: unknown }>;
    knowledge: CausalContext;
    maxLamport: number;
    opId: string;
    actorMemberId?: string;
    resolution?: {
      register: string;
      resolvedCandidateIds: readonly string[];
      chosen: { candidateId: string } | { value: unknown };
    };
  },
): SyncOp {
  return authorOp({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    libraryId: LIB,
    planId: options.planId ?? PLAN,
    replicaId: options.replicaId,
    replicaSeq: options.replicaSeq,
    actorMemberId: options.actorMemberId ?? ACTOR,
    writes: options.writes,
    knowledge: options.knowledge,
    maxLamport: options.maxLamport,
    opId: options.opId,
    ...(options.resolution ? { resolution: options.resolution } : {}),
  });
}

function makeTitleConflict(state: MergeState): { a: SyncOp; b: SyncOp } {
  const a = writeOp({
    replicaId: 'rA',
    replicaSeq: 1,
    writes: [{ register: 'plan/title', value: 'A' }],
    knowledge: EMPTY,
    maxLamport: 0,
    opId: 'op-a',
  });
  const b = writeOp({
    replicaId: 'rB',
    replicaSeq: 1,
    writes: [{ register: 'plan/title', value: 'B' }],
    knowledge: EMPTY,
    maxLamport: 0,
    opId: 'op-b',
  });
  expect(applyOp(state, a).status).toBe('applied');
  expect(applyOp(state, b).status).toBe('applied');
  return { a, b };
}

describe('merge kernel basics', () => {
  it('applies an op, records history and projects a resolved register', () => {
    const state = freshState();
    const op = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Hello' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-1',
    });
    expect(op.lamport).toBe(1);
    expect(op.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const result = applyOp(state, op);
    expect(result).toEqual({ status: 'applied' });
    expect(state.knowledge.frontier).toEqual({ rA: 1 });
    expect(state.maxLamport).toBe(1);
    expect(state.origins[originKey({ replicaId: 'rA', replicaSeq: 1 })]).toBe('op-1');
    expect(state.appliedOps['op-1']).toMatchObject({
      opId: 'op-1',
      planId: PLAN,
      origin: { replicaId: 'rA', replicaSeq: 1 },
      payloadHash: op.payloadHash,
      lamport: 1,
      writes: [{ register: 'plan/title', valueHash: hashCanonicalValue('Hello') }],
    });

    const projection = projectPlan(state, PLAN);
    expect(getProjectedRegister(projection, 'plan/title')).toMatchObject({
      status: 'resolved',
      value: 'Hello',
      valueHash: hashCanonicalValue('Hello'),
    });
    expect(projection.resolvedValues['plan/title']).toBe('Hello');
    expect(projection.lifecycle).toBe('absent');
    expect(projection.deleted).toBe(false);
    expect(projection.activeVersionId).toBeNull();
    expect(projection.activeVersionStatus).toBe('none');
    expect(listConflicts(state)).toEqual([]);

    // JSON 往返克隆可用。
    const cloned = cloneState(state);
    expect(applyOp(cloned, op)).toEqual({ status: 'duplicate' });
    expect(exportSnapshot(cloned)).toEqual(exportSnapshot(state));

    // 重复投递不改变状态。
    const before = JSON.stringify(state);
    expect(applyOp(state, op)).toEqual({ status: 'duplicate' });
    expect(JSON.stringify(state)).toBe(before);
  });

  it('projects absent plans safely', () => {
    const state = freshState();
    const projection = projectPlan(state, 'missing-plan');
    expect(projection).toMatchObject({
      planId: 'missing-plan',
      lifecycle: 'absent',
      deleted: false,
      activeVersionId: null,
      activeVersionStatus: 'none',
      conflicts: [],
      resolvedValues: {},
    });
    expect(getProjectedRegister(projection, 'plan/title')).toEqual({ status: 'absent', candidates: [] });
  });

  it('validates versions, envelope structure, paths, values, sorting and hashes', () => {
    const state = freshState();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...baseEnvelope(), protocolVersion: 2 }, SYNC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION],
      [{ ...baseEnvelope(), mergeRulesVersion: 2 }, SYNC_ERROR_CODES.UNSUPPORTED_MERGE_RULES_VERSION],
      [{ ...baseEnvelope(), libraryId: 'other-lib' }, SYNC_ERROR_CODES.INVALID_OP],
      [{ ...baseEnvelope(), libraryId: 'e\u0301' }, SYNC_ERROR_CODES.INVALID_OP],
      [{ ...baseEnvelope(), writes: [] }, SYNC_ERROR_CODES.INVALID_OP],
      [{ ...baseEnvelope(), extra: true }, SYNC_ERROR_CODES.INVALID_OP],
      [{ ...baseEnvelope(), actorMemberId: '' }, SYNC_ERROR_CODES.INVALID_OP],
      [{ ...baseEnvelope(), lamport: 0 }, SYNC_ERROR_CODES.INVALID_OP],
      [
        { ...baseEnvelope(), writes: [{ register: 'plan/owner_user_id', value: 'u' }] },
        SYNC_ERROR_CODES.INVALID_REGISTER_PATH,
      ],
      [
        { ...baseEnvelope(), writes: [{ register: 'plan/travelers', value: -1 }] },
        SYNC_ERROR_CODES.INVALID_REGISTER_VALUE,
      ],
      [
        {
          ...baseEnvelope(),
          writes: [
            { register: 'plan/title', value: 'A' },
            { register: 'plan/title', value: 'B' },
          ],
        },
        SYNC_ERROR_CODES.DUPLICATE_WRITE,
      ],
      [
        {
          ...baseEnvelope(),
          writes: [
            { register: 'plan/title', value: 'A' },
            { register: 'plan/origin', value: 'B' },
          ],
        },
        SYNC_ERROR_CODES.UNSORTED_WRITES,
      ],
      [
        { ...baseEnvelope(), replicaSeq: 2 },
        SYNC_ERROR_CODES.NON_SEQUENTIAL_REPLICA_SEQ,
      ],
      [
        { ...baseEnvelope(), causalContext: { frontier: {}, sparse: [], extra: [] } },
        SYNC_ERROR_CODES.INVALID_CAUSAL_CONTEXT,
      ],
    ];
    for (const [fields, code] of cases) {
      const result = applyOp(state, sealOp(fields));
      expect(result.status).toBe('invalid');
      expect(result.code).toBe(code);
    }

    // 篡改 payload 后哈希不匹配。
    const valid = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Original' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-1',
    });
    const tampered = {
      ...valid,
      writes: [{ register: 'plan/title', value: 'Tampered' }],
    } as SyncOp;
    const tamperedResult = applyOp(state, tampered);
    expect(tamperedResult.status).toBe('invalid');
    expect(tamperedResult.code).toBe(SYNC_ERROR_CODES.PAYLOAD_HASH_MISMATCH);

    // 空状态未被任何无效操作修改。
    expect(state.knowledge).toEqual(EMPTY);
    expect(state.plans).toEqual({});
    expect(state.appliedOps).toEqual({});
  });

  it('rejects duplicate op ids, reused ids and origin equivocation', () => {
    const state = freshState();
    const first = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'One' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a1',
    });
    expect(applyOp(state, first).status).toBe('applied');
    expect(applyOp(state, first).status).toBe('duplicate');

    const reused = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Two' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a1',
    });
    const reuseResult = applyOp(state, reused);
    expect(reuseResult.status).toBe('invalid');
    expect(reuseResult.code).toBe(SYNC_ERROR_CODES.OP_ID_REUSE);

    const equivocation = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Other' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-other',
    });
    const equivocationResult = applyOp(state, equivocation);
    expect(equivocationResult.status).toBe('invalid');
    expect(equivocationResult.code).toBe(SYNC_ERROR_CODES.ORIGIN_EQUIVOCATION);
  });

  it('supports default consecutive replay without duplicate write ordering', () => {
    const state = freshState();
    const op = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [
        { register: 'plan/title', value: 'Title' },
        { register: 'plan/notes', value: 'Notes' },
      ],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-1',
    });
    expect(op.writes.map((write) => write.register)).toEqual(['plan/notes', 'plan/title']);
    expect(applyOp(state, op).status).toBe('applied');
    const projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues['plan/title']).toBe('Title');
    expect(projection.resolvedValues['plan/notes']).toBe('Notes');
  });
});

describe('causal readiness and delivery', () => {
  it('defers ops with missing dependencies and applies them after retry', () => {
    const state = freshState();
    const b1 = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'B1' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-b1',
    });
    const b2 = writeOp({
      replicaId: 'rB',
      replicaSeq: 2,
      writes: [{ register: 'plan/notes', value: 'B2' }],
      knowledge: { frontier: { rB: 1 }, sparse: [] },
      maxLamport: 1,
      opId: 'op-b2',
    });

    const before = JSON.stringify(state);
    const first = applyOp(state, b2);
    expect(first.status).toBe('deferred');
    expect(first.missing).toEqual([{ replicaId: 'rB', replicaSeq: 1 }]);
    expect(JSON.stringify(state)).toBe(before);

    const results = applyOps(state, [b2, b1]);
    expect(results.map((result) => result.status)).toEqual(['deferred', 'applied']);
    expect(applyOp(state, b2)).toEqual({ status: 'applied' });
    const projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues['plan/title']).toBe('B1');
    expect(projection.resolvedValues['plan/notes']).toBe('B2');
  });

  it('removes covered candidates only on the registers the op writes', () => {
    const state = freshState();
    const op1 = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [
        { register: 'plan/title', value: 'T1' },
        { register: 'plan/notes', value: 'N1' },
      ],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-1',
    });
    expect(applyOp(state, op1).status).toBe('applied');

    // op2 看见 op1，但只写 title：notes 上的 op1 候选必须保留。
    const op2 = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'T2' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-2',
    });
    expect(applyOp(state, op2).status).toBe('applied');
    let projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues['plan/title']).toBe('T2');
    expect(projection.resolvedValues['plan/notes']).toBe('N1');
    expect(projection.registers['plan/title']?.candidates.map((c) => c.opId)).toEqual(['op-2']);
    expect(projection.registers['plan/notes']?.candidates.map((c) => c.opId)).toEqual(['op-1']);

    // op3 看见全部但只写 origin：其他寄存器候选不受影响。
    const op3 = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: 'plan/origin', value: 'Origin' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-3',
    });
    expect(applyOp(state, op3).status).toBe('applied');
    projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues['plan/title']).toBe('T2');
    expect(projection.resolvedValues['plan/notes']).toBe('N1');
    expect(projection.resolvedValues['plan/origin']).toBe('Origin');
    expect(listConflicts(state)).toEqual([]);
  });

  it('rejects non-monotonic Lamport depth relative to context dependencies', () => {
    const state = freshState();
    const a1 = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'A1' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a1',
    });
    expect(applyOp(state, a1).status).toBe('applied');

    const lowLamport = sealOp(
      baseEnvelope({
        opId: 'op-low',
        replicaId: 'rB',
        replicaSeq: 1,
        causalContext: { frontier: { rA: 1 }, sparse: [] },
        lamport: 1,
        writes: [{ register: 'plan/notes', value: 'B1' }],
      }),
    );
    const result = applyOp(state, lowLamport);
    expect(result.status).toBe('invalid');
    expect(result.code).toBe(SYNC_ERROR_CODES.LAMPORT_NOT_MONOTONIC);

    const good = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/notes', value: 'B1' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-b1',
    });
    expect(applyOp(state, good).status).toBe('applied');
  });

  it('accepts concurrent lamport after snapshot-style hydration omits compacted origins', () => {
    const state = freshState();
    const a1 = writeOp({
      replicaId: 'rA', replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'A1' }],
      knowledge: EMPTY, maxLamport: 0, opId: 'op-a1',
    });
    expect(applyOp(state, a1).status).toBe('applied');
    const a2 = writeOp({
      replicaId: 'rA', replicaSeq: 2,
      writes: [{ register: 'plan/title', value: 'A2' }],
      knowledge: state.knowledge, maxLamport: state.maxLamport, opId: 'op-a2',
    });
    expect(applyOp(state, a2).status).toBe('applied');
    const b1 = writeOp({
      replicaId: 'rB', replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'B1' }],
      knowledge: state.knowledge, maxLamport: state.maxLamport, opId: 'op-b1',
    });
    expect(applyOp(state, b1).status).toBe('applied');
    // 模拟快照水合：只保留活跃候选的 origins，被覆盖的 rA#1 不在 origins 中但仍在 knowledge 内。
    delete state.origins[originKey({ replicaId: 'rA', replicaSeq: 1 })];
    expect(state.maxLamport).toBe(3);
    const a3 = writeOp({
      replicaId: 'rA', replicaSeq: 3,
      writes: [{ register: 'plan/title', value: 'A3' }],
      knowledge: { frontier: { rA: 2 }, sparse: [] },
      maxLamport: 2,
      opId: 'op-a3',
    });
    expect(a3.lamport).toBe(3);
    expect(applyOp(state, a3).status).toBe('applied');
    expect(listConflicts(state).map((conflict) => conflict.register)).toEqual(['plan/title']);
  });

  it('rejects low-lamport ops depending on snapshot-hydrated origins beyond maxLamport', () => {
    const snapshotKnowledge: CausalContext = { frontier: { rSnap: 3 }, sparse: [] };
    const state = freshState({ knowledge: snapshotKnowledge, maxLamport: 5 });
    const hydratedOrigin = { replicaId: 'rSnap', replicaSeq: 3 } as const;
    state.appliedOps['op-hydrated'] = {
      opId: 'op-hydrated',
      planId: PLAN,
      origin: hydratedOrigin,
      payloadHash: 'hydrated:abc',
      lamport: 5,
      writes: [],
      hydrated: true,
    };
    state.origins[originKey(hydratedOrigin)] = 'op-hydrated';

    const lowEnvelope = sealOp(
      baseEnvelope({
        opId: 'op-low-hydrated',
        replicaId: 'rNew',
        replicaSeq: 1,
        causalContext: snapshotKnowledge,
        lamport: 1,
        writes: [{ register: 'plan/notes', value: 'Low' }],
      }),
    );
    const rejected = applyOp(state, lowEnvelope);
    expect(rejected.status).toBe('invalid');
    expect(rejected.code).toBe(SYNC_ERROR_CODES.LAMPORT_NOT_MONOTONIC);

    const high = writeOp({
      replicaId: 'rNew',
      replicaSeq: 1,
      writes: [{ register: 'plan/notes', value: 'High' }],
      knowledge: snapshotKnowledge,
      maxLamport: state.maxLamport,
      opId: 'op-high-hydrated',
    });
    expect(high.lamport).toBe(6);
    expect(applyOp(state, high).status).toBe('applied');
  });
});

describe('conflicts and candidates', () => {
  it('keeps equal-value concurrent writes as two conflicting candidates', () => {
    const state = freshState();
    const a = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Same' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a',
    });
    const b = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Same' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-b',
    });
    expect(applyOp(state, a).status).toBe('applied');
    expect(applyOp(state, b).status).toBe('applied');

    const candidates = state.plans[PLAN]?.registers['plan/title'] ?? [];
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.opId)).toEqual(['op-a', 'op-b']);
    expect(candidates.every((c) => c.value === 'Same')).toBe(true);

    const conflicts = listConflicts(state);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      planId: PLAN,
      register: 'plan/title',
      conflictId: computeConflictId({ planId: PLAN, register: 'plan/title', opIds: ['op-a', 'op-b'] }),
    });
    expect(conflicts[0]?.candidates.map((c) => c.opId)).toEqual(['op-a', 'op-b']);

    const projection = projectPlan(state, PLAN);
    expect(projection.registers['plan/title']).toMatchObject({ status: 'conflict' });
    expect(projection.registers['plan/title']?.value).toBeUndefined();
    expect(projection.resolvedValues['plan/title']).toBeUndefined();
    expect(projection.conflicts).toEqual(conflicts);
  });

  it('sorts conflicts by planId and register byte-wise, candidates by opId', () => {
    const state = freshState();
    const makeConcurrentPair = (planId: string, register: string, prefix: string): void => {
      const a = writeOp({
        planId,
        replicaId: `${prefix}-ra`,
        replicaSeq: 1,
        writes: [{ register, value: 'A' }],
        knowledge: EMPTY,
        maxLamport: 0,
        opId: `${prefix}-a`,
      });
      const b = writeOp({
        planId,
        replicaId: `${prefix}-rb`,
        replicaSeq: 1,
        writes: [{ register, value: 'B' }],
        knowledge: EMPTY,
        maxLamport: 0,
        opId: `${prefix}-b`,
      });
      expect(applyOp(state, b).status).toBe('applied');
      expect(applyOp(state, a).status).toBe('applied');
    };
    makeConcurrentPair('plan-b', 'plan/title', 'pb-title');
    makeConcurrentPair('plan-a', 'plan/title', 'pa-title');
    makeConcurrentPair('plan-a', 'plan/notes', 'pa-notes');

    const conflicts = listConflicts(state);
    expect(conflicts.map((c) => `${c.planId}:${c.register}`)).toEqual([
      'plan-a:plan/notes',
      'plan-a:plan/title',
      'plan-b:plan/title',
    ]);
    for (const conflict of conflicts) {
      const ids = conflict.candidates.map((c) => c.opId);
      expect(ids).toEqual([...ids].sort(compareUtf8));
    }

    // 投递顺序不同的状态收敛到同一冲突列表与快照。
    const reversed = freshState();
    for (const planId of ['plan-b', 'plan-a']) {
      for (const register of ['plan/notes', 'plan/title']) {
        if (planId === 'plan-b' && register === 'plan/notes') continue;
        const prefix = `${planId === 'plan-a' ? 'pa' : 'pb'}-${register === 'plan/title' ? 'title' : 'notes'}`;
        const a = writeOp({
          planId,
          replicaId: `${prefix}-ra`,
          replicaSeq: 1,
          writes: [{ register, value: 'A' }],
          knowledge: EMPTY,
          maxLamport: 0,
          opId: `${prefix}-a`,
        });
        const b = writeOp({
          planId,
          replicaId: `${prefix}-rb`,
          replicaSeq: 1,
          writes: [{ register, value: 'B' }],
          knowledge: EMPTY,
          maxLamport: 0,
          opId: `${prefix}-b`,
        });
        expect(applyOp(reversed, a).status).toBe('applied');
        expect(applyOp(reversed, b).status).toBe('applied');
      }
    }
    expect(listConflicts(reversed)).toEqual(conflicts);
    expect(exportSnapshot(reversed)).toEqual(exportSnapshot(state));
  });
});

describe('resolution operations', () => {
  it('resolves a conflict by candidate id and requires exact active candidate set', () => {
    const state = freshState();
    makeTitleConflict(state);

    const resolution = authorResolution(state, {
      planId: PLAN,
      replicaId: 'rR',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      register: 'plan/title',
      resolvedCandidateIds: ['op-b', 'op-a'],
      chosenCandidateId: 'op-a',
      opId: 'res-op',
    });
    expect(resolution.resolution).toEqual({
      register: 'plan/title',
      resolvedCandidateIds: ['op-a', 'op-b'],
      chosen: { candidateId: 'op-a' },
    });
    expect(resolution.writes).toEqual([{ register: 'plan/title', value: 'A' }]);
    expect(applyOp(state, resolution)).toEqual({ status: 'applied' });

    const projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues['plan/title']).toBe('A');
    expect(projection.conflicts).toEqual([]);
    expect(projection.registers['plan/title']?.candidates.map((c) => c.opId)).toEqual(['res-op']);

    // 解决后再编辑：新操作覆盖解决候选。
    const edit = writeOp({
      replicaId: 'rD',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Edited' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-edit',
    });
    expect(applyOp(state, edit).status).toBe('applied');
    expect(projectPlan(state, PLAN).resolvedValues['plan/title']).toBe('Edited');
    expect(listConflicts(state)).toEqual([]);
  });

  it('resolves with an explicit chosen value', () => {
    const state = freshState();
    makeTitleConflict(state);
    const resolution = authorResolution(state, {
      planId: PLAN,
      replicaId: 'rR',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      register: 'plan/title',
      resolvedCandidateIds: ['op-a', 'op-b'],
      chosenValue: 'Explicit',
      opId: 'res-op',
    });
    expect(resolution.resolution?.chosen).toEqual({ value: 'Explicit' });
    expect(applyOp(state, resolution).status).toBe('applied');
    expect(projectPlan(state, PLAN).resolvedValues['plan/title']).toBe('Explicit');
  });

  it('validates authorResolution preconditions', () => {
    const state = freshState();
    makeTitleConflict(state);
    const base = {
      planId: PLAN,
      replicaId: 'rR',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      register: 'plan/title',
      resolvedCandidateIds: ['op-a', 'op-b'],
      opId: 'res-op',
    };
    const expectCode = (fn: () => unknown, code: string): void => {
      try {
        fn();
        throw new Error('expected throw');
      } catch (error) {
        expect(error).toBeInstanceOf(SyncKernelError);
        expect((error as SyncKernelError).code).toBe(code);
      }
    };

    expectCode(
      () => authorResolution(state, { ...base, register: 'plan/origin', chosenCandidateId: 'op-a' }),
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
    );
    expectCode(
      () => authorResolution(state, { ...base, resolvedCandidateIds: ['op-a'], chosenCandidateId: 'op-a' }),
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
    );
    expectCode(
      () =>
        authorResolution(state, {
          ...base,
          resolvedCandidateIds: ['op-a', 'op-a', 'op-b'],
          chosenCandidateId: 'op-a',
        }),
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
    );
    expectCode(
      () => authorResolution(state, { ...base, chosenCandidateId: 'op-missing' }),
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
    );
    expectCode(
      () => authorResolution(state, { ...base, chosenCandidateId: 'op-a', chosenValue: 'X' }),
      SYNC_ERROR_CODES.INVALID_RESOLUTION,
    );
    expectCode(() => authorResolution(state, base), SYNC_ERROR_CODES.INVALID_RESOLUTION);
  });

  it('re-conflicts when a third concurrent candidate was not in the resolver context', () => {
    const partial = freshState();
    const a = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'A' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a',
    });
    const b = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'B' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-b',
    });
    const c = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'C' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-c',
    });
    expect(applyOp(partial, a).status).toBe('applied');
    expect(applyOp(partial, b).status).toBe('applied');
    const resolution = authorResolution(partial, {
      planId: PLAN,
      replicaId: 'rR',
      replicaSeq: 1,
      actorMemberId: ACTOR,
      register: 'plan/title',
      resolvedCandidateIds: ['op-a', 'op-b'],
      chosenCandidateId: 'op-a',
      opId: 'res-op',
    });

    for (const order of [
      [c, resolution],
      [resolution, c],
    ]) {
      const state = freshState();
      expect(applyOp(state, a).status).toBe('applied');
      expect(applyOp(state, b).status).toBe('applied');
      for (const op of order) {
        expect(applyOp(state, op)).toEqual({ status: 'applied' });
      }
      const conflicts = listConflicts(state);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]?.candidates.map((candidate) => candidate.opId).sort(compareUtf8)).toEqual([
        'op-c',
        'res-op',
      ]);
      const projection = projectPlan(state, PLAN);
      expect(projection.registers['plan/title']?.status).toBe('conflict');
      expect(projection.resolvedValues['plan/title']).toBeUndefined();
    }
  });

  it('two concurrent resolutions with the same value still conflict', () => {
    const state = freshState();
    makeTitleConflict(state);
    const makeResolution = (replicaId: string, opId: string): SyncOp =>
      authorResolution(state, {
        planId: PLAN,
        replicaId,
        replicaSeq: 1,
        actorMemberId: ACTOR,
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-b'],
        chosenCandidateId: 'op-a',
        opId,
      });
    const resX = makeResolution('rX', 'res-x');
    const resY = makeResolution('rY', 'res-y');
    expect(applyOp(state, resX).status).toBe('applied');
    expect(applyOp(state, resY).status).toBe('applied');
    const conflicts = listConflicts(state);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.candidates.map((c) => c.opId)).toEqual(['res-x', 'res-y']);
    expect(conflicts[0]?.candidates.every((c) => c.value === 'A')).toBe(true);
    expect(projectPlan(state, PLAN).registers['plan/title']?.status).toBe('conflict');
  });

  it('accepts resolving a known history candidate covered by context', () => {
    const state = freshState();
    const a1 = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'A1' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a1',
    });
    expect(applyOp(state, a1).status).toBe('applied');
    const a2 = writeOp({
      replicaId: 'rA',
      replicaSeq: 2,
      writes: [{ register: 'plan/title', value: 'A2' }],
      knowledge: { frontier: { rA: 1 }, sparse: [] },
      maxLamport: 1,
      opId: 'op-a2',
    });
    expect(applyOp(state, a2).status).toBe('applied');
    const b1 = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'B1' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-b1',
    });
    expect(applyOp(state, b1).status).toBe('applied');

    // 声明的是历史候选 a1 与活跃候选 b1；a1 已被 a2 覆盖但仍是已知写入且被上下文覆盖。
    const resolution = writeOp({
      replicaId: 'rR',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'B1' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'res-op',
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a1', 'op-b1'],
        chosen: { candidateId: 'op-b1' },
      },
    });
    expect(applyOp(state, resolution)).toEqual({ status: 'applied' });
    const projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues['plan/title']).toBe('B1');
    expect(projection.conflicts).toEqual([]);
  });

  it('rejects a resolution referencing a same-register candidate from another plan', () => {
    const state = freshState();
    const otherPlanOp = writeOp({
      planId: 'plan-b',
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'From B' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-b',
    });
    expect(applyOp(state, otherPlanOp).status).toBe('applied');
    const planAOp = writeOp({
      planId: PLAN,
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'From A' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a',
    });
    expect(applyOp(state, planAOp).status).toBe('applied');

    // 解决操作属于 plan-1，因果上下文覆盖 plan-b 的 op-b，且 op-b 也写了 plan/title。
    const resolution = writeOp({
      planId: PLAN,
      replicaId: 'rR',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'From B' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'res-cross-plan',
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-b'],
        chosen: { candidateId: 'op-b' },
      },
    });
    const result = applyOp(state, resolution);
    expect(result.status).toBe('invalid');
    expect(result.code).toBe(SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE);
    expect(result.message).toContain('不属于当前计划');

    // 操作未落状态：plan-1 仍只有原候选，plan-b 也不受影响。
    expect(state.plans[PLAN]?.registers['plan/title']?.map((c) => c.opId)).toEqual(['op-a']);
    expect(state.plans['plan-b']?.registers['plan/title']?.map((c) => c.opId)).toEqual(['op-b']);
    expect(state.appliedOps['res-cross-plan']).toBeUndefined();
  });

  it('rejects malformed and inconsistent resolution operations', () => {
    const state = freshState();
    makeTitleConflict(state);
    const conflictContext = state.knowledge;
    const lamport = state.maxLamport + 1;

    const applySealed = (overrides: Record<string, unknown>) =>
      applyOp(
        state,
        sealOp(
          baseEnvelope({
            opId: 'op-sealed',
            replicaId: 'rR',
            replicaSeq: 1,
            causalContext: conflictContext,
            lamport,
            writes: [{ register: 'plan/title', value: 'A' }],
            ...overrides,
          }),
        ),
      );

    const unknown = applySealed({
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-unknown'],
        chosen: { candidateId: 'op-a' },
      },
    });
    expect(unknown).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE,
    });

    const notCovered = applySealed({
      causalContext: { frontier: { rA: 1 }, sparse: [] },
      lamport: 2,
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-b'],
        chosen: { candidateId: 'op-a' },
      },
    });
    expect(notCovered).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.RESOLUTION_NOT_COVERED,
    });

    const chosenNotListed = applySealed({
      writes: [{ register: 'plan/title', value: 'B' }],
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a'],
        chosen: { candidateId: 'op-b' },
      },
    });
    expect(chosenNotListed).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.INVALID_RESOLUTION,
    });

    const chosenValueMismatch = applySealed({
      writes: [{ register: 'plan/title', value: 'B' }],
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-b'],
        chosen: { candidateId: 'op-a' },
      },
    });
    expect(chosenValueMismatch).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.CHOSEN_VALUE_MISMATCH,
    });

    const explicitMismatch = applySealed({
      writes: [{ register: 'plan/title', value: 'B' }],
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-b'],
        chosen: { value: 'C' },
      },
    });
    expect(explicitMismatch).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.CHOSEN_VALUE_MISMATCH,
    });

    const twoWrites = applySealed({
      writes: [
        { register: 'plan/notes', value: 'N' },
        { register: 'plan/title', value: 'A' },
      ],
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-b'],
        chosen: { candidateId: 'op-a' },
      },
    });
    expect(twoWrites).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.INVALID_RESOLUTION,
    });

    const registerMismatch = applySealed({
      resolution: {
        register: 'plan/notes',
        resolvedCandidateIds: ['op-a', 'op-b'],
        chosen: { candidateId: 'op-a' },
      },
    });
    expect(registerMismatch).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.INVALID_RESOLUTION,
    });

    const shapeCases: unknown[] = [
      { register: 'plan/title', resolvedCandidateIds: [], chosen: { candidateId: 'op-a' } },
      {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-a'],
        chosen: { candidateId: 'op-a' },
      },
      {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a'],
        chosen: { candidateId: 'op-a', value: 'A' },
      },
      { register: 'plan/title', resolvedCandidateIds: ['op-a'], chosen: {} },
      { register: 'plan/unknown', resolvedCandidateIds: ['op-a'], chosen: { candidateId: 'op-a' } },
      { register: 'plan/title', resolvedCandidateIds: 'op-a', chosen: { candidateId: 'op-a' } },
    ];
    for (const resolution of shapeCases) {
      expect(applySealed({ resolution })).toMatchObject({
        status: 'invalid',
        code: SYNC_ERROR_CODES.INVALID_RESOLUTION,
      });
    }

    // 候选是其他寄存器的写入。
    const notesOp = writeOp({
      replicaId: 'rN',
      replicaSeq: 1,
      writes: [{ register: 'plan/notes', value: 'N' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-n',
    });
    expect(applyOp(state, notesOp).status).toBe('applied');
    const wrongRegisterCandidate = writeOp({
      replicaId: 'rR',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'A' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-wrong-reg',
      resolution: {
        register: 'plan/title',
        resolvedCandidateIds: ['op-a', 'op-n'],
        chosen: { candidateId: 'op-a' },
      },
    });
    expect(applyOp(state, wrongRegisterCandidate)).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.UNKNOWN_RESOLVED_CANDIDATE,
    });

    // 上述无效操作都未改变活跃候选。
    expect(state.plans[PLAN]?.registers['plan/title']?.map((c) => c.opId)).toEqual([
      'op-a',
      'op-b',
    ]);
  });
});

describe('lifecycle, delete/edit and versions', () => {
  it('keeps concurrent delete and edit without conflict', () => {
    const state = freshState();
    const remove = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/lifecycle', value: lifecycle(true, '2026-01-02T00:00:00.000Z') }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-del',
    });
    const edit = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'Edited' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-edit',
    });
    expect(applyOp(state, remove).status).toBe('applied');
    expect(applyOp(state, edit).status).toBe('applied');
    const projection = projectPlan(state, PLAN);
    expect(projection.lifecycle).toBe('deleted');
    expect(projection.deleted).toBe(true);
    expect(projection.resolvedValues['plan/title']).toBe('Edited');
    expect(projection.conflicts).toEqual([]);

    // 恢复操作是同一 lifecycle 寄存器的新写入。
    const restore = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: 'plan/lifecycle', value: lifecycle(false, null) }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-restore',
    });
    expect(applyOp(state, restore).status).toBe('applied');
    expect(projectPlan(state, PLAN).lifecycle).toBe('alive');
  });

  it('conflicts when two lifecycle writes are concurrent and never drops candidates', () => {
    const state = freshState();
    const remove = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/lifecycle', value: lifecycle(true, '2026-01-02T00:00:00.000Z') }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-del',
    });
    const restore = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/lifecycle', value: lifecycle(false, null) }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-restore',
    });
    expect(applyOp(state, remove).status).toBe('applied');
    expect(applyOp(state, restore).status).toBe('applied');
    const projection = projectPlan(state, PLAN);
    expect(projection.lifecycle).toBe('conflict');
    expect(projection.deleted).toBe(false);
    expect(projection.conflicts.map((c) => c.register)).toEqual(['plan/lifecycle']);
  });

  it('derives active version status deterministically under tombstone and concurrent activation', () => {
    const contentPath = itineraryVersionRegisterPath('v1', 'content');
    const lifecyclePath = itineraryVersionRegisterPath('v1', 'lifecycle');
    const base = freshState();
    const createVersion = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [
        { register: lifecyclePath, value: lifecycle(false, null) },
        {
          register: contentPath,
          value: itineraryContent({ title: 'V1', createdByMemberId: null }),
        },
      ],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-v1',
    });
    expect(applyOp(base, createVersion).status).toBe('applied');

    const tombstone = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: lifecyclePath, value: lifecycle(true, '2026-01-02T00:00:00.000Z') }],
      knowledge: base.knowledge,
      maxLamport: base.maxLamport,
      opId: 'op-tombstone',
    });
    const activate = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: 'plan/activeVersionId', value: 'v1' }],
      knowledge: base.knowledge,
      maxLamport: base.maxLamport,
      opId: 'op-activate',
    });

    const forward = cloneState(base);
    expect(applyOp(forward, tombstone).status).toBe('applied');
    expect(applyOp(forward, activate).status).toBe('applied');
    const backward = cloneState(base);
    expect(applyOp(backward, activate).status).toBe('applied');
    expect(applyOp(backward, tombstone).status).toBe('applied');

    for (const state of [forward, backward]) {
      const projection = projectPlan(state, PLAN);
      expect(projection.activeVersionId).toBe('v1');
      expect(projection.activeVersionStatus).toBe('tombstoned');
      expect(projection.conflicts).toEqual([]);
      // 墓碑不删除版本内容或指针候选。
      expect(projection.resolvedValues[contentPath]).toBeDefined();
      expect(projection.resolvedValues['plan/activeVersionId']).toBe('v1');
    }
    expect(exportSnapshot(forward)).toEqual(exportSnapshot(backward));
    expect(projectPlan(forward, PLAN)).toEqual(projectPlan(backward, PLAN));
  });

  it('projects active version conflicts, missing targets and content conflicts', () => {
    const state = freshState();
    const contentPath = itineraryVersionRegisterPath('v1', 'content');
    const lifecyclePath = itineraryVersionRegisterPath('v1', 'lifecycle');
    const create = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [
        { register: lifecyclePath, value: lifecycle(false, null) },
        { register: contentPath, value: itineraryContent({ title: 'V1' }) },
        { register: 'plan/activeVersionId', value: 'v1' },
      ],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-create',
    });
    expect(applyOp(state, create).status).toBe('applied');
    expect(projectPlan(state, PLAN).activeVersionStatus).toBe('active');

    // 两个并发内容编辑 -> 内容冲突。
    const contentA = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: contentPath, value: itineraryContent({ title: 'V1-A' }) }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-content-a',
    });
    const contentB = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: contentPath, value: itineraryContent({ title: 'V1-B' }) }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-content-b',
    });
    expect(applyOp(state, contentA).status).toBe('applied');
    expect(applyOp(state, contentB).status).toBe('applied');
    let projection = projectPlan(state, PLAN);
    expect(projection.activeVersionId).toBe('v1');
    expect(projection.activeVersionStatus).toBe('content_conflict');

    // 内容冲突不影响指针解析，但另一个目标版本缺失返回 missing。
    const pointerMissing = writeOp({
      replicaId: 'rD',
      replicaSeq: 1,
      writes: [{ register: 'plan/activeVersionId', value: 'v-missing' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-pointer-missing',
    });
    expect(applyOp(state, pointerMissing).status).toBe('applied');
    projection = projectPlan(state, PLAN);
    expect(projection.activeVersionId).toBe('v-missing');
    expect(projection.activeVersionStatus).toBe('missing');

    // 指针并发冲突 -> null / conflict。
    const pointerA = writeOp({
      replicaId: 'rE',
      replicaSeq: 1,
      writes: [{ register: 'plan/activeVersionId', value: 'v1' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-pointer-a',
    });
    const pointerB = writeOp({
      replicaId: 'rF',
      replicaSeq: 1,
      writes: [{ register: 'plan/activeVersionId', value: 'v-missing' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-pointer-b',
    });
    expect(applyOp(state, pointerA).status).toBe('applied');
    expect(applyOp(state, pointerB).status).toBe('applied');
    projection = projectPlan(state, PLAN);
    expect(projection.activeVersionId).toBeNull();
    expect(projection.activeVersionStatus).toBe('conflict');

    // 指针显式为 null / 寄存器缺失 -> none。
    const pointerNull = writeOp({
      replicaId: 'rG',
      replicaSeq: 1,
      writes: [{ register: 'plan/activeVersionId', value: null }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-pointer-null',
    });
    expect(applyOp(state, pointerNull).status).toBe('applied');
    projection = projectPlan(state, PLAN);
    expect(projection.activeVersionId).toBeNull();
    expect(projection.activeVersionStatus).toBe('none');
  });

  it('marks active version content_conflict when version lifecycle conflicts', () => {
    const state = freshState();
    const lifecyclePath = itineraryVersionRegisterPath('v1', 'lifecycle');
    const contentPath = itineraryVersionRegisterPath('v1', 'content');
    const setup = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [
        { register: contentPath, value: itineraryContent() },
        { register: lifecyclePath, value: lifecycle(false, null) },
        { register: 'plan/activeVersionId', value: 'v1' },
      ],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-setup',
    });
    expect(applyOp(state, setup).status).toBe('applied');
    const del = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: lifecyclePath, value: lifecycle(true, '2026-01-02T00:00:00.000Z') }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-del',
    });
    const restore = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: lifecyclePath, value: lifecycle(false, null) }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-restore',
    });
    expect(applyOp(state, del).status).toBe('applied');
    expect(applyOp(state, restore).status).toBe('applied');
    const projection = projectPlan(state, PLAN);
    expect(projection.activeVersionId).toBe('v1');
    expect(projection.activeVersionStatus).toBe('content_conflict');
  });

  it('supports attachment and expense registers and multi-register atomic validation', () => {
    const state = freshState();
    const expensePath = expenseRegisterPath('e1', 'revision');
    const attachPath = attachmentRegisterPath('a1', 'meta');
    const op = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [
        { register: expensePath, value: expenseRevision() },
        {
          register: attachPath,
          value: {
            fileName: 'r.png',
            mimeType: 'image/png',
            byteSize: 10,
            sha256: `sha256:${'d'.repeat(64)}`,
            createdAt: '2026-01-02T00:00:00.000Z',
          },
        },
      ],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-multi',
    });
    expect(applyOp(state, op).status).toBe('applied');
    const projection = projectPlan(state, PLAN);
    expect(projection.resolvedValues[expensePath]).toBeDefined();
    expect(projection.resolvedValues[attachPath]).toBeDefined();

    // 多寄存器操作中任一写入值非法 -> 整条无效，其他寄存器也不落候选。
    const bad = sealOp(
      baseEnvelope({
        opId: 'op-bad-multi',
        libraryId: LIB,
        planId: PLAN,
        replicaId: 'rB',
        replicaSeq: 1,
        causalContext: state.knowledge,
        lamport: 3,
        actorMemberId: ACTOR,
        writes: [
          { register: 'plan/notes', value: 'ok' },
          { register: 'attachment/a2/meta', value: { bad: true } },
        ],
      }),
    );
    const result = applyOp(state, bad);
    expect(result.status).toBe('invalid');
    expect(result.code).toBe(SYNC_ERROR_CODES.INVALID_REGISTER_VALUE);
    expect(projectPlan(state, PLAN).registers['plan/notes']).toBeUndefined();
  });
});

describe('purge and snapshots', () => {
  it('purges plan candidates, keeps history and orphans unapplied old ops', () => {
    const state = freshState();
    const p1 = writeOp({
      planId: PLAN,
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'P1' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-p1',
    });
    const p2 = writeOp({
      planId: 'plan-2',
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'P2' }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-p2',
    });
    expect(applyOp(state, p1).status).toBe('applied');
    expect(applyOp(state, p2).status).toBe('applied');

    purgePlan(state, PLAN);
    expect(state.plans[PLAN]).toBeUndefined();
    expect(state.purgedPlanIds).toEqual([PLAN]);
    expect(state.appliedOps['op-p1']).toBeDefined();
    expect(projectPlan(state, PLAN).registers).toEqual({});
    expect(projectPlan(state, 'plan-2').resolvedValues['plan/title']).toBe('P2');

    // 已应用过的精确重复仍按幂等返回 duplicate（历史保留）。
    expect(applyOp(state, p1)).toEqual({ status: 'duplicate' });

    // 清除后到达的新操作（未记录历史）被孤立拒绝。
    const late = writeOp({
      planId: PLAN,
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: 'plan/notes', value: 'zombie' }],
      knowledge: state.knowledge,
      maxLamport: state.maxLamport,
      opId: 'op-late',
    });
    const lateResult = applyOp(state, late);
    expect(lateResult.status).toBe('orphaned');
    expect(lateResult.code).toBe(SYNC_ERROR_CODES.ORPHANED_BY_PURGE);
    expect(state.plans[PLAN]).toBeUndefined();

    // 从快照恢复的新状态没有已应用历史：重放旧操作返回 orphaned。
    const snapshot = exportSnapshot(state);
    expect(snapshot.purgedPlanIds).toEqual([PLAN]);
    const restored = createMergeState({
      libraryId: snapshot.libraryId,
      protocolVersion: snapshot.protocolVersion,
      mergeRulesVersion: snapshot.mergeRulesVersion,
      knowledge: snapshot.knowledge,
      maxLamport: snapshot.maxLamport,
      purgedPlanIds: snapshot.purgedPlanIds,
    });
    const replay = applyOp(restored, p1);
    expect(replay.status).toBe('orphaned');
    expect(replay.code).toBe(SYNC_ERROR_CODES.ORPHANED_BY_PURGE);
    expect(restored.plans[PLAN]).toBeUndefined();
  });

  it('exports snapshot with normalized frontier and sparse knowledge without loss', () => {
    const snapshotKnowledge: CausalContext = {
      frontier: { rA: 1 },
      sparse: [{ replicaId: 'rB', replicaSeq: 3 }],
    };
    const state = freshState({ knowledge: snapshotKnowledge, maxLamport: 5 });

    // 新操作依赖快照知识并向其追加；Lamport 必须大于快照 maxLamport。
    const op = writeOp({
      replicaId: 'rC',
      replicaSeq: 1,
      writes: [{ register: 'plan/title', value: 'AfterSnapshot' }],
      knowledge: snapshotKnowledge,
      maxLamport: state.maxLamport,
      opId: 'op-after',
    });
    expect(op.causalContext).toEqual(snapshotKnowledge);
    expect(applyOp(state, op).status).toBe('applied');

    const exported = exportSnapshot(state);
    expect(exported.knowledge).toEqual({
      frontier: { rA: 1, rC: 1 },
      sparse: [{ replicaId: 'rB', replicaSeq: 3 }],
    });
    expect(exported.maxLamport).toBe(6);
    expect(exported.plans[PLAN]?.registers['plan/title']?.[0]).toMatchObject({
      opId: 'op-after',
      value: 'AfterSnapshot',
    });

    // 导出知识独立且重复导出稳定，JSON 往返不变。
    exported.knowledge.frontier['rZ'] = 9;
    exported.knowledge.sparse.push({ replicaId: 'rQ', replicaSeq: 1 });
    expect(exportSnapshot(state).knowledge).toEqual({
      frontier: { rA: 1, rC: 1 },
      sparse: [{ replicaId: 'rB', replicaSeq: 3 }],
    });

    const roundTripped = JSON.parse(JSON.stringify(exportSnapshot(state))) as ReturnType<
      typeof exportSnapshot
    >;
    const restored = createMergeState({
      libraryId: roundTripped.libraryId,
      knowledge: roundTripped.knowledge,
      maxLamport: roundTripped.maxLamport,
      purgedPlanIds: roundTripped.purgedPlanIds,
    });
    const restoredSnapshot = exportSnapshot(restored);
    expect(restoredSnapshot.knowledge).toEqual(exportSnapshot(state).knowledge);
    expect(restoredSnapshot.maxLamport).toBe(6);
    expect(restoredSnapshot.plans).toEqual({});

    // 快照知识中的来源点不可被新操作复用。
    const staleOrigin = sealOp(
      baseEnvelope({
        libraryId: LIB,
        planId: PLAN,
        opId: 'op-stale',
        replicaId: 'rA',
        replicaSeq: 1,
        causalContext: EMPTY,
        lamport: 10,
        writes: [{ register: 'plan/notes', value: 'stale' }],
      }),
    );
    const staleResult = applyOp(restored, staleOrigin);
    expect(staleResult.status).toBe('invalid');
    expect(staleResult.code).toBe(SYNC_ERROR_CODES.ORIGIN_EQUIVOCATION);
  });

  it('supports createMergeState validation', () => {
    expect(() => createMergeState({ libraryId: '' })).toThrow(SyncKernelError);
    expect(() => createMergeState({ libraryId: LIB, protocolVersion: 2 })).toThrow(SyncKernelError);
    expect(() => createMergeState({ libraryId: LIB, mergeRulesVersion: 9 })).toThrow(
      SyncKernelError,
    );
    expect(() => createMergeState({ libraryId: LIB, maxLamport: -1 })).toThrow(SyncKernelError);
    expect(() => createMergeState({ libraryId: LIB, knowledge: { frontier: { a: -1 }, sparse: [] } })).toThrow(
      SyncKernelError,
    );
    const state = createMergeState({
      libraryId: LIB,
      purgedPlanIds: ['plan-b', 'plan-a', 'plan-b'],
    });
    expect(state.purgedPlanIds).toEqual(['plan-a', 'plan-b']);
  });
});

describe('prototype-named identifiers', () => {
  const PROTOTYPE_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];

  for (const name of PROTOTYPE_NAMES) {
    it(`applies, projects, lists conflicts, snapshots and purges plan/replica ${name}`, () => {
      const emptyState = freshState();
      expect(projectPlan(emptyState, name).lifecycle).toBe('absent');
      expect(getProjectedRegister(projectPlan(emptyState, name), 'plan/title')).toEqual({
        status: 'absent',
        candidates: [],
      });

      const state = freshState();
      const op1 = writeOp({
        planId: name,
        replicaId: name,
        replicaSeq: 1,
        writes: [{ register: 'plan/title', value: 'First' }],
        knowledge: EMPTY,
        maxLamport: 0,
        opId: `op-1-${name}`,
      });
      expect(applyOp(state, op1)).toEqual({ status: 'applied' });
      expect(hasOwnKey(state.plans, name)).toBe(true);
      expect(Object.getPrototypeOf(state.plans)).toBe(Object.prototype);
      expect(hasOwnKey(state.knowledge.frontier, name)).toBe(true);
      expect(ownValue(state.knowledge.frontier, name)).toBe(1);
      expect(hasOwnKey(state.appliedOps, `op-1-${name}`)).toBe(true);

      // seq >= 2：先验证缺失依赖不会被原型链属性绕过；再按序应用。
      const op2 = writeOp({
        planId: name,
        replicaId: name,
        replicaSeq: 2,
        writes: [{ register: 'plan/notes', value: 'Second' }],
        knowledge: { frontier: ownRecord([[name, 1]]), sparse: [] },
        maxLamport: 1,
        opId: `op-2-${name}`,
      });
      const fresh = freshState();
      const deferred = applyOp(fresh, op2);
      expect(deferred.status).toBe('deferred');
      expect(deferred.missing).toEqual([{ replicaId: name, replicaSeq: 1 }]);
      expect(Object.keys(fresh.plans)).toEqual([]);
      expect(applyOp(state, op2)).toEqual({ status: 'applied' });
      expect(ownValue(state.knowledge.frontier, name)).toBe(2);

      let projection = projectPlan(state, name);
      expect(projection.resolvedValues['plan/title']).toBe('First');
      expect(projection.resolvedValues['plan/notes']).toBe('Second');

      // 同一计划上制造冲突并用 authorResolution 解决，覆盖计划 ID 原型同名键的读写。
      const conflictA = writeOp({
        planId: name,
        replicaId: `ca-${name}`,
        replicaSeq: 1,
        writes: [{ register: 'plan/origin', value: 'A' }],
        knowledge: state.knowledge,
        maxLamport: state.maxLamport,
        opId: `op-ca-${name}`,
      });
      const conflictB = writeOp({
        planId: name,
        replicaId: `cb-${name}`,
        replicaSeq: 1,
        writes: [{ register: 'plan/origin', value: 'B' }],
        knowledge: state.knowledge,
        maxLamport: state.maxLamport,
        opId: `op-cb-${name}`,
      });
      expect(applyOp(state, conflictA).status).toBe('applied');
      expect(applyOp(state, conflictB).status).toBe('applied');
      const conflicts = listConflicts(state);
      expect(conflicts.some((c) => c.planId === name && c.register === 'plan/origin')).toBe(true);

      const activePlan = ownValue(state.plans, name);
      const activeIds = (activePlan?.registers['plan/origin'] ?? [])
        .map((candidate) => candidate.opId)
        .sort(compareUtf8);
      expect(activeIds).toHaveLength(2);
      const chosenId = activeIds[0] as string;
      const resolution = authorResolution(state, {
        planId: name,
        replicaId: `res-${name}`,
        replicaSeq: 1,
        actorMemberId: ACTOR,
        register: 'plan/origin',
        resolvedCandidateIds: activeIds,
        chosenCandidateId: chosenId,
        opId: `res-op-${name}`,
      });
      expect(applyOp(state, resolution)).toEqual({ status: 'applied' });
      projection = projectPlan(state, name);
      expect(projection.resolvedValues['plan/origin']).toBe(
        chosenId === `op-ca-${name}` ? 'A' : 'B',
      );
      expect(listConflicts(state)).toEqual([]);

      // JSON 快照往返保留自有键且不污染原型。
      const snapshot = exportSnapshot(state);
      expect(hasOwnKey(snapshot.plans, name)).toBe(true);
      const roundTrip = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
      expect(Object.getPrototypeOf(roundTrip.plans)).toBe(Object.prototype);
      expect(hasOwnKey(roundTrip.plans, name)).toBe(true);
      expect(ownValue(roundTrip.plans, name)).toEqual(ownValue(snapshot.plans, name));

      purgePlan(state, name);
      expect(hasOwnKey(state.plans, name)).toBe(false);
      expect(Object.getPrototypeOf(state.plans)).toBe(Object.prototype);
      expect(projectPlan(state, name).registers).toEqual({});
      expect(exportSnapshot(state).purgedPlanIds).toContain(name);
    });
  }
});

describe('output isolation', () => {
  it('deep-clones resolved values in snapshot and projection outputs', () => {
    const state = freshState();
    const original = { nested: { x: 5 }, list: [1, 2] };
    const op = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/preferences', value: original }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-pref',
    });
    expect(applyOp(state, op).status).toBe('applied');
    const originalHash = hashCanonicalValue(original);

    const snapshotValue = exportSnapshot(state).plans[PLAN]?.registers['plan/preferences']?.[0]
      ?.value as Record<string, unknown>;
    (snapshotValue['nested'] as Record<string, unknown>)['x'] = 999;
    (snapshotValue['list'] as unknown[]).push(3);

    const projection = projectPlan(state, PLAN);
    const projectedValue = projection.registers['plan/preferences']?.value as Record<string, unknown>;
    (projectedValue['nested'] as Record<string, unknown>)['x'] = 888;
    const resolvedValue = projection.resolvedValues['plan/preferences'] as Record<string, unknown>;
    (resolvedValue['nested'] as Record<string, unknown>)['x'] = 777;
    (projection.registers['plan/preferences']?.candidates[0]?.value as Record<string, unknown>)[
      'nested'
    ] = { x: 666 };

    const candidate = state.plans[PLAN]?.registers['plan/preferences']?.[0];
    expect(candidate?.value).toEqual({ list: [1, 2], nested: { x: 5 } });
    expect(candidate?.valueHash).toBe(originalHash);
    expect(hashCanonicalValue(candidate?.value)).toBe(originalHash);

    const freshProjection = projectPlan(state, PLAN);
    expect(freshProjection.resolvedValues['plan/preferences']).toEqual({
      list: [1, 2],
      nested: { x: 5 },
    });
    expect(freshProjection.registers['plan/preferences']?.value).toEqual({
      list: [1, 2],
      nested: { x: 5 },
    });
  });

  it('deep-clones conflict candidates in listConflicts, snapshots and projections', () => {
    const state = freshState();
    const opA = writeOp({
      replicaId: 'rA',
      replicaSeq: 1,
      writes: [{ register: 'plan/preferences', value: { nested: { x: 1 }, list: [1] } }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-a',
    });
    const opB = writeOp({
      replicaId: 'rB',
      replicaSeq: 1,
      writes: [{ register: 'plan/preferences', value: { nested: { x: 2 }, list: [2] } }],
      knowledge: EMPTY,
      maxLamport: 0,
      opId: 'op-b',
    });
    expect(applyOp(state, opA).status).toBe('applied');
    expect(applyOp(state, opB).status).toBe('applied');
    const baseline = JSON.stringify(exportSnapshot(state));

    const conflicts = listConflicts(state);
    expect(conflicts).toHaveLength(1);
    const conflictCandidate = conflicts[0]?.candidates[0];
    const conflictValue = conflictCandidate?.value as Record<string, unknown>;
    (conflictValue['nested'] as Record<string, unknown>)['x'] = 999;
    (conflictValue['list'] as unknown[]).push(99);

    const projection = projectPlan(state, PLAN);
    const projectedCandidate = projection.registers['plan/preferences']?.candidates[0];
    const projectedCandidateValue = projectedCandidate?.value as Record<string, unknown>;
    (projectedCandidateValue['nested'] as Record<string, unknown>)['x'] = 888;
    const projectedConflictValue = projection.conflicts[0]?.candidates[0]?.value as Record<
      string,
      unknown
    >;
    (projectedConflictValue['nested'] as Record<string, unknown>)['x'] = 777;

    const snapshot = exportSnapshot(state);
    expect(JSON.stringify(snapshot)).toBe(baseline);
    const snapshotCandidate = snapshot.plans[PLAN]?.registers['plan/preferences']?.[0];
    const snapshotValue = snapshotCandidate?.value as Record<string, unknown>;
    (snapshotValue['nested'] as Record<string, unknown>)['x'] = 555;
    expect(JSON.stringify(exportSnapshot(state))).toBe(baseline);

    for (const candidate of state.plans[PLAN]?.registers['plan/preferences'] ?? []) {
      expect(candidate.valueHash).toBe(hashCanonicalValue(candidate.value));
    }
    const freshConflicts = listConflicts(state);
    expect(freshConflicts).toHaveLength(1);
    expect(freshConflicts[0]?.candidates[0]?.value).toEqual({ list: [1], nested: { x: 1 } });
    expect(freshConflicts[0]?.candidates[1]?.value).toEqual({ list: [2], nested: { x: 2 } });
  });
});

describe('randomized delivery convergence', () => {
  function generateScenario(seed: number, opCount: number): SyncOp[] {
    const rng = mulberry32(seed);
    const replicas = ['rA', 'rB', 'rC'];
    const counts: Record<string, number> = { rA: 0, rB: 0, rC: 0 };
    const generated: Array<{ op: SyncOp; origin: OpOrigin }> = [];

    for (let step = 0; step < opCount; step += 1) {
      const replicaId = replicas[step % replicas.length] as string;
      counts[replicaId] = (counts[replicaId] ?? 0) + 1;
      const replicaSeq = counts[replicaId] as number;

      let knowledge: CausalContext = EMPTY;
      for (const entry of generated) {
        if (entry.origin.replicaId === replicaId || rng() < 0.4) {
          knowledge = addOriginToKnowledge(knowledge, entry.origin);
        }
      }
      let depMax = 0;
      for (const entry of generated) {
        if (isOriginKnown(knowledge, entry.origin)) {
          depMax = Math.max(depMax, entry.op.lamport);
        }
      }

      const roll = Math.floor(rng() * 8);
      let writes: Array<{ register: string; value: unknown }>;
      if (roll === 0) {
        writes = [
          { register: 'plan/lifecycle', value: lifecycle(rng() < 0.5, null) },
        ];
      } else if (roll === 1) {
        writes = [
          {
            register: 'plan/title',
            value: `Title-${step % 5}`,
          },
          { register: 'plan/notes', value: `Notes-${step}` },
        ];
      } else if (roll === 2) {
        writes = [{ register: 'plan/notes', value: rng() < 0.3 ? null : `Notes-${step}` }];
      } else if (roll === 3) {
        writes = [
          {
            register: memberRegisterPath('m-1', 'profile'),
            value: { displayName: `Name-${step % 3}`, seq: step },
          },
        ];
      } else if (roll === 4) {
        writes = [
          {
            register: itineraryVersionRegisterPath('v1', 'content'),
            value: itineraryContent({
              title: `Version-${step % 4}`,
              fingerprint: SHA_FINGERPRINT_A,
              data: { step },
              phases: [{ id: `p-${step % 2}` }],
            }),
          },
        ];
      } else if (roll === 5) {
        writes = [
          {
            register: expenseRegisterPath('e1', 'revision'),
            value: expenseRevision({
              note: `Expense-${step % 3}`,
              amountCents: 100 * (step + 1),
              amountCnyCents: 100 * (step + 1),
              payerId: 'm-owner',
              participants: ['m-owner', 'm-other'],
              shares: { 'm-owner': 50 * (step + 1), 'm-other': 50 * (step + 1) },
            }),
          },
        ];
      } else if (roll === 6) {
        writes = [
          { register: 'plan/activeVersionId', value: rng() < 0.2 ? null : 'v1' },
        ];
      } else {
        writes = [
          {
            register: attachmentRegisterPath('a1', 'meta'),
            value: {
              fileName: `f-${step % 2}.png`,
              mimeType: 'image/png',
              byteSize: 10 + step,
              sha256: `sha256:${'e'.repeat(64)}`,
              createdAt: '2026-01-02T00:00:00.000Z',
            },
          },
        ];
      }

      const op = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: LIB,
        planId: PLAN,
        replicaId,
        replicaSeq,
        actorMemberId: ACTOR,
        writes,
        knowledge,
        maxLamport: depMax,
        opId: `op-${String(step).padStart(2, '0')}-${replicaId}`,
      });
      generated.push({
        op,
        origin: { replicaId, replicaSeq },
      });
    }
    return generated.map((entry) => entry.op);
  }

  function deliver(ops: readonly SyncOp[], rng: () => number): { state: MergeState; results: string[] } {
    const order = shuffle(ops, rng);
    // 加入重复投递。
    const queue: SyncOp[] = [...order];
    for (let i = 0; i < 3; i += 1) {
      const original = ops[Math.floor(rng() * ops.length)];
      if (original) queue.splice(Math.floor(rng() * queue.length), 0, original);
    }

    const state = freshState();
    const results: string[] = [];
    let pending = queue;
    let rounds = 0;
    while (pending.length > 0 && rounds < ops.length * 6) {
      rounds += 1;
      const next: SyncOp[] = [];
      for (const op of pending) {
        const result = applyOp(state, op);
        results.push(result.status);
        if (result.status === 'deferred') next.push(op);
        else expect(['applied', 'duplicate']).toContain(result.status);
      }
      pending = next;
    }
    expect(pending).toEqual([]);
    return { state, results };
  }

  it('converges across seeded delivery permutations and duplicates', () => {
    for (const seed of [1, 7, 23, 99]) {
      const ops = generateScenario(seed, 16);
      let baselineSnapshot: unknown = null;
      let baselineConflicts: unknown = null;
      let baselineProjection: unknown = null;
      let baselineMaxLamport: unknown = null;

      for (let trial = 0; trial < 6; trial += 1) {
        const { state } = deliver(ops, mulberry32(seed * 1000 + trial));
        const snapshot = exportSnapshot(state);
        const conflicts = listConflicts(state);
        const projection = projectPlan(state, PLAN);
        // 同一场景下所有操作最终都被应用。
        for (const op of ops) {
          expect(state.appliedOps[op.opId]).toBeDefined();
        }
        expect(state.knowledge.sparse).toEqual([]);
        expect(state.maxLamport).toBeGreaterThan(0);
        if (baselineSnapshot === null) {
          baselineSnapshot = snapshot;
          baselineConflicts = conflicts;
          baselineProjection = projection;
          baselineMaxLamport = state.maxLamport;
        } else {
          expect(snapshot).toEqual(baselineSnapshot);
          expect(conflicts).toEqual(baselineConflicts);
          expect(projection).toEqual(baselineProjection);
          expect(state.maxLamport).toBe(baselineMaxLamport);
        }
      }
    }
  });

  it('converges with randomized multi-register concurrent writes including conflicts', () => {
    const stateA = freshState();
    const stateB = freshState();
    const ops: SyncOp[] = [];
    for (let i = 0; i < 20; i += 1) {
      const replicaId = ['x', 'y', 'z', 'w'][i % 4] as string;
      const replicaSeq = Math.floor(i / 4) + 1;
      // 每个副本按顺序写作，但彼此并发（上下文只含自副本前序）。
      let knowledge: CausalContext = EMPTY;
      for (const previous of ops) {
        if (previous.replicaId === replicaId) {
          knowledge = addOriginToKnowledge(knowledge, {
            replicaId: previous.replicaId,
            replicaSeq: previous.replicaSeq,
          });
        }
      }
      let maxDep = 0;
      for (const previous of ops) {
        if (isOriginKnown(knowledge, { replicaId: previous.replicaId, replicaSeq: previous.replicaSeq })) {
          maxDep = Math.max(maxDep, previous.lamport);
        }
      }
      const register = i % 3 === 0 ? 'plan/title' : i % 3 === 1 ? 'plan/title' : 'plan/notes';
      const value = register === 'plan/title' ? `T-${i % 5}` : `N-${i % 4}`;
      const op = writeOp({
        replicaId,
        replicaSeq,
        writes: [{ register, value }],
        knowledge,
        maxLamport: maxDep,
        opId: `op-${i}`,
      });
      ops.push(op);
    }

    const deliverWithRetry = (state: MergeState, list: readonly SyncOp[]): void => {
      let pending = [...list];
      let rounds = 0;
      while (pending.length > 0 && rounds < 200) {
        rounds += 1;
        const next: SyncOp[] = [];
        for (const op of pending) {
          const result = applyOp(state, op);
          if (result.status === 'deferred') next.push(op);
          else expect(['applied', 'duplicate']).toContain(result.status);
        }
        pending = next;
      }
      expect(pending).toEqual([]);
    };

    const rng = mulberry32(555);
    deliverWithRetry(stateA, shuffle(ops, rng));
    deliverWithRetry(stateB, shuffle(ops, rng));
    expect(listConflicts(stateA)).toEqual(listConflicts(stateB));
    expect(projectPlan(stateA, PLAN)).toEqual(projectPlan(stateB, PLAN));
    expect(exportSnapshot(stateA)).toEqual(exportSnapshot(stateB));
    expect(listConflicts(stateA).length).toBeGreaterThan(0);

    // 用确定性拓扑线性化重放也收敛到同一状态。
    const canonicalState = freshState();
    for (const op of ops) {
      expect(['applied', 'duplicate']).toContain(applyOp(canonicalState, op).status);
    }
    expect(exportSnapshot(canonicalState)).toEqual(exportSnapshot(stateA));
  });
});

