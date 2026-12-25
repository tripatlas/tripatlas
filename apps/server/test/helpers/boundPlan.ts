/**
 * 已绑定计划测试夹具：在库中登记同步库、计划寄存器基线与绑定关系并物化投影。
 */
import {
  applyOp,
  authorOp,
  createMergeState,
  listConflicts,
  planRegisterPath,
  projectPlan,
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MergeState,
} from '@tripatlas/sync';

import { newId, nowIso } from '../../src/lib/ids.js';
import { SyncLibraryRepository } from '../../src/modules/syncLibrary/repository.js';
import { materializeServerPlanProjection } from '../../src/modules/syncLibrary/projectionMaterializer.js';
import type { Harness } from './harness.js';
import { buildTripV1 } from './tripV1.js';

export function buildBoundPayload(title: string): Record<string, unknown> {
  return buildTripV1(title, { days: 2, origin: '昆明', destination: '大理' }) as unknown as Record<string, unknown>;
}

export async function seedBoundPlan(
  harness: Harness,
  userId: string,
  planId: string,
  ownerMemberId: string,
): Promise<{ libraryId: string; baselineOps: number; lastSeq: number }> {
  const now = nowIso();
  const registers: Record<string, unknown> = {
    [planRegisterPath('title')]: '命令层测试计划',
    [planRegisterPath('origin')]: '昆明',
    [planRegisterPath('destinations')]: ['大理'],
    [planRegisterPath('dates')]: { from: null, to: null },
    [planRegisterPath('travelers')]: 2,
    [planRegisterPath('budget')]: { minYuan: null, maxYuan: null },
    [planRegisterPath('preferences')]: {},
    [planRegisterPath('accommodationStandard')]: null,
    [planRegisterPath('memberRoles')]: [],
    [planRegisterPath('notes')]: null,
    [planRegisterPath('lifecycle')]: { deleted: false, deletedAt: null },
    [planRegisterPath('activeVersionId')]: null,
    [`member/${ownerMemberId}/profile`]: { displayName: '命令测试', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
  let libraryId = '';
  let baselineOps = 0;
  let lastSeq = 0;
  await harness.db.transaction(async (tx) => {
    const repo = new SyncLibraryRepository(tx);
    const library = await repo.ensureLibrary(userId, () => newId('lib'), now);
    libraryId = library.id;
    const existingState = await repo.findState(library.id);
    const state: MergeState = existingState
      ? (JSON.parse(String(existingState.state_json)) as MergeState)
      : createMergeState({
          libraryId: library.id,
          protocolVersion: SYNC_PROTOCOL_VERSION,
          mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        });
    const replicaId = `seed:${planId}`;
    const paths = Object.keys(registers).sort();
    let replicaSeq = 0;
    for (const path of paths) {
      replicaSeq += 1;
      const op = authorOp({
        protocolVersion: SYNC_PROTOCOL_VERSION,
        mergeRulesVersion: SYNC_MERGE_RULES_VERSION,
        libraryId: library.id,
        planId,
        replicaId,
        replicaSeq,
        actorMemberId: ownerMemberId,
        writes: [{ register: path, value: registers[path] }],
        knowledge: state.knowledge,
        maxLamport: state.maxLamport,
      });
      const applied = applyOp(state, op);
      if (applied.status !== 'applied') {
        throw new Error(`seed apply failed: ${applied.status} ${applied.code ?? ''}`);
      }
      const { librarySeq } = await repo.allocateLibrarySeq(library.id, now);
      await repo.insertOp({
        libraryId: library.id,
        librarySeq,
        opId: op.opId,
        planId,
        replicaId: op.replicaId,
        replicaSeq: op.replicaSeq,
        lamport: op.lamport,
        actorMemberId: op.actorMemberId,
        actorUserId: userId,
        deviceId: null,
        opType: 'baseline',
        payloadHash: op.payloadHash,
        payloadJson: JSON.stringify(op),
        createdAt: now,
      });
      lastSeq = librarySeq;
    }
    baselineOps = paths.length;
    const bindingSessionId = `bind_${planId}`;
    await tx.exec(
      `INSERT INTO plan_library_bindings
         (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
          bound_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)
       ON CONFLICT (plan_id) DO UPDATE SET
         library_id = excluded.library_id,
         owner_user_id = excluded.owner_user_id,
         binding_session_id = excluded.binding_session_id,
         bound_by_device_id = NULL,
         baseline_seq = excluded.baseline_seq,
         updated_at = excluded.updated_at`,
      [planId, library.id, userId, bindingSessionId, lastSeq, now, now, now],
    );
    const seededOps = await tx.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM sync_ops WHERE library_id = ? AND plan_id = ?',
      [library.id, planId],
    );
    baselineOps = Number(seededOps.rows[0]?.count ?? 0);
    await repo.upsertState({
      libraryId: library.id,
      epoch: library.epoch,
      librarySeq: lastSeq,
      stateJson: JSON.stringify(state),
      now,
    });
    const projection = projectPlan(state, planId);
    await repo.replaceConflicts(
      library.id,
      planId,
      listConflicts(state)
        .filter((conflict) => conflict.planId === planId)
        .map((conflict) => ({
          conflictId: conflict.conflictId,
          register: conflict.register,
          candidates: conflict.candidates,
        })),
      now,
    );
    await materializeServerPlanProjection(tx, projection, {
      now,
      accountLinks: { [ownerMemberId]: userId },
      fallbackOwnerUserId: userId,
    });
  });
  return { libraryId, baselineOps, lastSeq };
}
