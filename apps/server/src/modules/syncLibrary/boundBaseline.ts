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
  type ProjectedRegister,
} from '@tripatlas/sync';

import { AppError } from '../../lib/errors.js';

/** 未解析或缺失寄存器的基线令牌值。 */
export const ABSENT_BASELINE_TOKEN = 'absent';

/** 单寄存器基线视图。 */
export interface BaselineRegisterView {
  status: ProjectedRegister['status'];
  token: string;
  value_hash: string | null;
}

/** 计划当前基线快照（字段组令牌与投影 etag/revision 同源计算）。 */
export interface PlanBaselineView {
  revision: number;
  projectionEtag: string;
  tokens: Record<string, string>;
  registers: Record<string, BaselineRegisterView>;
}

/** 单寄存器基线令牌：仅已解析寄存器使用 valueHash，其余统一为 `absent`。 */
export function deriveRegisterBaselineToken(register: ProjectedRegister | undefined): string {
  if (!register || register.status !== 'resolved') return ABSENT_BASELINE_TOKEN;
  return register.valueHash ?? ABSENT_BASELINE_TOKEN;
}

/** 读取投影的完整基线：revision、etag、字段组令牌与状态，供 Web 表单提交携带。 */
export function derivePlanBaseline(projection: PlanProjection): PlanBaselineView {
  const tokens: Record<string, string> = {};
  const registers: Record<string, BaselineRegisterView> = {};
  for (const path of Object.keys(projection.registers).sort()) {
    const register = projection.registers[path];
    const token = deriveRegisterBaselineToken(register);
    tokens[path] = token;
    registers[path] = {
      status: register?.status ?? 'absent',
      token,
      value_hash: register && register.status === 'resolved' ? (register.valueHash ?? null) : null,
    };
  }
  return {
    revision: deriveProjectionRevision(projection),
    projectionEtag: derivePlanProjectionEtag(projection),
    tokens,
    registers,
  };
}

/** 单寄存器基线令牌校验结果。 */
export interface BaselineCheckInput {
  /** 只在覆盖所有关联字段时才允许跳过全局版本校验。 */
  requiredTokens?: readonly string[];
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
  // 携带字段组令牌时按字段组校验：其他寄存器（如另一台设备改的账单/成员）变化
  // 只会推进全计划 revision，不应连带拒绝本次与这些字段无关的写入。
  // 未携带字段组令牌的旧调用方仍要求全计划 revision/etag 一致。
  const tokens = input.baseTokens;
  const hasFieldTokens = tokens && Object.keys(tokens).length > 0 &&
    (input.requiredTokens ?? []).every((path) => Object.hasOwn(tokens, path));
  if (!hasFieldTokens && token !== currentEtag && token !== String(currentRevision)) {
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
      const actualToken = deriveRegisterBaselineToken(register);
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
