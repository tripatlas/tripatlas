import { describe, expect, it } from 'vitest';
import {
  compareUtf8,
  computeBaselineOpId,
  computePreviewHash,
  hashCanonicalValue,
} from '../src/canonical';
import { SYNC_ERROR_CODES, SyncKernelError } from '../src/errors';
import {
  authorOp,
  applyOps,
  createMergeState,
  exportSnapshot,
  listConflicts,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type Candidate,
  type MergeState,
  type SyncOp,
} from '../src/merge';
import {
  baselineReplicaId,
  computeSnapshotForkMerge,
  type RemotePlanEntry,
  type SnapshotForkMergeInput,
} from '../src/forkMerge';
import {
  attachmentRegisterPath,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  memberRegisterPath,
  parseRegisterPath,
  validateRegisterValue,
} from '../src/registers';
import {
  attachmentMeta,
  expenseRevision,
  hasOwnKey,
  itineraryContent,
  lifecycle,
  makeLocalPlan,
  makeRemoteCandidate,
  memberProfile,
  ownRecord,
  ownValue,
} from './helpers';

const LIB = 'lib-1';
const SESSION = 'session-1';

function forkInput(
  localPlans: Record<string, Record<string, unknown>>,
  remotePlans: Record<string, RemotePlanEntry> = {},
  overrides: Partial<SnapshotForkMergeInput> = {},
): SnapshotForkMergeInput {
  return {
    libraryId: LIB,
    protocolVersion: SYNC_PROTOCOL_VERSION,
    mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
    bindingSessionId: SESSION,
    localPlans,
    remotePlans,
    ...overrides,
  };
}

function expectKernelCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error('expected SyncKernelError');
  } catch (error) {
    expect(error).toBeInstanceOf(SyncKernelError);
    expect((error as SyncKernelError).code).toBe(code);
  }
}

function opMap(ops: readonly SyncOp[]): Map<string, SyncOp> {
  const map = new Map<string, SyncOp>();
  for (const op of ops) {
    const write = op.writes[0];
    if (write) map.set(`${op.planId}:${write.register}`, op);
  }
  return map;
}

function freshState(): MergeState {
  return createMergeState({ libraryId: LIB });
}

describe('SnapshotForkMerge: empty, remote-only and local-only', () => {
  it('returns zero ops for empty local space and counts remote-only plans', () => {
    const input = forkInput(
      {},
      { 'remote-plan': { ownerMemberId: 'server-owner', registers: {} } },
    );
    const result = computeSnapshotForkMerge(input);
    expect(result.ops).toEqual([]);
    expect(result.stats).toEqual({
      localPlans: 0,
      remoteOnlyPlans: 1,
      localOnlyPlans: 0,
      sameIdPlans: 0,
      baselineOps: 0,
      equalRegisters: 0,
      localOnlyRegisters: 0,
      remappedPlans: 0,
      concurrentRegisters: 0,
    });
    expect(result.conflictsIntroduced).toBe(0);
    expect(result.previewHash).toBe(
      computePreviewHash({
        libraryId: LIB,
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        bindingSessionId: SESSION,
        ops: [],
      }),
    );
    expect(computeSnapshotForkMerge(input)).toEqual(result);
  });

  it('uploads all registers for a local-only plan including owner member registers', () => {
    const local = makeLocalPlan('local-owner', {
      'plan/notes': 'Local only',
      [itineraryVersionRegisterPath('v1', 'content')]: itineraryContent({
        createdByMemberId: 'local-owner',
      }),
      [memberRegisterPath('m-other', 'role')]: 'participant',
    });
    const result = computeSnapshotForkMerge(forkInput({ 'plan-only-local': local }));
    expect(result.stats.localOnlyPlans).toBe(1);
    expect(result.stats.sameIdPlans).toBe(0);
    expect(result.stats.baselineOps).toBe(result.ops.length);
    expect(result.stats.localOnlyRegisters).toBe(result.ops.length);
    expect(result.stats.equalRegisters).toBe(0);
    expect(result.stats.concurrentRegisters).toBe(0);
    expect(result.conflictsIntroduced).toBe(0);

    const registers = result.ops.map((op) => op.writes[0]?.register);
    expect(registers).toContain(memberRegisterPath('local-owner', 'role'));
    expect(registers).toContain(memberRegisterPath('local-owner', 'lifecycle'));
    expect(registers).toContain(memberRegisterPath('local-owner', 'profile'));
    expect(registers).toContain(memberRegisterPath('m-other', 'role'));
    expect(registers).toContain('plan/notes');
    // owner 引用保持不变。
    const contentOp = result.ops.find(
      (op) => op.writes[0]?.register === itineraryVersionRegisterPath('v1', 'content'),
    );
    expect((contentOp?.writes[0]?.value as Record<string, unknown>)['createdByMemberId']).toBe(
      'local-owner',
    );
    expect(result.ops.every((op) => op.actorMemberId === 'local-owner')).toBe(true);
    expect(result.ops.every((op) => op.replicaId === baselineReplicaId(SESSION))).toBe(true);

    // 全部基线操作可顺序应用。
    const state = freshState();
    const results = applyOps(state, result.ops);
    expect(results.every((entry) => entry.status === 'applied')).toBe(true);
    expect(projectPlan(state, 'plan-only-local').resolvedValues['plan/notes']).toBe('Local only');
    expect(projectPlan(state, 'plan-only-local').conflicts).toEqual([]);
  });

  it('uploads a local-only trashed plan with lifecycle deleted=true', () => {
    const local = makeLocalPlan('local-owner', {
      'plan/lifecycle': lifecycle(true, '2026-01-05T00:00:00.000Z'),
    });
    const result = computeSnapshotForkMerge(forkInput({ 'plan-trashed': local }));
    const lifecycleOp = result.ops.find((op) => op.writes[0]?.register === 'plan/lifecycle');
    expect(lifecycleOp?.writes[0]?.value).toEqual({
      deleted: true,
      deletedAt: '2026-01-05T00:00:00.000Z',
    });
    const state = freshState();
    expect(applyOps(state, result.ops).every((entry) => entry.status === 'applied')).toBe(true);
    const projection = projectPlan(state, 'plan-trashed');
    expect(projection.lifecycle).toBe('deleted');
    expect(projection.deleted).toBe(true);
  });
});

describe('SnapshotForkMerge: same-id diffing', () => {
  it('skips equal hashes, writes local-only registers and writes concurrent differing ones', () => {
    const owner = 'owner-1';
    const local = makeLocalPlan(owner, {
      'plan/title': 'Trip',
      'plan/notes': 'Local notes',
      'plan/origin': 'Shanghai',
    });
    const remote: RemotePlanEntry = {
      ownerMemberId: owner,
      registers: {
        'plan/title': [makeRemoteCandidate('srv-title', 'Trip')],
        'plan/notes': [makeRemoteCandidate('srv-notes', 'Remote notes')],
        // 本地缺失 remote 的 accommodationStandard：不是删除，不写。
        'plan/accommodationStandard': [makeRemoteCandidate('srv-std', '舒适型')],
      },
    };
    const result = computeSnapshotForkMerge(forkInput({ 'plan-1': local }, { 'plan-1': remote }));
    expect(result.stats).toMatchObject({
      localPlans: 1,
      sameIdPlans: 1,
      localOnlyPlans: 0,
      remoteOnlyPlans: 0,
      equalRegisters: 1,
      localOnlyRegisters: 4,
      concurrentRegisters: 1,
      baselineOps: 5,
    });
    const ops = opMap(result.ops);
    expect(ops.has('plan-1:plan/title')).toBe(false);
    expect(ops.has('plan-1:plan/accommodationStandard')).toBe(false);
    expect(ops.has('plan-1:plan/notes')).toBe(true);
    expect(ops.has('plan-1:plan/origin')).toBe(true);
    expect(ops.has(`plan-1:${memberRegisterPath(owner, 'role')}`)).toBe(true);
    expect(result.conflictsIntroduced).toBe(1);

    // 应用到远端状态：相等的保持单候选；缺失的远端寄存器保持原值；并发差异形成冲突。
    const remoteState = freshState();
    const serverOps: SyncOp[] = [
      authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: LIB,
        planId: 'plan-1',
        replicaId: 'server',
        replicaSeq: 1,
        actorMemberId: owner,
        writes: [{ register: 'plan/title', value: 'Trip' }],
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: 0,
        opId: 'srv-title',
      }),
      authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: LIB,
        planId: 'plan-1',
        replicaId: 'server',
        replicaSeq: 2,
        actorMemberId: owner,
        writes: [{ register: 'plan/notes', value: 'Remote notes' }],
        knowledge: { frontier: { server: 1 }, sparse: [] },
        maxLamport: 1,
        opId: 'srv-notes',
      }),
      authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: LIB,
        planId: 'plan-1',
        replicaId: 'server',
        replicaSeq: 3,
        actorMemberId: owner,
        writes: [{ register: 'plan/accommodationStandard', value: '舒适型' }],
        knowledge: { frontier: { server: 2 }, sparse: [] },
        maxLamport: 2,
        opId: 'srv-std',
      }),
    ];
    expect(applyOps(remoteState, serverOps).every((entry) => entry.status === 'applied')).toBe(true);
    const applied = applyOps(remoteState, result.ops);
    expect(applied.every((entry) => entry.status === 'applied')).toBe(true);

    const projection = projectPlan(remoteState, 'plan-1');
    expect(projection.resolvedValues['plan/title']).toBe('Trip');
    expect(projection.registers['plan/title']?.candidates).toHaveLength(1);
    expect(projection.resolvedValues['plan/accommodationStandard']).toBe('舒适型');
    expect(projection.resolvedValues['plan/origin']).toBe('Shanghai');
    expect(projection.registers['plan/notes']?.status).toBe('conflict');
    expect(projection.registers['plan/notes']?.candidates.map((c) => c.opId).sort(compareUtf8)).toEqual(
      [
        'srv-notes',
        ...result.ops
          .filter((op) => op.writes[0]?.register === 'plan/notes')
          .map((op) => op.opId),
      ].sort(compareUtf8),
    );
    const conflicts = listConflicts(remoteState);
    expect(conflicts.map((c) => c.register)).toEqual(['plan/notes']);
  });

  it('treats local trashed vs remote alive lifecycle as a conflict after baseline apply', () => {
    const owner = 'owner-1';
    const local = makeLocalPlan(owner, {
      'plan/title': 'Trip',
      'plan/lifecycle': lifecycle(true, '2026-01-05T00:00:00.000Z'),
    });
    const remote: RemotePlanEntry = {
      ownerMemberId: owner,
      registers: {
        'plan/title': [makeRemoteCandidate('srv-title', 'Trip')],
        'plan/lifecycle': [makeRemoteCandidate('srv-life', lifecycle(false, null))],
      },
    };
    const result = computeSnapshotForkMerge(forkInput({ 'plan-1': local }, { 'plan-1': remote }));
    expect(result.stats.concurrentRegisters).toBe(1);
    expect(result.conflictsIntroduced).toBe(1);
    const lifecycleOps = result.ops.filter((op) => op.writes[0]?.register === 'plan/lifecycle');
    expect(lifecycleOps).toHaveLength(1);

    // 远端状态只含 title 与 lifecycle 存活候选。
    const remoteState = freshState();
    expect(
      applyOps(remoteState, [
        authorOp({
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
          libraryId: LIB,
          planId: 'plan-1',
          replicaId: 'server',
          replicaSeq: 1,
          actorMemberId: owner,
          writes: [
            { register: 'plan/lifecycle', value: lifecycle(false, null) },
            { register: 'plan/title', value: 'Trip' },
          ],
          knowledge: { frontier: {}, sparse: [] },
          maxLamport: 0,
          opId: 'srv-life',
        }),
      ]).every((entry) => entry.status === 'applied'),
    ).toBe(true);
    // 上面一次 srv-life 只有 origin seq1；makeRemoteCandidate 的 srv-title 不在状态里，
    // 但基线 title 因相等而不写入，因此只需验证 lifecycle 冲突。
    expect(applyOps(remoteState, result.ops).every((entry) => entry.status === 'applied')).toBe(true);
    const projection = projectPlan(remoteState, 'plan-1');
    expect(projection.lifecycle).toBe('conflict');
    expect(projection.deleted).toBe(false);
    expect(projection.registers['plan/lifecycle']?.candidates.map((c) => c.opId).sort(compareUtf8)).toEqual(
      ['srv-life', lifecycleOps[0]?.opId ?? ''].sort(compareUtf8),
    );
  });

  it('applies baseline ops deterministically to a remote state with pre-existing conflicts', () => {
    const owner = 'owner-1';
    const local = makeLocalPlan(owner, {
      'plan/title': 'Trip',
      'plan/notes': 'Local',
      'plan/origin': 'Beijing',
    });
    const remoteState = freshState();
    const serverA = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIB,
      planId: 'plan-1',
      replicaId: 'server-a',
      replicaSeq: 1,
      actorMemberId: owner,
      writes: [
        { register: 'plan/notes', value: 'Remote A' },
        { register: 'plan/title', value: 'Trip' },
      ],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
      opId: 'srv-a1',
    });
    const serverB = authorOp({
      protocolVersion: SYNC_PROTOCOL_VERSION,
      mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
      libraryId: LIB,
      planId: 'plan-1',
      replicaId: 'server-b',
      replicaSeq: 1,
      actorMemberId: owner,
      writes: [{ register: 'plan/notes', value: 'Remote B' }],
      knowledge: { frontier: {}, sparse: [] },
      maxLamport: 0,
      opId: 'srv-b1',
    });
    expect(applyOps(remoteState, [serverA, serverB]).every((entry) => entry.status === 'applied')).toBe(true);
    const remoteRegisters = JSON.parse(
      JSON.stringify(remoteState.plans['plan-1']?.registers ?? {}),
    ) as Record<string, Candidate[]>;
    const result = computeSnapshotForkMerge(
      forkInput({ 'plan-1': local }, { 'plan-1': { ownerMemberId: owner, registers: remoteRegisters } }),
    );

    const remoteClone = JSON.parse(JSON.stringify(remoteState)) as MergeState;
    const beforeConflicts = listConflicts(remoteClone).map((c) => c.register);
    expect(beforeConflicts).toEqual(['plan/notes']);
    expect(applyOps(remoteClone, result.ops).every((entry) => entry.status === 'applied')).toBe(true);
    const projection = projectPlan(remoteClone, 'plan-1');
    expect(projection.resolvedValues['plan/title']).toBe('Trip');
    expect(projection.resolvedValues['plan/origin']).toBe('Beijing');
    // 本地 notes 与远端 A/B 并发：三个候选均保留。
    const notesCandidates = projection.registers['plan/notes']?.candidates ?? [];
    expect(notesCandidates).toHaveLength(3);
    expect(notesCandidates.map((c) => c.value).sort()).toEqual(['Local', 'Remote A', 'Remote B']);
    expect(listConflicts(remoteClone).map((c) => c.register)).toEqual(['plan/notes']);

    // 重复投递基线操作为 duplicate。
    expect(applyOps(remoteClone, result.ops).every((entry) => entry.status === 'duplicate')).toBe(true);
  });
});

describe('SnapshotForkMerge: owner remapping', () => {
  it('remaps typed member-reference fields only and skips local owner member registers', () => {
    const localOwner = 'local-owner';
    const remoteOwner = 'remote-owner';
    const local = makeLocalPlan(localOwner, {
      'plan/title': 'Remapped Trip',
      'plan/notes': `owner is ${localOwner}`,
      'plan/origin': 'Shanghai',
      [memberRegisterPath('m-other', 'role')]: 'participant',
      [memberRegisterPath('m-other', 'lifecycle')]: { status: 'active' },
      [memberRegisterPath('m-other', 'profile')]: memberProfile('Other', 1),
      [itineraryVersionRegisterPath('v1', 'content')]: itineraryContent({
        createdByMemberId: localOwner,
      }),
      [itineraryVersionRegisterPath('v2', 'content')]: itineraryContent({
        createdByMemberId: 'm-other',
      }),
      [itineraryVersionRegisterPath('v3', 'content')]: itineraryContent({
        createdByMemberId: null,
      }),
      [itineraryVersionRegisterPath('v1', 'lifecycle')]: lifecycle(false, null),
      [expenseRegisterPath('e1', 'revision')]: expenseRevision({
        payerId: localOwner,
        participants: [localOwner, 'm-other'],
        shares: { [localOwner]: 6000, 'm-other': 6000 },
        attachmentIds: ['a1'],
      }),
      [expenseRegisterPath('e2', 'revision')]: expenseRevision({
        payerId: 'm-other',
        participants: ['m-other'],
        shares: { 'm-other': 12000 },
      }),
      [attachmentRegisterPath('a1', 'meta')]: attachmentMeta(),
    });
    const remote: RemotePlanEntry = {
      ownerMemberId: remoteOwner,
      registers: {
        'plan/title': [makeRemoteCandidate('srv-title', 'Remapped Trip')],
      },
    };
    const result = computeSnapshotForkMerge(forkInput({ 'plan-1': local }, { 'plan-1': remote }));
    expect(result.stats.remappedPlans).toBe(1);
    expect(result.stats.equalRegisters).toBe(1);
    expect(result.stats.concurrentRegisters).toBe(0);
    expect(result.conflictsIntroduced).toBe(0);
    expect(result.stats.localOnlyPlans).toBe(0);
    expect(result.stats.sameIdPlans).toBe(1);

    const ops = opMap(result.ops);
    // owner 成员寄存器被跳过。
    for (const field of ['role', 'lifecycle', 'profile'] as const) {
      expect(ops.has(`plan-1:${memberRegisterPath(localOwner, field)}`)).toBe(false);
    }
    expect(ops.has('plan-1:plan/title')).toBe(false);
    expect(ops.has('plan-1:plan/notes')).toBe(true);
    expect(ops.has(`plan-1:${memberRegisterPath('m-other', 'role')}`)).toBe(true);

    // 自由文本不重映射。
    expect(ops.get('plan-1:plan/notes')?.writes[0]?.value).toBe(`owner is ${localOwner}`);

    const v1 = ops.get(`plan-1:${itineraryVersionRegisterPath('v1', 'content')}`);
    expect(v1?.writes[0]?.value).toMatchObject({ createdByMemberId: remoteOwner });
    const v2 = ops.get(`plan-1:${itineraryVersionRegisterPath('v2', 'content')}`);
    expect(v2?.writes[0]?.value).toMatchObject({ createdByMemberId: 'm-other' });
    const v3 = ops.get(`plan-1:${itineraryVersionRegisterPath('v3', 'content')}`);
    expect(v3?.writes[0]?.value).toMatchObject({ createdByMemberId: null });

    const e1 = ops.get(`plan-1:${expenseRegisterPath('e1', 'revision')}`)?.writes[0]?.value as Record<
      string,
      unknown
    >;
    expect(e1?.['payerId']).toBe(remoteOwner);
    expect(e1?.['participants']).toEqual([remoteOwner, 'm-other']);
    expect(e1?.['shares']).toEqual({ [remoteOwner]: 6000, 'm-other': 6000 });
    expect(e1?.['attachmentIds']).toEqual(['a1']);

    const e2 = ops.get(`plan-1:${expenseRegisterPath('e2', 'revision')}`)?.writes[0]?.value as Record<
      string,
      unknown
    >;
    expect(e2?.['payerId']).toBe('m-other');
    expect(e2?.['participants']).toEqual(['m-other']);
    expect(e2?.['shares']).toEqual({ 'm-other': 12000 });

    // 所有操作 actorMemberId 使用服务端 owner，每个写值仍通过寄存器校验且哈希与值一致。
    for (const op of result.ops) {
      expect(op.actorMemberId).toBe(remoteOwner);
      const write = op.writes[0];
      expect(write).toBeDefined();
      if (!write) continue;
      const validation = validateRegisterValue(write.register, write.value);
      expect(validation.ok).toBe(true);
      if (validation.ok) expect(validation.valueHash).toBe(hashCanonicalValue(write.value));
    }

    // 基线操作应用到空状态后投影正确。
    const state = freshState();
    expect(applyOps(state, result.ops).every((entry) => entry.status === 'applied')).toBe(true);
    const projection = projectPlan(state, 'plan-1');
    expect(projection.resolvedValues[expenseRegisterPath('e1', 'revision')]).toEqual(e1);
    expect(projection.conflicts).toEqual([]);
  });

  it('keeps owner registers participating when local and remote owner ids are equal', () => {
    const owner = 'same-owner';
    const local = makeLocalPlan(owner, {
      [memberRegisterPath(owner, 'profile')]: memberProfile('Local Name', 5),
    });
    const remote: RemotePlanEntry = {
      ownerMemberId: owner,
      registers: {
        [memberRegisterPath(owner, 'profile')]: [
          makeRemoteCandidate('srv-profile', memberProfile('Remote Name', 1)),
        ],
      },
    };
    const result = computeSnapshotForkMerge(forkInput({ 'plan-1': local }, { 'plan-1': remote }));
    expect(result.stats.remappedPlans).toBe(0);
    expect(result.stats.concurrentRegisters).toBe(1);
    const ops = opMap(result.ops);
    const profileOp = ops.get(`plan-1:${memberRegisterPath(owner, 'profile')}`);
    expect(profileOp).toBeDefined();
    expect(profileOp?.actorMemberId).toBe(owner);
    expect(profileOp?.writes[0]?.value).toEqual(memberProfile('Local Name', 5));
    expect(ops.has(`plan-1:${memberRegisterPath(owner, 'role')}`)).toBe(true);
    expect(ops.has(`plan-1:${memberRegisterPath(owner, 'lifecycle')}`)).toBe(true);
  });

  it('rejects owner id collisions', () => {
    const localOwner = 'local-owner';
    const remoteOwner = 'remote-owner';
    const remote: RemotePlanEntry = { ownerMemberId: remoteOwner, registers: {} };

    // 本地存在与服务端 owner 同 ID 的另一成员。
    const withOtherMember = makeLocalPlan(localOwner, {
      [memberRegisterPath(remoteOwner, 'profile')]: memberProfile('Other'),
    });
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({ 'plan-1': withOtherMember }, { 'plan-1': remote })),
      SYNC_ERROR_CODES.OWNER_MEMBER_ID_COLLISION,
    );

    // shares 键中同时存在本地 owner 与服务端 owner。
    const withShareCollision = makeLocalPlan(localOwner, {
      [expenseRegisterPath('e1', 'revision')]: expenseRevision({
        payerId: localOwner,
        participants: [localOwner],
        shares: { [localOwner]: 100, [remoteOwner]: 200 },
      }),
    });
    expectKernelCode(
      () =>
        computeSnapshotForkMerge(
          forkInput({ 'plan-1': withShareCollision }, { 'plan-1': remote }),
        ),
      SYNC_ERROR_CODES.OWNER_MEMBER_ID_COLLISION,
    );
  });

  it('deduplicates participants when both local and remote owner references appear', () => {
    const localOwner = 'local-owner';
    const remoteOwner = 'remote-owner';
    const local = makeLocalPlan(localOwner, {
      [expenseRegisterPath('e1', 'revision')]: expenseRevision({
        payerId: localOwner,
        participants: [localOwner, remoteOwner, 'm-other'],
        shares: { [localOwner]: 300, 'm-other': 200 },
      }),
    });
    const result = computeSnapshotForkMerge(
      forkInput(
        { 'plan-1': local },
        { 'plan-1': { ownerMemberId: remoteOwner, registers: {} } },
      ),
    );
    const op = opMap(result.ops).get(`plan-1:${expenseRegisterPath('e1', 'revision')}`);
    const value = op?.writes[0]?.value as Record<string, unknown>;
    expect(value['participants']).toEqual([remoteOwner, 'm-other']);
    expect(value['shares']).toEqual({ [remoteOwner]: 300, 'm-other': 200 });
  });
});

describe('SnapshotForkMerge: owner validation', () => {
  it('requires exactly one active local owner', () => {
    const remote: Record<string, RemotePlanEntry> = {
      'plan-1': { ownerMemberId: 'remote-owner', registers: {} },
    };
    // 缺少 lifecycle -> 没有 active owner。
    const missingLifecycle = makeLocalPlan('owner-1');
    delete missingLifecycle[memberRegisterPath('owner-1', 'lifecycle')];
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({ 'plan-1': missingLifecycle }, remote)),
      SYNC_ERROR_CODES.MISSING_LOCAL_OWNER,
    );

    // lifecycle 为 left。
    const leftOwner = makeLocalPlan('owner-1', {
      [memberRegisterPath('owner-1', 'lifecycle')]: { status: 'left' },
    });
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({ 'plan-1': leftOwner }, remote)),
      SYNC_ERROR_CODES.MISSING_LOCAL_OWNER,
    );

    // 没有 owner 角色。
    const noOwner = makeLocalPlan('owner-1');
    delete noOwner[memberRegisterPath('owner-1', 'role')];
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({ 'plan-1': noOwner }, remote)),
      SYNC_ERROR_CODES.MISSING_LOCAL_OWNER,
    );

    // 两个 active owner。
    const twoOwners = makeLocalPlan('owner-1', {
      [memberRegisterPath('owner-2', 'role')]: 'owner',
      [memberRegisterPath('owner-2', 'lifecycle')]: { status: 'active' },
      [memberRegisterPath('owner-2', 'profile')]: memberProfile('Second', 1),
    });
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({ 'plan-1': twoOwners }, remote)),
      SYNC_ERROR_CODES.MULTIPLE_LOCAL_OWNERS,
    );

    // 非 active 的第二个 owner 不影响唯一 active owner。
    const inactiveSecondOwner = makeLocalPlan('owner-1', {
      [memberRegisterPath('owner-2', 'role')]: 'owner',
      [memberRegisterPath('owner-2', 'lifecycle')]: { status: 'left' },
    });
    const result = computeSnapshotForkMerge(
      forkInput({ 'plan-1': inactiveSecondOwner }, remote),
    );
    expect(result.stats.remappedPlans).toBe(1);
  });

  it('requires remote ownerMemberId for same-id plans', () => {
    const local = makeLocalPlan('owner-1');
    expectKernelCode(
      () =>
        computeSnapshotForkMerge(
          forkInput({ 'plan-1': local }, { 'plan-1': { registers: {} } }),
        ),
      SYNC_ERROR_CODES.MISSING_REMOTE_OWNER,
    );
    expectKernelCode(
      () =>
        computeSnapshotForkMerge(
          forkInput({ 'plan-1': local }, { 'plan-1': { ownerMemberId: '', registers: {} } }),
        ),
      SYNC_ERROR_CODES.MISSING_REMOTE_OWNER,
    );
  });

  it('validates input versions, identifiers and local register maps', () => {
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({}, {}, { protocolVersion: 2 })),
      SYNC_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
    );
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({}, {}, { mergeRulesVersion: 3 })),
      SYNC_ERROR_CODES.UNSUPPORTED_MERGE_RULES_VERSION,
    );
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({}, {}, { bindingSessionId: '' })),
      SYNC_ERROR_CODES.INVALID_OP,
    );
    expectKernelCode(
      () => computeSnapshotForkMerge(forkInput({}, {}, { libraryId: 'e\u0301' })),
      SYNC_ERROR_CODES.INVALID_OP,
    );
    expectKernelCode(
      () =>
        computeSnapshotForkMerge(
          forkInput({ 'plan-1': { ...makeLocalPlan('o'), 'plan/unknown': 1 } }),
        ),
      SYNC_ERROR_CODES.INVALID_REGISTER_PATH,
    );
    expectKernelCode(
      () =>
        computeSnapshotForkMerge(
          forkInput({ 'plan-1': { ...makeLocalPlan('o'), 'plan/travelers': 1.5 } }),
        ),
      SYNC_ERROR_CODES.INVALID_REGISTER_VALUE,
    );
  });
});

describe('SnapshotForkMerge: plan id validation and prototype-named ids', () => {
  const owner = 'owner-1';

  for (const invalidId of ['', 'e\u0301']) {
    it(`rejects invalid local plan id ${JSON.stringify(invalidId)} even when diff emits zero writes`, () => {
      const local = makeLocalPlan(owner, { 'plan/title': 'Same' });
      const remoteEntries: Array<[string, Candidate[]]> = Object.entries(local).map(
        ([register, value], index) => [
          register,
          [makeRemoteCandidate(`srv-${index}`, value)],
        ],
      );
      const remoteRegisters = ownRecord(remoteEntries);
      const localPlans = ownRecord<Record<string, unknown>>([[invalidId, local]]);
      const remotePlans = ownRecord<RemotePlanEntry>([
        [invalidId, { ownerMemberId: owner, registers: remoteRegisters }],
      ]);
      expectKernelCode(
        () => computeSnapshotForkMerge(forkInput(localPlans, remotePlans)),
        SYNC_ERROR_CODES.INVALID_OP,
      );
    });

    it(`rejects invalid remote plan id ${JSON.stringify(invalidId)} even when local space is empty`, () => {
      const localPlans = ownRecord<Record<string, unknown>>([]);
      const remotePlans = ownRecord<RemotePlanEntry>([
        [invalidId, { ownerMemberId: 'someone', registers: {} }],
      ]);
      expectKernelCode(
        () => computeSnapshotForkMerge(forkInput(localPlans, remotePlans)),
        SYNC_ERROR_CODES.INVALID_OP,
      );
    });
  }

  it('supports prototype-named plan and member ids in local and remote maps', () => {
    const samePlan = makeLocalPlan(owner, { 'plan/title': 'Same' });
    const remoteEntries: Array<[string, Candidate[]]> = Object.entries(samePlan).map(
      ([register, value], index) => [register, [makeRemoteCandidate(`srv-${index}`, value)]],
    );
    const remoteRegisters = ownRecord(remoteEntries);
    const localPlans = ownRecord<Record<string, unknown>>([
      ['__proto__', makeLocalPlan(owner, { 'plan/title': 'Proto' })],
      ['constructor', samePlan],
      ['toString', makeLocalPlan('__proto__', { 'plan/title': 'MemberProto' })],
    ]);
    const remotePlans = ownRecord<RemotePlanEntry>([
      ['constructor', { ownerMemberId: owner, registers: remoteRegisters }],
      ['hasOwnProperty', { ownerMemberId: 'someone', registers: {} }],
    ]);

    const result = computeSnapshotForkMerge(forkInput(localPlans, remotePlans));
    expect(result.stats.localPlans).toBe(3);
    expect(result.stats.sameIdPlans).toBe(1);
    expect(result.stats.equalRegisters).toBe(4);
    expect(result.stats.localOnlyPlans).toBe(2);
    expect(result.stats.remoteOnlyPlans).toBe(1);
    expect(result.ops.some((op) => op.planId === 'constructor')).toBe(false);
    expect(result.ops.some((op) => op.planId === '__proto__')).toBe(true);
    expect(result.ops.some((op) => op.planId === 'toString')).toBe(true);
    expect(result.ops.every((op) => op.actorMemberId.length > 0)).toBe(true);

    const state = freshState();
    expect(applyOps(state, result.ops).every((entry) => entry.status === 'applied')).toBe(true);
    expect(Object.getPrototypeOf(state.plans)).toBe(Object.prototype);
    expect(hasOwnKey(state.plans, '__proto__')).toBe(true);
    expect(hasOwnKey(state.plans, 'constructor')).toBe(false);
    expect(projectPlan(state, '__proto__').resolvedValues['plan/title']).toBe('Proto');
    expect(projectPlan(state, 'toString').resolvedValues['plan/title']).toBe('MemberProto');
    expect(
      projectPlan(state, 'toString').resolvedValues[memberRegisterPath('__proto__', 'role')],
    ).toBe('owner');

    const snapshot = exportSnapshot(state);
    const roundTrip = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
    expect(hasOwnKey(roundTrip.plans, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(roundTrip.plans)).toBe(Object.prototype);
    expect(ownValue(roundTrip.plans, 'toString')).toEqual(ownValue(snapshot.plans, 'toString'));
  });
});

describe('SnapshotForkMerge: deterministic baseline ops and previews', () => {
  const localOwner = 'owner-local';
  const remoteOwner = 'owner-remote';

  function sampleInput(session: string): SnapshotForkMergeInput {
    const planA = makeLocalPlan(localOwner, {
      'plan/title': 'A',
      'plan/notes': 'A notes',
      [itineraryVersionRegisterPath('v1', 'content')]: itineraryContent({
        createdByMemberId: localOwner,
      }),
      [expenseRegisterPath('e1', 'revision')]: expenseRevision({
        payerId: localOwner,
        participants: [localOwner],
        shares: { [localOwner]: 12000 },
      }),
    });
    const planB = makeLocalPlan('owner-b', {
      'plan/title': 'B',
      'plan/lifecycle': lifecycle(true, '2026-01-01T00:00:00.000Z'),
    });
    const remapped = makeLocalPlan(localOwner, {
      'plan/title': 'Remote',
      'plan/notes': 'Remapped notes',
    });
    return forkInput(
      { 'plan-a': planA, 'plan-b': planB, 'plan-shared': remapped },
      {
        'plan-shared': {
          ownerMemberId: remoteOwner,
          registers: {
            'plan/title': [makeRemoteCandidate('srv-title', 'Remote')],
            'plan/notes': [makeRemoteCandidate('srv-notes', 'Old remote notes')],
          },
        },
        'plan-remote-only': { ownerMemberId: 'someone', registers: {} },
      },
      { bindingSessionId: session },
    );
  }

  it('is deterministic for the same session and input', () => {
    const first = computeSnapshotForkMerge(sampleInput(SESSION));
    const second = computeSnapshotForkMerge(sampleInput(SESSION));
    expect(second).toEqual(first);
    expect(second.previewHash).toBe(first.previewHash);
    expect(first.stats.remoteOnlyPlans).toBe(1);
    expect(first.stats.localPlans).toBe(3);
    expect(first.stats.localOnlyPlans).toBe(2);
    expect(first.stats.sameIdPlans).toBe(1);
    expect(first.stats.remappedPlans).toBe(1);
    expect(first.stats.concurrentRegisters).toBe(1);
    expect(first.conflictsIntroduced).toBe(1);
    expect(first.stats.baselineOps).toBe(first.ops.length);
  });

  it('orders baseline ops by planId/register, uses sequential replica seq/lamport and frontier-only context', () => {
    const result = computeSnapshotForkMerge(sampleInput(SESSION));
    const replicaId = baselineReplicaId(SESSION);
    expect(replicaId).toBe(`bind:${SESSION}`);
    expect(result.ops.length).toBeGreaterThan(0);

    let previousKey: [string, string] | null = null;
    result.ops.forEach((op, index) => {
      const seq = index + 1;
      const write = op.writes[0];
      expect(write).toBeDefined();
      if (!write) return;
      expect(op.replicaId).toBe(replicaId);
      expect(op.replicaSeq).toBe(seq);
      expect(op.lamport).toBe(seq);
      expect(op.writes).toHaveLength(1);
      expect(parseRegisterPath(write.register).path).toBe(write.register);
      expect(op.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(op.opId).toBe(
        computeBaselineOpId({
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
          libraryId: LIB,
          bindingSessionId: SESSION,
          planId: op.planId,
          register: write.register,
        }),
      );
      expect(op.opId.startsWith('bo_')).toBe(true);
      expect(op.causalContext.sparse).toEqual([]);
      if (seq === 1) {
        expect(op.causalContext.frontier).toEqual({});
      } else {
        expect(op.causalContext.frontier).toEqual({ [replicaId]: seq - 1 });
      }
      if (previousKey) {
        const [prevPlan, prevRegister] = previousKey;
        const byPlan = compareUtf8(prevPlan, op.planId);
        expect(byPlan <= 0).toBe(true);
        if (byPlan === 0) expect(compareUtf8(prevRegister, write.register)).toBeLessThan(0);
      }
      previousKey = [op.planId, write.register];
    });

    expect(result.ops.map((op) => op.planId)).toEqual([
      ...result.ops.map((op) => op.planId).sort(compareUtf8),
    ]);

    expect(result.previewHash).toBe(
      computePreviewHash({
        libraryId: LIB,
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        bindingSessionId: SESSION,
        ops: result.ops.map((op) => ({ opId: op.opId, payloadHash: op.payloadHash })),
      }),
    );
  });

  it('produces different op ids, payloads and preview hash for a different session', () => {
    const first = computeSnapshotForkMerge(sampleInput(SESSION));
    const other = computeSnapshotForkMerge(sampleInput('session-2'));
    expect(other.ops).toHaveLength(first.ops.length);
    expect(other.previewHash).not.toBe(first.previewHash);
    expect(other.ops.map((op) => op.opId)).not.toEqual(first.ops.map((op) => op.opId));
    expect(other.ops.map((op) => op.replicaId)).not.toEqual(first.ops.map((op) => op.replicaId));
    expect(other.ops.map((op) => op.payloadHash)).not.toEqual(
      first.ops.map((op) => op.payloadHash),
    );
    expect(other.ops[0]?.opId).toBe(
      computeBaselineOpId({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: LIB,
        bindingSessionId: 'session-2',
        planId: other.ops[0]?.planId ?? '',
        register: other.ops[0]?.writes[0]?.register ?? '',
      }),
    );
    // 新会话的基线操作也可独立应用。
    const state = freshState();
    expect(applyOps(state, other.ops).every((entry) => entry.status === 'applied')).toBe(true);
  });
});
