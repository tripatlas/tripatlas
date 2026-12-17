import { describe, expect, it } from 'vitest';
import {
  addOriginToKnowledge,
  causalContextSatisfiesOwnSequence,
  contextIsKnown,
  isOriginCoveredByContext,
  isOriginKnown,
  linearizeOps,
  missingDependencies,
  normalizeCausalContext,
  originKey,
  sameOrigin,
  validateOrigin,
  type CausalContext,
  type CausalOp,
  type OpOrigin,
} from '../src/causal';
import { SYNC_ERROR_CODES, SyncKernelError } from '../src/errors';
import { hasOwnKey, mulberry32, ownRecord, ownValue, shuffle } from './helpers';

const empty = (): CausalContext => ({ frontier: {}, sparse: [] });

function dot(replicaId: string, replicaSeq: number): OpOrigin {
  return { replicaId, replicaSeq };
}

describe('causal context normalization', () => {
  it('sorts frontier keys byte-wise, sorts/dedupes sparse and drops covered dots', () => {
    const normalized = normalizeCausalContext({
      frontier: { z: 0, '😀': 1, '\uE000': 2, a: 1 },
      sparse: [
        dot('b', 3),
        dot('b', 2),
        dot('b', 3),
        dot('a', 1),
        dot('a', 2),
        dot('😀', 1),
        dot('😀', 2),
      ],
    });
    expect(Object.keys(normalized.frontier)).toEqual(['a', '\uE000', '😀']);
    expect(normalized.frontier).toEqual({ a: 1, '\uE000': 2, '😀': 1 });
    expect(normalized.sparse).toEqual([dot('a', 2), dot('b', 2), dot('b', 3), dot('😀', 2)]);
  });

  it('rejects malformed contexts', () => {
    const badContexts: unknown[] = [
      null,
      {},
      { frontier: [], sparse: [] },
      { frontier: {}, sparse: {} },
      { frontier: { a: -1 }, sparse: [] },
      { frontier: { a: 1.5 }, sparse: [] },
      { frontier: { 'e\u0301': 1 }, sparse: [] },
      { frontier: { '': 1 }, sparse: [] },
      { frontier: {}, sparse: [null] },
      { frontier: {}, sparse: [{ replicaId: 'a', replicaSeq: 0 }] },
      { frontier: {}, sparse: [{ replicaId: 'a', replicaSeq: -1 }] },
      { frontier: {}, sparse: [{ replicaId: 'a', replicaSeq: 1.5 }] },
      { frontier: {}, sparse: [{ replicaId: '', replicaSeq: 1 }] },
      { frontier: {}, sparse: [{ replicaId: 'e\u0301', replicaSeq: 1 }] },
      { frontier: {}, sparse: [], extra: true },
    ];
    for (const bad of badContexts) {
      expect(() => normalizeCausalContext(bad as CausalContext)).toThrow(SyncKernelError);
    }
    try {
      normalizeCausalContext({ frontier: { a: -1 }, sparse: [] });
    } catch (error) {
      expect((error as SyncKernelError).code).toBe(SYNC_ERROR_CODES.INVALID_CAUSAL_CONTEXT);
    }
  });

  it('validates origins and produces unambiguous keys', () => {
    expect(validateOrigin(dot('r', 1))).toEqual(dot('r', 1));
    expect(() => validateOrigin({ replicaId: 'r', replicaSeq: 0 })).toThrow(SyncKernelError);
    expect(originKey(dot('a#b', 2))).not.toBe(originKey(dot('a', 2)));
    expect(originKey(dot('a/b', 2))).toBe(originKey(dot('a/b', 2)));
    expect(sameOrigin(dot('a', 1), dot('a', 1))).toBe(true);
    expect(sameOrigin(dot('a', 1), dot('b', 1))).toBe(false);
  });
});

describe('knowledge operations', () => {
  it('advances contiguous frontier and absorbs contiguous sparse dots', () => {
    let knowledge = empty();
    knowledge = addOriginToKnowledge(knowledge, dot('a', 1));
    expect(knowledge.frontier).toEqual({ a: 1 });
    expect(knowledge.sparse).toEqual([]);
    expect(isOriginKnown(knowledge, dot('a', 1))).toBe(true);
    expect(isOriginKnown(knowledge, dot('a', 2))).toBe(false);

    knowledge = addOriginToKnowledge(knowledge, dot('a', 3));
    expect(knowledge.frontier).toEqual({ a: 1 });
    expect(knowledge.sparse).toEqual([dot('a', 3)]);
    expect(isOriginKnown(knowledge, dot('a', 3))).toBe(true);

    knowledge = addOriginToKnowledge(knowledge, dot('a', 2));
    expect(knowledge.frontier).toEqual({ a: 3 });
    expect(knowledge.sparse).toEqual([]);

    // 已有来源点不重复、不改变知识。
    const before = JSON.stringify(knowledge);
    expect(JSON.stringify(addOriginToKnowledge(knowledge, dot('a', 2)))).toBe(before);
    // 不修改输入。
    const input = empty();
    addOriginToKnowledge(input, dot('a', 1));
    expect(input).toEqual(empty());
  });

  it('handles multiple replicas and sparse gaps', () => {
    let knowledge = empty();
    knowledge = addOriginToKnowledge(knowledge, dot('a', 2));
    knowledge = addOriginToKnowledge(knowledge, dot('a', 4));
    knowledge = addOriginToKnowledge(knowledge, dot('b', 1));
    expect(knowledge.frontier).toEqual({ b: 1 });
    expect(knowledge.sparse).toEqual([dot('a', 2), dot('a', 4)]);
    knowledge = addOriginToKnowledge(knowledge, dot('a', 1));
    expect(knowledge.frontier).toEqual({ a: 2, b: 1 });
    expect(knowledge.sparse).toEqual([dot('a', 4)]);
    knowledge = addOriginToKnowledge(knowledge, dot('a', 3));
    expect(knowledge.frontier).toEqual({ a: 4, b: 1 });
    expect(knowledge.sparse).toEqual([]);
  });

  it('computes missing dependencies sorted byte-wise by replica then seq', () => {
    const context: CausalContext = {
      frontier: { b: 3, a: 2, '😀': 1 },
      sparse: [dot('a', 5), dot('b', 5), dot('😀', 2)],
    };
    const knowledge: CausalContext = {
      frontier: { a: 2, b: 1 },
      sparse: [dot('b', 3), dot('😀', 2)],
    };
    expect(missingDependencies(context, knowledge)).toEqual([
      dot('a', 5),
      dot('b', 2),
      dot('b', 5),
      dot('😀', 1),
    ]);
    expect(contextIsKnown(context, knowledge)).toBe(false);
    expect(contextIsKnown({ frontier: { a: 2 }, sparse: [dot('b', 3)] }, knowledge)).toBe(true);
    expect(missingDependencies({ frontier: { a: 2 }, sparse: [dot('b', 3)] }, knowledge)).toEqual([]);
  });

  it('handles sparse knowledge satisfying a frontier gap', () => {
    const knowledge = normalizeCausalContext({
      frontier: { a: 1 },
      sparse: [dot('a', 3)],
    });
    expect(
      missingDependencies({ frontier: { a: 3 }, sparse: [] }, knowledge),
    ).toEqual([dot('a', 2)]);
    expect(
      missingDependencies({ frontier: { a: 3 }, sparse: [dot('a', 3)] }, {
        frontier: { a: 1 },
        sparse: [dot('a', 2), dot('a', 3)],
      }),
    ).toEqual([]);
  });

  it('checks origin coverage', () => {
    const context: CausalContext = {
      frontier: { a: 2 },
      sparse: [dot('b', 4)],
    };
    expect(isOriginCoveredByContext(context, dot('a', 1))).toBe(true);
    expect(isOriginCoveredByContext(context, dot('a', 2))).toBe(true);
    expect(isOriginCoveredByContext(context, dot('a', 3))).toBe(false);
    expect(isOriginCoveredByContext(context, dot('b', 4))).toBe(true);
    expect(isOriginCoveredByContext(context, dot('b', 3))).toBe(false);
  });
});

describe('prototype-named replica identifiers', () => {
  const PROTOTYPE_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];

  for (const replicaId of PROTOTYPE_NAMES) {
    it(`treats ${replicaId} as an ordinary frontier key in knowledge operations`, () => {
      const frontierContext: CausalContext = {
        frontier: ownRecord([[replicaId, 1]]),
        sparse: [dot(replicaId, 3)],
      };
      const normalized = normalizeCausalContext(frontierContext);
      expect(Object.getPrototypeOf(normalized.frontier)).toBe(Object.prototype);
      expect(hasOwnKey(normalized.frontier, replicaId)).toBe(true);
      expect(ownValue(normalized.frontier, replicaId)).toBe(1);
      expect(normalized.sparse).toEqual([dot(replicaId, 3)]);

      // 未出现在 frontier 的同名来源点不能被原型属性误判为已知。
      expect(isOriginKnown(normalized, dot(replicaId, 1))).toBe(true);
      expect(isOriginKnown(normalized, dot(replicaId, 2))).toBe(false);
      expect(isOriginKnown(empty(), dot(replicaId, 1))).toBe(false);
      expect(isOriginCoveredByContext(empty(), dot(replicaId, 1))).toBe(false);

      // 缺失依赖必须逐点列出，而不是被 constructor 等函数值绕过。
      expect(
        missingDependencies({ frontier: ownRecord([[replicaId, 2]]), sparse: [] }, empty()),
      ).toEqual([dot(replicaId, 1), dot(replicaId, 2)]);
      expect(
        missingDependencies(
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
        ),
      ).toEqual([]);
      expect(
        contextIsKnown(
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
        ),
      ).toBe(true);
      expect(
        contextIsKnown(
          { frontier: ownRecord([[replicaId, 2]]), sparse: [] },
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
        ),
      ).toBe(false);

      // 作者前缀连续约束：同名副本仍要满足 frontier[own] === seq - 1。
      expect(
        causalContextSatisfiesOwnSequence(
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
          replicaId,
          2,
        ),
      ).toBe(true);
      expect(
        causalContextSatisfiesOwnSequence(
          { frontier: ownRecord([[replicaId, 1]]), sparse: [] },
          replicaId,
          1,
        ),
      ).toBe(false);
      expect(causalContextSatisfiesOwnSequence(empty(), replicaId, 2)).toBe(false);

      // 加入来源点：先进入稀疏集，补齐空洞后推进前沿并吸收。
      let knowledge = addOriginToKnowledge(empty(), dot(replicaId, 1));
      expect(ownValue(knowledge.frontier, replicaId)).toBe(1);
      expect(Object.getPrototypeOf(knowledge.frontier)).toBe(Object.prototype);
      knowledge = addOriginToKnowledge(knowledge, dot(replicaId, 3));
      expect(knowledge.sparse).toEqual([dot(replicaId, 3)]);
      expect(ownValue(knowledge.frontier, replicaId)).toBe(1);
      knowledge = addOriginToKnowledge(knowledge, dot(replicaId, 2));
      expect(ownValue(knowledge.frontier, replicaId)).toBe(3);
      expect(knowledge.sparse).toEqual([]);
      expect(isOriginKnown(knowledge, dot(replicaId, 3))).toBe(true);
    });
  }

  it('linearizes ops from prototype-named replicas with correct dependency readiness', () => {
    const first: CausalOp = {
      opId: 'op-first',
      replicaId: 'constructor',
      replicaSeq: 1,
      causalContext: empty(),
      lamport: 1,
    };
    const second: CausalOp = {
      opId: 'op-second',
      replicaId: 'constructor',
      replicaSeq: 2,
      causalContext: { frontier: ownRecord([['constructor', 1]]), sparse: [] },
      lamport: 2,
    };
    const dependent: CausalOp = {
      opId: 'op-dependent',
      replicaId: 'toString',
      replicaSeq: 1,
      causalContext: { frontier: ownRecord([['constructor', 2]]), sparse: [] },
      lamport: 3,
    };

    const result = linearizeOps([dependent, second, first], empty());
    expect(result.ordered.map((item) => item.opId)).toEqual(['op-first', 'op-second', 'op-dependent']);
    expect(result.unresolved).toEqual([]);

    // 缺少 constructor#1 时不得因原型链误判就绪。
    const premature: CausalOp = {
      opId: 'op-premature',
      replicaId: '__proto__',
      replicaSeq: 1,
      causalContext: { frontier: ownRecord([['constructor', 1]]), sparse: [] },
      lamport: 2,
    };
    const blocked = linearizeOps([premature], empty());
    expect(blocked.ordered).toEqual([]);
    expect(blocked.unresolved.map((item) => item.opId)).toEqual(['op-premature']);
  });
});

describe('own sequence invariant', () => {
  it('requires frontier[own] === seq - 1 and no own sparse dot', () => {
    expect(causalContextSatisfiesOwnSequence(empty(), 'a', 1)).toBe(true);
    expect(
      causalContextSatisfiesOwnSequence({ frontier: { a: 1 }, sparse: [] }, 'a', 2),
    ).toBe(true);
    expect(
      causalContextSatisfiesOwnSequence({ frontier: { a: 0 }, sparse: [] }, 'a', 1),
    ).toBe(true);
    expect(
      causalContextSatisfiesOwnSequence({ frontier: { a: 1 }, sparse: [] }, 'a', 1),
    ).toBe(false);
    expect(
      causalContextSatisfiesOwnSequence({ frontier: { a: 2 }, sparse: [] }, 'a', 2),
    ).toBe(false);
    expect(causalContextSatisfiesOwnSequence(empty(), 'a', 2)).toBe(false);
    expect(
      causalContextSatisfiesOwnSequence({ frontier: {}, sparse: [dot('a', 1)] }, 'a', 1),
    ).toBe(false);
    expect(
      causalContextSatisfiesOwnSequence(
        { frontier: { a: 1 }, sparse: [dot('a', 3)] },
        'a',
        2,
      ),
    ).toBe(false);
    expect(causalContextSatisfiesOwnSequence({ frontier: {}, sparse: [] }, 'a', 0)).toBe(false);
  });
});

describe('deterministic Kahn linearization', () => {
  function op(
    opId: string,
    replicaId: string,
    replicaSeq: number,
    lamport: number,
    causalContext: CausalContext = empty(),
  ): CausalOp {
    return { opId, replicaId, replicaSeq, lamport, causalContext };
  }

  it('selects ready ops by (lamport, opId byte-wise)', () => {
    const ops = [
      op('op-b', 'r', 1, 1),
      op('op-a', 's', 1, 1),
      op('op-c', 't', 1, 1),
      op('op-zero', 'u', 1, 0 + 1),
      op('op-é', 'v', 1, 1),
    ];
    const result = linearizeOps(ops, empty());
    expect(result.ordered.map((item) => item.opId)).toEqual([
      'op-a',
      'op-b',
      'op-c',
      'op-zero',
      'op-é',
    ]);
    expect(result.unresolved).toEqual([]);
  });

  it('orders dependencies ahead of dependents even with lower lamport', () => {
    const a = op('op-a', 'r', 1, 10);
    const b = op('op-b', 'r', 2, 5, { frontier: { r: 1 }, sparse: [] });
    const c = op('op-c', 's', 1, 7, { frontier: { r: 2 }, sparse: [] });
    const result = linearizeOps([c, b, a], empty());
    expect(result.ordered.map((item) => item.opId)).toEqual(['op-a', 'op-b', 'op-c']);
  });

  it('leaves ops with missing dependencies unresolved and uses initial knowledge', () => {
    const a = op('op-a', 'r', 1, 1);
    const b = op('op-b', 'r', 2, 2, { frontier: { r: 1 }, sparse: [] });
    const lonely = op('op-lonely', 's', 1, 1, { frontier: { unknown: 2 }, sparse: [] });

    const result = linearizeOps([b, a, lonely], empty());
    expect(result.ordered.map((item) => item.opId)).toEqual(['op-a', 'op-b']);
    expect(result.unresolved.map((item) => item.opId)).toEqual(['op-lonely']);

    const fromKnowledge = linearizeOps([a, b, lonely], { frontier: { r: 1 }, sparse: [] });
    // a 的来源点已被初始知识覆盖，不会重复排入；b 依赖已满足。
    expect(fromKnowledge.ordered.map((item) => item.opId)).toEqual(['op-b']);
    expect(fromKnowledge.unresolved.map((item) => item.opId)).toEqual(['op-a', 'op-lonely']);
  });

  it('detects duplicate opIds and origins in linearization input', () => {
    expect(() => linearizeOps([op('x', 'r', 1, 1), op('x', 'r', 2, 2)], empty())).toThrow(
      SyncKernelError,
    );
    expect(() => linearizeOps([op('x', 'r', 1, 1), op('y', 'r', 1, 2)], empty())).toThrow(
      SyncKernelError,
    );
    expect(() => linearizeOps([op('x', 'r', 1, 0)], empty())).toThrow(SyncKernelError);
  });

  it('is independent of input permutation for a generated causal DAG', () => {
    // 生成 3 个副本、每个 4 个操作的 DAG；每个操作的上下文包含自副本前序与随机的已生成操作。
    const generated: Array<{ op: CausalOp; origin: OpOrigin; context: CausalContext }> = [];
    const contexts: CausalContext[] = [];
    const replicas = ['replica-a', 'replica-b', 'replica-c'];
    const counts: Record<string, number> = { 'replica-a': 0, 'replica-b': 0, 'replica-c': 0 };
    const rng = mulberry32(7);

    for (let step = 0; step < 12; step += 1) {
      const replicaId = replicas[step % replicas.length] as string;
      counts[replicaId] = (counts[replicaId] ?? 0) + 1;
      const replicaSeq = counts[replicaId] as number;
      let context = empty();
      // 先纳入自副本前序，保证作者约束。
      for (const entry of generated) {
        if (entry.origin.replicaId === replicaId) {
          context = addOriginToKnowledge(context, entry.origin);
        }
      }
      for (const entry of generated) {
        if (entry.origin.replicaId !== replicaId && rng() < 0.45) {
          context = addOriginToKnowledge(context, entry.origin);
        }
      }
      let maxDepLamport = 0;
      for (const entry of generated) {
        if (isOriginKnown(context, entry.origin)) {
          maxDepLamport = Math.max(maxDepLamport, entry.op.lamport);
        }
      }
      const opOrigin = dot(replicaId, replicaSeq);
      const causalOp: CausalOp = {
        opId: `op-${String(step).padStart(2, '0')}-${replicaId}`,
        replicaId,
        replicaSeq,
        causalContext: context,
        lamport: maxDepLamport + 1,
      };
      contexts.push(context);
      generated.push({ op: causalOp, origin: opOrigin, context });
    }

    const inputOps = generated.map((entry) => entry.op);
    let expectedOrder: string[] | null = null;
    for (let trial = 0; trial < 25; trial += 1) {
      const shuffled = shuffle(inputOps, mulberry32(100 + trial));
      const result = linearizeOps(shuffled, empty());
      expect(result.unresolved).toEqual([]);
      const order = result.ordered.map((item) => item.opId);
      expect(order).toHaveLength(inputOps.length);
      if (expectedOrder === null) expectedOrder = order;
      else expect(order).toEqual(expectedOrder);
    }
  });
});
