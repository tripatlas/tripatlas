/**
 * 运营核验后的单计划迁移（不做自动账号合并）。
 *
 * 仅在维护窗口之外也可执行：运营人员显式确认计划与来源/目标账号，服务端在单事务内
 * 完成计划成员归属、计划投影与（如已绑定）同步计划库迁移，并写入最小审计元数据。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { transferBoundPlanOwnership } from '../syncLibrary/ownershipTransfer.js';

/** 运营迁移系统操作者。 */
export const OPERATOR_MIGRATION_ACTOR_ID = 'system:operator_migration';

export interface OperatorMigrationDeps {
  db: Database;
  logger: Logger;
}

export interface OperatorPlanMigrationInput {
  planId: string;
  /** 来源账号 id 或邮箱。 */
  fromAccount: string;
  /** 目标账号 id 或邮箱。 */
  toAccount: string;
  /** 运营二次确认：必须与 planId 完全一致。 */
  confirmPlanId: string;
  /** 运营核验原因。 */
  reason: string;
}

export interface OperatorPlanMigrationReport {
  plan_id: string;
  from_user_id: string;
  to_user_id: string;
  from_member_id: string;
  to_member_id: string;
  target_member_created: boolean;
  bound: boolean;
  source_library_id: string | null;
  target_library_id: string | null;
  source_epoch: number | null;
  target_epoch: number | null;
  baseline_ops: number | null;
  migrated_blobs: number | null;
}

interface PlanIdentityRow extends Row {
  id: string;
  owner_user_id: string;
  deleted_at: string | null;
}

interface AccountRow extends Row {
  id: string;
  email: string;
  display_name: string;
}

interface OwnerMemberRow extends Row {
  member_id: string;
  user_id: string | null;
}

interface TargetMemberRow extends Row {
  member_id: string;
  display_name: string;
  seq: number;
}

async function resolveAccount(executor: Pick<Database, 'query'>, identifier: string): Promise<AccountRow> {
  const trimmed = identifier.trim();
  if (!trimmed) {
    throw AppError.validation({ account: '必须指定账号 id 或邮箱' }, '必须指定账号');
  }
  const byId = await executor.query<AccountRow>(
    'SELECT id, email, display_name FROM users WHERE id = ? AND deleted_at IS NULL',
    [trimmed],
  );
  if (byId.rows[0]) return byId.rows[0];
  const byEmail = await executor.query<AccountRow>(
    'SELECT id, email, display_name FROM users WHERE LOWER(email) = LOWER(?) AND deleted_at IS NULL',
    [trimmed],
  );
  if (byEmail.rows[0]) return byEmail.rows[0];
  throw new AppError(404, 'NOT_FOUND', { reason: 'account_not_found', account: trimmed }, '账号不存在');
}

async function resolveTargetMember(
  executor: Pick<Database, 'query'>,
  planId: string,
  toUserId: string,
  displayName: string,
): Promise<{ memberId: string; created: boolean; displayName: string; seq: number }> {
  const existing = await executor.query<TargetMemberRow>(
    `SELECT m.member_id, m.display_name, m.seq
       FROM plan_members m
       JOIN plan_member_accounts a
         ON a.plan_id = m.plan_id AND a.member_id = m.member_id
      WHERE m.plan_id = ? AND a.user_id = ? AND m.status = 'active'
      ORDER BY m.seq ASC, m.member_id ASC
      LIMIT 1`,
    [planId, toUserId],
  );
  const row = existing.rows[0];
  if (row) {
    return {
      memberId: row.member_id,
      created: false,
      displayName: row.display_name,
      seq: Number(row.seq),
    };
  }
  const next = await executor.query<{ next_seq: number }>(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM plan_members WHERE plan_id = ?',
    [planId],
  );
  return {
    memberId: newId('mem'),
    created: true,
    displayName,
    seq: Number(next.rows[0]?.next_seq ?? 1),
  };
}

async function insertNewMember(
  executor: Pick<Database, 'exec'>,
  planId: string,
  memberId: string,
  userId: string,
  displayName: string,
  seq: number,
  role: 'owner' | 'admin' | 'participant',
  now: string,
): Promise<void> {
  await executor.exec(
    `INSERT INTO plan_members (plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 'active')`,
    [planId, memberId, role, displayName, now, seq],
  );
  await executor.exec(
    `INSERT INTO plan_member_accounts (plan_id, member_id, user_id, contact_type, contact_value)
     VALUES (?, ?, ?, 'none', NULL)`,
    [planId, memberId, userId],
  );
}

/**
 * 在单事务内把一个计划及其全部资源从来源账号迁移到目标账号。
 */
export async function migratePlanForOperator(
  deps: OperatorMigrationDeps,
  input: OperatorPlanMigrationInput,
): Promise<OperatorPlanMigrationReport> {
  const reason = input.reason.trim();
  if (!reason) {
    throw AppError.validation({ reason: '必须填写运营核验原因' }, '必须填写运营核验原因');
  }
  if (reason.length > 500) {
    throw AppError.validation({ reason: '原因不能超过 500 字' }, '原因不能超过 500 字');
  }
  if (input.confirmPlanId.trim() !== input.planId) {
    throw AppError.conflict({ reason: 'confirm_plan_id_mismatch', expected: input.planId }, '二次确认的计划 id 不一致');
  }
  const now = nowIso();
  const planId = input.planId.trim();
  if (!planId) throw AppError.validation({ plan_id: '必须指定计划 id' }, '必须指定计划 id');

  const result = await deps.db.transaction(async (tx) => {
    const planResult = await tx.query<PlanIdentityRow>(
      'SELECT id, owner_user_id, deleted_at FROM plans WHERE id = ?',
      [planId],
    );
    const plan = planResult.rows[0];
    if (!plan) throw AppError.notFound('计划不存在');
    if (plan.deleted_at) {
      throw AppError.conflict({ reason: 'plan_deleted', plan_id: planId }, '回收站中的计划不能执行运营迁移');
    }
    await tx.exec('UPDATE plans SET updated_at = updated_at WHERE id = ?', [planId]);

    const fromAccount = await resolveAccount(tx, input.fromAccount);
    const toAccount = await resolveAccount(tx, input.toAccount);
    if (plan.owner_user_id !== fromAccount.id) {
      throw AppError.conflict(
        { reason: 'owner_mismatch', plan_id: planId, expected_owner_user_id: plan.owner_user_id },
        '计划当前所有者与来源账号不一致',
      );
    }
    if (toAccount.id === fromAccount.id) {
      throw AppError.conflict({ reason: 'same_account' }, '目标账号与来源账号相同');
    }

    const ownerResult = await tx.query<OwnerMemberRow>(
      `SELECT m.member_id, a.user_id
         FROM plan_members m
         LEFT JOIN plan_member_accounts a
           ON a.plan_id = m.plan_id AND a.member_id = m.member_id
        WHERE m.plan_id = ? AND m.role = 'owner' AND m.status = 'active'
        LIMIT 1`,
      [planId],
    );
    const owner = ownerResult.rows[0];
    if (!owner) {
      throw AppError.conflict({ reason: 'no_owner', plan_id: planId }, '计划缺少有效所有者成员');
    }
    const target = await resolveTargetMember(tx, planId, toAccount.id, toAccount.display_name);

    const migration = await transferBoundPlanOwnership(tx, {
      planId,
      fromUserId: fromAccount.id,
      fromMemberId: owner.member_id,
      toUserId: toAccount.id,
      toMemberId: target.memberId,
      ...(target.created
        ? {
            targetMember: {
              memberId: target.memberId,
              displayName: target.displayName,
              seq: target.seq,
            },
          }
        : {}),
      now,
    });

    if (!migration) {
      if (target.created) {
        await insertNewMember(tx, planId, target.memberId, toAccount.id, target.displayName, target.seq, 'owner', now);
      }
      await tx.exec("UPDATE plan_members SET role = 'admin' WHERE plan_id = ? AND member_id = ?", [
        planId,
        owner.member_id,
      ]);
      await tx.exec("UPDATE plan_members SET role = 'owner' WHERE plan_id = ? AND member_id = ?", [
        planId,
        target.memberId,
      ]);
      await tx.exec(
        'UPDATE plans SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
        [toAccount.id, now, planId],
      );
    } else {
      // 投影物化已同步角色与 plan.owner_user_id；这里再确保冗余外键与修订号一致。
      await tx.exec("UPDATE plan_members SET role = 'admin' WHERE plan_id = ? AND member_id = ?", [
        planId,
        owner.member_id,
      ]);
      await tx.exec("UPDATE plan_members SET role = 'owner' WHERE plan_id = ? AND member_id = ?", [
        planId,
        target.memberId,
      ]);
      await tx.exec(
        'UPDATE plans SET owner_user_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
        [toAccount.id, now, planId],
      );
    }

    await writeAudit(tx, {
      actorUserId: OPERATOR_MIGRATION_ACTOR_ID,
      actorRole: 'system',
      action: 'operator.plan.migrate',
      targetType: 'plan',
      targetId: planId,
      result: 'success',
      beforeSnapshot: {
        owner_user_id: fromAccount.id,
        owner_member_id: owner.member_id,
        ...(migration
          ? { library_id: migration.source_library_id, epoch: migration.source_epoch }
          : {}),
      },
      afterSnapshot: {
        owner_user_id: toAccount.id,
        owner_member_id: target.memberId,
        target_member_created: target.created,
        bound: Boolean(migration),
        ...(migration
          ? {
              source_library_id: migration.source_library_id,
              target_library_id: migration.target_library_id,
              source_epoch: migration.source_epoch,
              target_epoch: migration.target_epoch,
              baseline_ops: migration.baseline_ops,
              migrated_blobs: migration.migrated_blobs,
            }
          : {}),
      },
      reason,
      ip: 'cli',
      requestId: `operator-migrate:${planId}`,
    });

    return {
      plan_id: planId,
      from_user_id: fromAccount.id,
      to_user_id: toAccount.id,
      from_member_id: owner.member_id,
      to_member_id: target.memberId,
      target_member_created: target.created,
      bound: Boolean(migration),
      source_library_id: migration?.source_library_id ?? null,
      target_library_id: migration?.target_library_id ?? null,
      source_epoch: migration?.source_epoch ?? null,
      target_epoch: migration?.target_epoch ?? null,
      baseline_ops: migration?.baseline_ops ?? null,
      migrated_blobs: migration?.migrated_blobs ?? null,
    } satisfies OperatorPlanMigrationReport;
  });

  deps.logger.info('operator.plan.migrate.completed', {
    planId: result.plan_id,
    fromUserId: result.from_user_id,
    toUserId: result.to_user_id,
    bound: result.bound,
  });
  return result;
}
