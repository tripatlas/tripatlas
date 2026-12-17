/**
 * 已绑定计划的基线令牌校验。
 *
 * Web 端写入必须携带 `base_revision_id`（投影 etag 或 52 位 revision 数值字符串）；
 * 缺失返回 `400 BASELINE_REQUIRED`，过期返回 `409 CONFLICT` 并附当前 revision、
 * 完整冲突候选与解决端点。可选 `base_tokens` 按寄存器路径做更细粒度校验。
 */
import {
  derivePlanProjectionEtag,
  deriveProjectionRevision,
  listConflicts,
  type MergeState,
  type PlanProjection,
} from '@tripatlas/sync';

import { AppError } from '../../lib/errors.js';

/** 单寄存器基线令牌校验结果。 */
export interface BaselineCheckInput {
  planId: string;
  state: MergeState;
  projection: PlanProjection;
  baseRevisionId?: string | null;
  baseTokens?: Record<string, string> | null;
}

function describeConflict(planId: string, conflict: ReturnType<typeof listConflicts>[number]) {
  return {
    conflict_id: conflict.conflictId,
    register: conflict.register,
    candidates: conflict.candidates.map((candidate) => ({
      op_id: candidate.opId,
      origin: candidate.origin,
      value: candidate.value,
      value_hash: candidate.valueHash,
    })),
    resolution_endpoint: `/api/plans/${encodeURIComponent(planId)}/sync-commands/conflicts/${conflict.conflictId}/resolve`,
  };
}

/** 校验命令基线；不通过时抛出 400/409 AppError。 */
export function assertBoundCommandBaseline(input: BaselineCheckInput): void {
  const { planId, state, projection } = input;
  const currentEtag = derivePlanProjectionEtag(projection);
  const currentRevision = deriveProjectionRevision(projection);
  const conflicts = listConflicts(state)
    .filter((conflict) => conflict.planId === planId)
    .map((conflict) => describeConflict(planId, conflict));

  const token = input.baseRevisionId?.trim() ?? '';
  if (token.length === 0) {
    throw new AppError(
      400,
      'BASELINE_REQUIRED',
      {
        plan_id: planId,
        field: 'base_revision_id',
        current_revision: currentRevision,
        projection_etag: currentEtag,
      },
      '已绑定计划的写入必须携带基线令牌 base_revision_id',
    );
  }
  if (token !== currentEtag && token !== String(currentRevision)) {
    throw new AppError(
      409,
      'CONFLICT',
      {
        reason: 'baseline_stale',
        plan_id: planId,
        expected_revision: token,
        current_revision: currentRevision,
        projection_etag: currentEtag,
        active_version_id: projection.activeVersionId,
        conflicts,
      },
      '计划版本已变化，请刷新后重试',
    );
  }

  if (input.baseTokens) {
    for (const [registerPath, expected] of Object.entries(input.baseTokens)) {
      const register = projection.registers[registerPath];
      const actual = register && register.status === 'resolved' ? register.valueHash ?? null : null;
      const actualToken = actual ?? 'absent';
      if (expected !== actualToken) {
        const registerConflict = conflicts.find((item) => item.register === registerPath) ?? null;
        throw new AppError(
          409,
          'CONFLICT',
          {
            reason: 'baseline_token_mismatch',
            plan_id: planId,
            register: registerPath,
            expected_token: expected,
            current_token: actualToken,
            current_revision: currentRevision,
            projection_etag: currentEtag,
            current:
              register && register.status === 'resolved'
                ? { status: 'resolved', value: register.value ?? null, value_hash: actual }
                : {
                    status: register?.status ?? 'absent',
                    candidates: (register?.candidates ?? []).map((candidate) => ({
                      op_id: candidate.opId,
                      origin: candidate.origin,
                      value: candidate.value,
                      value_hash: candidate.valueHash,
                    })),
                  },
            conflict_id: registerConflict?.conflict_id ?? null,
            conflicts,
          },
          '基线令牌已过期，请刷新后重试',
        );
      }
    }
  }
}
