/**
 * 已绑定计划的服务端命令层。
 *
 * 单事务完成：权限与基线校验（回调内）→ 生成操作信封 → 持有库行锁分配 `library_seq` →
 * 追加操作日志 → 共享合并引擎应用 → 投影物化回旧表/读模型 → 刷新冲突与配额 → 审计 →
 * 写入幂等命令回执。审计只记录操作类型、操作者成员、设备与序号，不记录载荷正文。
 */
import {
  SYNC_MERGE_RULES_VERSION,
  SYNC_PROTOCOL_VERSION,
  SyncKernelError,
  applyOp,
  authorOp,
  listConflicts,
  projectPlan,
  type MergeState,
  type PlanProjection,
  type SyncOp,
} from '@tripatlas/sync';

import type { MemberRole } from '@tripatlas/core';
import { hasCapability, type Capability } from '@tripatlas/core/permissions';
import type { Database, Tx } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { assertBoundCommandBaseline } from './boundBaseline.js';
import { materializeServerPlanProjection } from './projectionMaterializer.js';
import { SyncLibraryRepository, type BindingRow, type LibraryRow } from './repository.js';

/** 命令层执行依赖。 */
export interface BoundCommandDeps {
  db: Database;
  logger: Logger;
}

/** 操作者上下文。 */
export interface BoundCommandActor {
  /** Web 登录账号（绑定账号或计划有效成员）。 */
  userId: string;
  /** 计划内成员 id（同步操作信封的 actorMemberId）。 */
  actorMemberId: string;
  /** 平台角色快照（写入审计）。 */
  platformRole: string;
  /** 请求来源。 */
  ip: string;
  userAgent: string | null;
  requestId: string | null;
  /** 成员在计划内的角色（用于命令能力校验）。 */
  memberRole: MemberRole;
  /** 设备凭证 id（若由设备凭证发起）。 */
  deviceId?: string | null;
}

/** 命令执行回调可见的上下文。 */
export interface BoundCommandContext {
  tx: Tx;
  library: LibraryRow;
  binding: BindingRow;
  epoch: number;
  planId: string;
  ownerUserId: string;
  actorMemberId: string;
  memberRole: MemberRole;
  state: MergeState;
  projection: PlanProjection;
  now: string;
  /** 操作者审计上下文（供命令构造器写业务审计）。 */
  actorUserId: string;
  actorPlatformRole: string;
  actorIp: string;
  actorUserAgent: string | null;
  actorRequestId: string | null;
}

/** 回调返回的命令结果。 */
export interface BoundCommandOutput {
  /** 草稿改变行程长度时同步已有的在线计划显式天数。 */
  explicitPlanDays?: number;
  /** 写入的寄存器（至少一个；按寄存器路径唯一）；值由操作信封校验。 */
  writes?: ReadonlyArray<{ register: string; value: unknown }>;
  /** 冲突解决声明（此时 writes 必须恰好写 resolution.register）。 */
  resolution?: {
    register: string;
    resolvedCandidateIds: readonly string[];
    chosen: { candidateId: string } | { value: unknown };
  };
  /** 合并进最终响应的业务字段（不得包含令牌等敏感信息）。 */
  result: Record<string, unknown>;
  /** 审计 before 摘要（可选，不含载荷正文）。 */
  auditBefore?: unknown;
  /** 审计 after 附加摘要（可选，不含载荷正文）。 */
  auditAfter?: Record<string, unknown>;
  /** 命令建立的成员账号链接（memberId → userId），物化成员档案后写入账号链接表。 */
  accountLinks?: Readonly<Record<string, string | null>>;
  /** 幂等重放：命令已在此前完成（如草稿已采纳），不生成新操作、不写审计，直接返回既有结果。 */
  replay?: boolean;
}

/** 执行参数。 */
export interface BoundCommandSpec {
  planId: string;
  opType: string;
  actor: BoundCommandActor;
  /** 幂等键（可选；来自 Idempotency-Key 头或请求体 client_mutation_id）。 */
  idempotencyKey?: string | null;
  /** 基线校验；默认要求 base_revision_id，冲突解决等命令可显式跳过。 */
  baseline?: {
    baseRevisionId?: string | null;
    baseTokens?: Record<string, string> | null;
    skip?: boolean;
  };
}

const SERVER_COMMAND_REPLICA_PREFIX = 'srv:';

function normalizeIdempotencyKey(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (value.length === 0) return null;
  if (value.length > 128) {
    throw AppError.validation({ idempotency_key: '幂等键最长 128 个字符' });
  }
  return value;
}

async function loadAccountLinksForProjection(
  tx: Tx,
  planId: string,
  projection: PlanProjection,
  ownerUserId: string,
): Promise<Record<string, string | null>> {
  const rows = await tx.query<{ member_id: string; user_id: string | null }>(
    'SELECT member_id, user_id FROM plan_member_accounts WHERE plan_id = ?',
    [planId],
  );
  const links: Record<string, string | null> = {};
  let ownerLinked = false;
  for (const row of rows.rows) {
    links[row.member_id] = row.user_id;
    if (row.user_id === ownerUserId) ownerLinked = true;
  }
  if (!ownerLinked) {
    const ownerCandidates: string[] = [];
    for (const [path, register] of Object.entries(projection.registers)) {
      const match = /^member\/(.+)\/role$/.exec(path);
      if (match && register.status === 'resolved' && register.value === 'owner') {
        ownerCandidates.push(match[1] ?? '');
      }
    }
    if (ownerCandidates.length === 1 && ownerCandidates[0]) {
      links[ownerCandidates[0]] = ownerUserId;
    }
  }
  return links;
}

/** 各类同步命令对应的最低成员能力。 */
const COMMAND_CAPABILITY: Record<string, Capability> = {
  'plan.update': 'itinerary:write',
  'plan.delete': 'plan:delete',
  'plan.restore': 'plan:delete',
  'member.add': 'member:manage',
  'member.update': 'member:manage',
  'member.remove': 'member:manage',
  'member.unlink': 'member:manage',
  'member.leave': 'itinerary:read',
  'version.create': 'itinerary:write',
  'version.set_phases': 'itinerary:write',
  'version.activate': 'itinerary:write',
  'version.delete': 'itinerary:write',
  'expense.create': 'expense:create',
  'expense.update': 'expense:update',
  'expense.delete': 'expense:delete',
  'expense.restore': 'expense:delete',
  'attachment.add': 'expense:update',
  'attachment.delete': 'expense:update',
  'draft.adopt': 'itinerary:write',
  'archive.create': 'itinerary:write',
  'archive.restore': 'itinerary:write',
  'archive.promote': 'itinerary:write',
  'archive.delete': 'itinerary:write',
};

/**
 * 执行一条已绑定计划的命令。
 *
 * @returns 最终响应对象（与幂等回执中保存的内容一致）。
 */
export async function executeBoundCommand(
  deps: BoundCommandDeps,
  spec: BoundCommandSpec,
  build: (ctx: BoundCommandContext) => Promise<BoundCommandOutput> | BoundCommandOutput,
): Promise<Record<string, unknown>> {
  const idempotencyKey = normalizeIdempotencyKey(spec.idempotencyKey);
  const now = nowIso();

  return deps.db.transaction(async (tx) => {
    const repo = new SyncLibraryRepository(tx);
    const binding = await repo.findBindingByPlan(spec.planId);
    if (!binding) {
      throw new AppError(409, 'CONFLICT', { reason: 'plan_not_bound', plan_id: spec.planId }, '计划尚未绑定同步空间，不能使用同步命令层');
    }
    const requiredCapability = COMMAND_CAPABILITY[spec.opType];
    if (
      spec.opType !== 'member.accept' &&
      spec.opType !== 'conflict.resolve' &&
      (!requiredCapability || !hasCapability(spec.actor.memberRole, requiredCapability))
    ) {
      throw AppError.forbidden(
        {
          reason: 'bound_plan_capability_denied',
          plan_id: spec.planId,
          command: spec.opType,
          role: spec.actor.memberRole,
        },
        '当前角色无权执行该同步命令',
      );
    }
    const library = await repo.lockLibrary(binding.library_id);
    if (!library) throw new AppError(409, 'CONFLICT', { reason: 'library_missing' }, '账号计划库不存在');

    // 幂等回执：在持有库行锁后检查，保证同库并发同键串行。
    if (idempotencyKey) {
      const existing = await repo.findCommandReceipt(library.id, idempotencyKey);
      if (existing) {
        if (existing.plan_id !== spec.planId || existing.op_type !== spec.opType) {
          throw new AppError(
            409,
            'CONFLICT',
            { reason: 'idempotency_key_conflict', plan_id: existing.plan_id, op_type: existing.op_type },
            '幂等键已用于其它命令',
          );
        }
        if (!existing.response_json) {
          throw new AppError(409, 'CONFLICT', { reason: 'idempotency_receipt_incomplete' }, '幂等回执不完整，请更换幂等键重试');
        }
        return JSON.parse(existing.response_json) as Record<string, unknown>;
      }
    }

    // 读取合并状态（不存在时以空状态起步；正常情况下绑定会先建立状态）。
    const stateRow = await repo.findState(library.id);
    let state: MergeState;
    if (stateRow) {
      state = JSON.parse(stateRow.state_json) as MergeState;
    } else {
      state = {
        libraryId: library.id,
        protocolVersion: Number(library.protocol_version ?? SYNC_PROTOCOL_VERSION),
        mergeRulesVersion: Number(library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION),
        knowledge: { frontier: {}, sparse: [] },
        maxLamport: 0,
        plans: {},
        appliedOps: {},
        origins: {},
        purgedPlanIds: [],
      };
    }

    const projection = projectPlan(state, spec.planId);
    if (!spec.baseline?.skip) {
      assertBoundCommandBaseline({
        requiredTokens: spec.opType === 'draft.adopt' ? ['plan/activeVersionId', 'plan/dates'] : undefined,
        planId: spec.planId,
        state,
        projection,
        baseRevisionId: spec.baseline?.baseRevisionId,
        baseTokens: spec.baseline?.baseTokens,
      });
    }
    const output = await build({
      tx,
      library,
      binding,
      epoch: Number(library.epoch),
      planId: spec.planId,
      ownerUserId: binding.owner_user_id,
      actorMemberId: spec.actor.actorMemberId,
      memberRole: spec.actor.memberRole,
      state,
      projection,
      now,
      actorUserId: spec.actor.userId,
      actorPlatformRole: spec.actor.platformRole,
      actorIp: spec.actor.ip,
      actorUserAgent: spec.actor.userAgent,
      actorRequestId: spec.actor.requestId,
    });

    const writes = output.writes ?? [];
    if (output.replay && writes.length === 0) {
      return {
        plan_id: spec.planId,
        library_id: library.id,
        epoch: Number(library.epoch),
        library_seq: Number(library.library_seq),
        op_id: null,
        ...output.result,
      };
    }
    if (!Array.isArray(writes) || writes.length === 0) {
      throw new Error('命令回调未提供任何写入寄存器');
    }
    if (output.resolution) {
      if (writes.length !== 1 || writes[0]?.register !== output.resolution.register) {
        throw new Error('冲突解决操作必须恰好写入 resolution.register 一个寄存器');
      }
    }

    const replicaId = `${SERVER_COMMAND_REPLICA_PREFIX}${library.id}`;
    const replicaSeq = (await repo.maxReplicaSeq(library.id, replicaId)) + 1;
    let op: SyncOp;
    try {
      op = authorOp({
        protocolVersion: Number(library.protocol_version ?? SYNC_PROTOCOL_VERSION),
        mergeRulesVersion: Number(library.merge_rules_version ?? SYNC_MERGE_RULES_VERSION),
        libraryId: library.id,
        planId: spec.planId,
        replicaId,
        replicaSeq,
        actorMemberId: spec.actor.actorMemberId,
        writes,
        ...(output.resolution
          ? {
              resolution: {
                register: output.resolution.register,
                resolvedCandidateIds: [...output.resolution.resolvedCandidateIds],
                chosen: output.resolution.chosen,
              },
            }
          : {}),
        knowledge: state.knowledge,
        maxLamport: state.maxLamport,
      });
    } catch (error) {
      if (error instanceof SyncKernelError) {
        throw new AppError(400, 'SYNC_INVALID_OP', { reason: error.code }, error.message);
      }
      throw error;
    }

    const applyResult = applyOp(state, op);
    if (applyResult.status !== 'applied') {
      throw new AppError(
        applyResult.status === 'deferred' ? 409 : 400,
        'SYNC_INVALID_OP',
        { reason: applyResult.code ?? applyResult.status, status: applyResult.status },
        `同步命令无法应用：${applyResult.message ?? applyResult.code ?? applyResult.status}`,
      );
    }

    const { librarySeq, epoch } = await repo.allocateLibrarySeq(library.id, now);
    const payloadJson = JSON.stringify(op);
    await repo.insertOp({
      libraryId: library.id,
      librarySeq,
      opId: op.opId,
      planId: spec.planId,
      replicaId,
      replicaSeq,
      lamport: op.lamport,
      actorMemberId: spec.actor.actorMemberId,
      actorUserId: spec.actor.userId,
      deviceId: spec.actor.deviceId ?? null,
      opType: spec.opType,
      payloadHash: op.payloadHash,
      payloadJson,
      createdAt: now,
    });

    const nextProjection = projectPlan(state, spec.planId);
    const accountLinks = await loadAccountLinksForProjection(tx, spec.planId, nextProjection, binding.owner_user_id);
    const nextLinks: Record<string, string | null> = { ...accountLinks };
    for (const [memberId, userId] of Object.entries(output.accountLinks ?? {})) {
      nextLinks[memberId] = userId;
    }
    await materializeServerPlanProjection(tx, nextProjection, {
      now,
      explicitPlanDays: output.explicitPlanDays,
      accountLinks: nextLinks,
      fallbackOwnerUserId: binding.owner_user_id,
      libraryId: library.id,
    });

    const planConflicts = listConflicts(state).filter((conflict) => conflict.planId === spec.planId);
    await repo.replaceConflicts(
      library.id,
      spec.planId,
      planConflicts.map((conflict) => ({
        conflictId: conflict.conflictId,
        register: conflict.register,
        candidates: conflict.candidates,
      })),
      now,
    );

    await repo.upsertState({
      libraryId: library.id,
      epoch,
      librarySeq,
      stateJson: JSON.stringify(state),
      now,
    });
    await repo.bumpQuotaUsage(library.id, Buffer.byteLength(payloadJson, 'utf8'), now);

    const response: Record<string, unknown> = {
      plan_id: spec.planId,
      library_id: library.id,
      epoch,
      library_seq: librarySeq,
      op_id: op.opId,
      ...output.result,
    };

    await writeAudit(tx, {
      actorUserId: spec.actor.userId,
      actorRole: spec.actor.platformRole,
      action: 'plan.command.apply',
      targetType: 'plan',
      targetId: spec.planId,
      result: 'success',
      beforeSnapshot: output.auditBefore ?? null,
      afterSnapshot: {
        op_type: spec.opType,
        op_id: op.opId,
        library_seq: librarySeq,
        actor_member_id: spec.actor.actorMemberId,
        device_id: spec.actor.deviceId ?? null,
        conflict_count: planConflicts.length,
        ...(output.auditAfter ?? {}),
      },
      reason: null,
      ip: spec.actor.ip,
      userAgent: spec.actor.userAgent,
      requestId: spec.actor.requestId,
    });

    if (idempotencyKey) {
      await repo.insertCommandReceipt({
        libraryId: library.id,
        idempotencyKey,
        planId: spec.planId,
        opType: spec.opType,
        status: 'applied',
        code: null,
        opId: op.opId,
        librarySeq,
        responseJson: JSON.stringify(response),
        createdAt: now,
      });
    }

    deps.logger.info('已绑定计划命令已应用', {
      planId: spec.planId,
      libraryId: library.id,
      librarySeq,
      opType: spec.opType,
      actorUserId: spec.actor.userId,
    });

    return response;
  });
}

/** 生成新的库 id（集中放置便于测试替身）。 */
export function newLibraryId(): string {
  return newId('lib');
}
