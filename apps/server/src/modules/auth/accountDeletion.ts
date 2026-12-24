/**
 * 账号自助注销到期执行与定时清扫。
 *
 * - 申请时已检查前置条件（名下无计划、非超级管理员），到期执行前在事务内再次校验；
 * - 通过后吊销全部会话 / 设备凭证 / MCP 令牌，解除计划成员账号链接并将成员标记为已退出，
 *   匿名化用户行（释放原邮箱、清除口令与个人资料）并写最小元数据审计；
 * - 仍有阻塞项的账号保持待注销状态并跳过，写告警日志与一次失败审计，解除后下一轮继续执行。
 */
import type { Config } from '../../config.js';
import type { Database, Row } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { revokeAllUserCredentials, type RevocationCounts } from './revocation.js';
import { collectAccountDeletionBlockers, type AccountDeletionBlocker } from './service.js';

/** 系统执行者 ID。 */
export const ACCOUNT_DELETION_SYSTEM_ACTOR_ID = 'system:account_deletion';

/** 到期注销清扫依赖。 */
export interface AccountDeletionSweepDeps {
  db: Database;
  config: Pick<Config, 'accountDeletionCoolingOffDays' | 'accountDeletionSweepIntervalMs'>;
  logger: Logger;
}

/** 清理选项。 */
export interface AccountDeletionSweepOptions {
  now?: string;
  dryRun?: boolean;
  limit?: number;
}

/** 单个账号的处理结果（仅元数据）。 */
export interface AccountDeletionSweepItem {
  user_id: string;
  outcome: 'finalized' | 'would_finalize' | 'skipped' | 'failed';
  blockers?: AccountDeletionBlocker[];
  memberships_unlinked?: number;
}

/** 清扫报告。 */
export interface AccountDeletionSweepReport {
  now: string;
  dry_run: boolean;
  scanned: number;
  finalized: number;
  would_finalize: number;
  skipped: number;
  failed: number;
  accounts: AccountDeletionSweepItem[];
}

interface DueUserRow extends Row {
  id: string;
  platform_role: 'user' | 'super_admin';
  deletion_requested_at: string | null;
  deletion_scheduled_at: string | null;
}

function retentionCutoff(value: string, days: number): string {
  return new Date(Date.parse(value) + days * 86_400_000).toISOString();
}

async function hasSkipAudit(db: Database, userId: string, requestedAt: string | null): Promise<boolean> {
  const since = requestedAt ?? '0000-01-01T00:00:00.000Z';
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM audit_log
      WHERE action = 'account.deletion.finalize'
        AND target_type = 'user'
        AND target_id = ?
        AND result = 'failed'
        AND reason = 'preconditions_unresolved'
        AND created_at >= ?
      LIMIT 1`,
    [userId, since],
  );
  return rows.length > 0;
}

/**
 * 扫描到达冷静期的注销申请并执行匿名化。
 *
 * @param deps 依赖。
 * @param options 可注入当前时间用于测试/CLI，`dryRun` 只报告不落库。
 */
export async function sweepDueAccountDeletions(
  deps: AccountDeletionSweepDeps,
  options: AccountDeletionSweepOptions = {},
): Promise<AccountDeletionSweepReport> {
  const now = options.now ?? nowIso();
  const dryRun = options.dryRun === true;
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1) {
    throw AppError.validation({ limit: '必须是正整数' }, 'limit 必须是正整数');
  }

  const due = await deps.db.query<DueUserRow>(
    `SELECT id, platform_role, deletion_requested_at, deletion_scheduled_at
       FROM users
      WHERE deleted_at IS NULL
        AND deletion_scheduled_at IS NOT NULL
        AND deletion_scheduled_at <= ?
      ORDER BY deletion_scheduled_at ASC, id ASC
      LIMIT ?`,
    [now, limit],
  );

  const report: AccountDeletionSweepReport = {
    now,
    dry_run: dryRun,
    scanned: due.rows.length,
    finalized: 0,
    would_finalize: 0,
    skipped: 0,
    failed: 0,
    accounts: [],
  };

  for (const candidate of due.rows) {
    try {
      if (dryRun) {
        const blockers = await collectAccountDeletionBlockers({ db: deps.db }, candidate);
        if (blockers.length > 0) {
          report.skipped += 1;
          report.accounts.push({ user_id: candidate.id, outcome: 'skipped', blockers });
          deps.logger.warn('account.deletion_blocked', {
            userId: candidate.id,
            blockerCodes: blockers.map((blocker) => blocker.code),
          });
        } else {
          report.would_finalize += 1;
          report.accounts.push({ user_id: candidate.id, outcome: 'would_finalize' });
        }
        continue;
      }

      const outcome = await deps.db.transaction(async (tx) => {
        const locked = await tx.exec(
          'UPDATE users SET updated_at = updated_at WHERE id = ? AND deleted_at IS NULL AND deletion_scheduled_at IS NOT NULL',
          [candidate.id],
        );
        if (locked === 0) return { kind: 'gone' as const };
        const found = await tx.query<DueUserRow>(
          `SELECT id, platform_role, deletion_requested_at, deletion_scheduled_at
             FROM users WHERE id = ? AND deleted_at IS NULL`,
          [candidate.id],
        );
        const user = found.rows[0];
        if (!user || !user.deletion_scheduled_at || user.deletion_scheduled_at > now) {
          return { kind: 'gone' as const };
        }
        const blockers = await collectAccountDeletionBlockers({ db: tx }, user);
        if (blockers.length > 0) {
          const alreadyAudited = await hasSkipAudit(tx as unknown as Database, user.id, user.deletion_requested_at);
          if (!alreadyAudited) {
            await writeAudit(tx, {
              actorUserId: ACCOUNT_DELETION_SYSTEM_ACTOR_ID,
              actorRole: 'system',
              action: 'account.deletion.finalize',
              targetType: 'user',
              targetId: user.id,
              result: 'failed',
              afterSnapshot: {
                requested_reason: 'preconditions_unresolved',
                deletion_scheduled_at: user.deletion_scheduled_at,
                blockers,
              },
              reason: 'preconditions_unresolved',
              ip: 'system',
              requestId: `account-deletion:${user.id}`,
            });
          }
          return { kind: 'skipped' as const, blockers };
        }

        const revocations: RevocationCounts = await revokeAllUserCredentials(
          tx,
          user.id,
          now,
          'account_deleted',
        );

        const links = await tx.query<{ plan_id: string; member_id: string }>(
          'SELECT plan_id, member_id FROM plan_member_accounts WHERE user_id = ?',
          [user.id],
        );
        for (const link of links.rows) {
          await tx.exec(
            "UPDATE plan_members SET status = 'left', display_name = ?, avatar_url = NULL WHERE plan_id = ? AND member_id = ?",
            ['已注销成员', link.plan_id, link.member_id],
          );
        }
        const membershipsUnlinked = await tx.exec('DELETE FROM plan_member_accounts WHERE user_id = ?', [user.id]);
        await tx.exec('DELETE FROM user_ai_configs WHERE user_id = ?', [user.id]);
        await tx.exec('DELETE FROM password_resets WHERE user_id = ?', [user.id]);
        await tx.exec('DELETE FROM plan_sync_eligibility WHERE user_id = ?', [user.id]);
        // 私有草稿属于账号本人：注销时物理删除，不保留墓碑。
        await tx.exec('DELETE FROM drafts WHERE created_by = ?', [user.id]);
        await tx.exec('DELETE FROM private_draft_counters WHERE user_id = ?', [user.id]);

        await tx.exec(
          `UPDATE users
              SET email = ?, phone = NULL, password_hash = ?, display_name = ?,
                  platform_role = 'user', status = 'active', banned_until = NULL, ban_reason = NULL,
                  search_text = NULL, deletion_requested_at = NULL, deletion_scheduled_at = NULL,
                  deleted_at = ?, updated_at = ?
            WHERE id = ? AND deleted_at IS NULL`,
          [`deleted+${user.id}@deleted.invalid`, 'deleted$account', '已注销用户', now, now, user.id],
        );

        await writeAudit(tx, {
          actorUserId: ACCOUNT_DELETION_SYSTEM_ACTOR_ID,
          actorRole: 'system',
          action: 'account.deletion.finalize',
          targetType: 'user',
          targetId: user.id,
          result: 'success',
          afterSnapshot: {
            deleted_at: now,
            requested_at: user.deletion_requested_at,
            scheduled_at: user.deletion_scheduled_at,
            memberships_unlinked: membershipsUnlinked,
            revocations,
          },
          reason: 'cooling_off_elapsed',
          ip: 'system',
          requestId: `account-deletion:${user.id}`,
        });
        return { kind: 'finalized' as const, membershipsUnlinked };
      });

      if (outcome.kind === 'finalized') {
        report.finalized += 1;
        report.accounts.push({
          user_id: candidate.id,
          outcome: 'finalized',
          memberships_unlinked: outcome.membershipsUnlinked,
        });
        deps.logger.info('account.deletion.finalized', {
          userId: candidate.id,
          membershipsUnlinked: outcome.membershipsUnlinked,
        });
      } else if (outcome.kind === 'skipped') {
        report.skipped += 1;
        report.accounts.push({ user_id: candidate.id, outcome: 'skipped', blockers: outcome.blockers });
        deps.logger.warn('account.deletion_blocked', {
          userId: candidate.id,
          blockerCodes: outcome.blockers.map((blocker) => blocker.code),
        });
      }
    } catch (error) {
      report.failed += 1;
      report.accounts.push({ user_id: candidate.id, outcome: 'failed' });
      deps.logger.error('account.deletion.finalize_failed', {
        userId: candidate.id,
        code: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  return report;
}

/** 供测试断言到期边界：给定申请时间与冷静期天数，返回到期时间。 */
export function accountDeletionDueAt(requestedAt: string, coolingOffDays: number): string {
  return retentionCutoff(requestedAt, coolingOffDays);
}
