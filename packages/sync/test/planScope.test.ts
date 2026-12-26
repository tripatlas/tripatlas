import { describe, expect, it } from 'vitest';
import {
  causalContextFromOrigins,
  normalizeCausalContext,
  type CausalContext,
} from '../src/causal';
import { SYNC_ERROR_CODES } from '../src/errors';
import {
  applyOp,
  authorOp,
  authorResolution,
  createMergeState,
  exportPlanSnapshot,
  exportSnapshot,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
  type SyncOp,
} from '../src/merge';

const LIB = 'lib-scope';
const PLAN = 'plan-a';
const OTHER_PLAN = 'plan-b';
const ACTOR = 'm-actor';

function opFor(
  options: {
    planId?: string;
    replicaId: string;
    replicaSeq: number;
    knowledge: CausalContext;
    maxLamport: number;
    title: string;
    opId?: string;
  },
): SyncOp {
  return authorOp({
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    libraryId: LIB,
    planId: options.planId ?? PLAN,
    replicaId: options.replicaId,
    replicaSeq: options.replicaSeq,
    actorMemberId: ACTOR,
    writes: [{ register: 'plan/title', value: options.title }],
    knowledge: options.knowledge,
    maxLamport: options.maxLamport,
    ...(options.opId !== undefined ? { opId: options.opId } : {}),
  });
}

describe('causalContextFromOrigins', () => {
  it('按副本规范化来源点并把空隙放入 sparse', () => {
    const context = causalContextFromOrigins([
      { replicaId: 'b', replicaSeq: 2 },
      { replicaId: 'a', replicaSeq: 3 },
      { replicaId: 'a', replicaSeq: 1 },
      { replicaId: 'a', replicaSeq: 1 },
      { replicaId: 'b', replicaSeq: 1 },
    ]);
    expect(context).toEqual({
      frontier: { a: 1, b: 2 },
      sparse: [{ replicaId: 'a', replicaSeq: 3 }],
    });
    expect(causalContextFromOrigins([])).toEqual({ frontier: {}, sparse: [] });
  });

  it('拒绝非法来源点', () => {
    expect(() => causalContextFromOrigins([{ replicaId: 'a', replicaSeq: 0 }])).toThrow();
  });
});

describe('计划作用域合并状态', () => {
  it('拒绝带清除列表、范围外历史或非法作用域的构造输入', () => {
    expect(() =>
      createMergeState({ libraryId: LIB, scopePlanId: PLAN, purgedPlanIds: ['plan-old'] }),
    ).toThrow();
    expect(() =>
      createMergeState({
        libraryId: LIB,
        scopePlanId: PLAN,
        planHistory: {
          [OTHER_PLAN]: { knowledge: { frontier: {}, sparse: [] }, maxLamport: 1 },
        },
      }),
    ).toThrow();
    expect(() => createMergeState({ libraryId: LIB, scopePlanId: '' })).toThrow();
  });

  it('拒绝范围外计划的操作与解决操作', () => {
    const state = createMergeState({ libraryId: LIB, scopePlanId: PLAN });
    const otherOp = opFor({
      planId: OTHER_PLAN,
      replicaId: 'replica-other',
      replicaSeq: 1,
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
      title: '其他计划',
    });
    expect(applyOp(state, otherOp)).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.INVALID_OP,
    });
    expect(() =>
      authorResolution(state, {
        planId: OTHER_PLAN,
        replicaId: 'replica-local',
        replicaSeq: 1,
        actorMemberId: ACTOR,
        register: 'plan/title',
        resolvedCandidateIds: ['op-missing'],
        chosenValue: 'x',
      }),
    ).toThrow(/计划作用域/);
  });

  it('忽略范围外因果来源点并允许目标计划操作按计划内 Lamport 深度落地', () => {
    const state = {
      ...createMergeState({ libraryId: LIB, scopePlanId: PLAN, maxLamport: 10 }),
      knowledge: normalizeCausalContext({
        frontier: { 'target-replica': 1 },
        sparse: [{ replicaId: 'target-replica', replicaSeq: 3 }],
      }),
    };
    const externalContext = normalizeCausalContext({
      frontier: { 'target-replica': 1, 'external-replica': 6 },
      sparse: [{ replicaId: 'target-replica', replicaSeq: 3 }],
    });
    const op = opFor({
      replicaId: 'shared-replica',
      replicaSeq: 1,
      knowledge: externalContext,
      maxLamport: 10,
      title: '计划内标题',
      opId: 'op-shared-11',
    });
    expect(op.lamport).toBe(11);
    expect(applyOp(state, op)).toEqual({ status: 'applied' });
    expect(state.maxLamport).toBe(11);
    expect(state.appliedOps['op-shared-11']?.planId).toBe(PLAN);
  });

  it('计划内历史仍以计划 Lamport 下界校验', () => {
    const state = createMergeState({
      libraryId: LIB,
      scopePlanId: PLAN,
      knowledge: normalizeCausalContext({ frontier: { 'history-replica': 2 }, sparse: [] }),
      maxLamport: 10,
    });
    const staleOp = opFor({
      replicaId: 'late-replica',
      replicaSeq: 1,
      knowledge: normalizeCausalContext({ frontier: { 'history-replica': 2 }, sparse: [] }),
      maxLamport: 9,
      title: '过浅标题',
      opId: 'op-shallow-10',
    });
    expect(staleOp.lamport).toBe(10);
    expect(applyOp(state, staleOp)).toMatchObject({
      status: 'invalid',
      code: SYNC_ERROR_CODES.LAMPORT_NOT_MONOTONIC,
    });
  });
});

describe('计划级快照导出', () => {
  function buildTwoPlanState(): MergeState {
    const state = createMergeState({ libraryId: LIB });
    const ops: SyncOp[] = [
      opFor({
        replicaId: 'alpha-replica',
        replicaSeq: 1,
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: 0,
        title: 'A1',
        opId: 'op-a1',
      }),
      opFor({
        replicaId: 'alpha-replica',
        replicaSeq: 2,
        knowledge: { frontier: { 'alpha-replica': 1 }, sparse: [] },
        maxLamport: 1,
        title: 'A2',
        opId: 'op-a2',
      }),
      opFor({
        planId: OTHER_PLAN,
        replicaId: 'beta-replica',
        replicaSeq: 1,
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: 50,
        title: 'B1',
        opId: 'op-b1',
      }),
    ];
    for (const op of ops) expect(applyOp(state, op)).toEqual({ status: 'applied' });
    return state;
  }

  it('全库快照记录各计划因果历史，计划快照只保留目标计划', () => {
    const state = buildTwoPlanState();
    const full = exportSnapshot(state);
    expect(full.planHistory).toEqual({
      [PLAN]: {
        knowledge: { frontier: { 'alpha-replica': 2 }, sparse: [] },
        maxLamport: 2,
      },
      [OTHER_PLAN]: {
        knowledge: { frontier: { 'beta-replica': 1 }, sparse: [] },
        maxLamport: 51,
      },
    });

    const scoped = exportPlanSnapshot(state, PLAN);
    expect(scoped.scopePlanId).toBe(PLAN);
    expect(Object.keys(scoped.plans)).toEqual([PLAN]);
    expect(scoped.plans[PLAN]).toEqual(full.plans[PLAN]);
    expect(scoped.knowledge).toEqual({ frontier: { 'alpha-replica': 2 }, sparse: [] });
    expect(scoped.maxLamport).toBe(2);
    expect(scoped.purgedPlanIds).toEqual([]);
    expect(scoped.planHistory).toBeUndefined();
    const serialized = JSON.stringify(scoped);
    expect(serialized).not.toContain(OTHER_PLAN);
    expect(serialized).not.toContain('beta-replica');
    expect(serialized).not.toContain('B1');
  });

  it('计划作用域状态拒绝导出其他计划', () => {
    const scopedState = createMergeState({ libraryId: LIB, scopePlanId: PLAN });
    expect(() => exportPlanSnapshot(scopedState, OTHER_PLAN)).toThrow(/计划作用域/);
  });

  it('目标计划为空时仍输出作用域与空历史', () => {
    const state = createMergeState({ libraryId: LIB });
    const snapshot = exportPlanSnapshot(state, PLAN);
    expect(snapshot).toEqual({
      libraryId: LIB,
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
      plans: {},
      purgedPlanIds: [],
      scopePlanId: PLAN,
    });
  });
});
