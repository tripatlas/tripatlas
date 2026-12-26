/**
 * 在线计划彻底删除（owner 显式二次确认）。
 *
 * - 已绑定同步库的计划交给 `purgeBoundPlan`（库级清除、epoch/水位提升与 blob 回收）；
 * - 未绑定同步库的在线专用/共享计划在单事务内完成引用预检、删除该计划全部投影与依赖行并写审计；
 * - 引用预检未通过（未撤销冻结分享、草稿基线/采纳引用）时写失败审计并返回 409，
 *   不删除任何数据；计划软删除（回收站）时已撤销的分享链接不会在恢复后自动重新生效。
 */
import type { Config } from '../../config.js';
import type { Database } from '../../db/driver/types.js';
import { blobRootForDataDir, gcUnreferencedBlobs } from '../../blob/store.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { revokePrivateDrafts } from '../drafts/privateSync.js';
import { collectPlanPurgeReferences } from './purgePreflight.js';
import { purgeBoundPlan } from '../syncLibrary/purgeService.js';

export interface OnlinePlanPurgeActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

export interface OnlinePlanPurgeResult {
  plan_id: string;
  purged: true;
  idempotent: boolean;
  library_id: string | null;
  epoch: number | null;
  purge_watermark: number | null;
  released_blobs: number;
  deleted_ops: number;
}

export async function purgeOnlinePlan(
  deps: { db: Database; config: Config; logger: Logger },
  input: { planId: string; actor: OnlinePlanPurgeActor },
): Promise<OnlinePlanPurgeResult> {
  const bound = await deps.db.query<{ library_id: string }>(
    'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
    [input.planId],
  );
  if (bound.rows.length > 0) {
    const result = await purgeBoundPlan(deps, {
      planId: input.planId,
      actor: {
        userId: input.actor.userId,
        platformRole: input.actor.platformRole,
        ip: input.actor.ip,
        userAgent: input.actor.userAgent ?? undefined,
        requestId: input.actor.requestId ?? '',
      },
    });
    return {
      plan_id: result.plan_id,
      purged: true,
      idempotent: result.idempotent,
      library_id: result.library_id,
      epoch: result.epoch,
      purge_watermark: result.purge_watermark,
      released_blobs: result.released_blobs,
      deleted_ops: result.deleted_ops,
    };
  }

  const now = nowIso();
  let blockedCounts: { frozen: number; drafts: number; adopted: number } | null = null;
  let purged = false;
  let candidateShas: string[] = [];
  await deps.db.transaction(async (tx) => {
    const planRows = await tx.query<{ owner_user_id: string }>(
      'SELECT owner_user_id FROM plans WHERE id = ?',
      [input.planId],
    );
    const plan = planRows.rows[0];
    if (!plan) throw AppError.notFound('计划不存在');
    if (plan.owner_user_id !== input.actor.userId) {
      throw AppError.forbidden({ reason: 'plan_owner_only' }, '只有计划所有者可以彻底清除计划');
    }
    const concurrentBinding = await tx.query<{ library_id: string }>(
      'SELECT library_id FROM plan_library_bindings WHERE plan_id = ?',
      [input.planId],
    );
    if (concurrentBinding.rows.length > 0) {
      throw AppError.conflict(
        { reason: 'plan_bound_use_sync_purge' },
        '计划刚绑定同步库，请重试在线彻底删除',
      );
    }

    const refs = await collectPlanPurgeReferences(tx, input.planId);
    if (refs.blockers > 0) {
      blockedCounts = {
        frozen: refs.frozenShareLinks.length,
        drafts: refs.draftBaselines.length,
        adopted: refs.adoptedVersionRefs.length,
      };
      await writeAudit(tx, {
        actorUserId: input.actor.userId,
        actorRole: input.actor.platformRole,
        action: 'plan.purge',
        targetType: 'plan',
        targetId: input.planId,
        result: 'failed',
        afterSnapshot: {
          library_id: null,
          frozen_share_links: blockedCounts.frozen,
          draft_baselines: blockedCounts.drafts,
          adopted_version_refs: blockedCounts.adopted,
        },
        reason: 'purge_references_unresolved',
        ip: input.actor.ip,
        userAgent: input.actor.userAgent,
        requestId: input.actor.requestId,
      });
      return;
    }

    await tx.exec('UPDATE plans SET updated_at = updated_at WHERE id = ?', [input.planId]);
    await tx.exec(
      'DELETE FROM share_access_log WHERE share_link_id IN (SELECT id FROM share_links WHERE plan_id = ?)',
      [input.planId],
    );
    await tx.exec('DELETE FROM share_links WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM invitations WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_flags WHERE plan_id = ?', [input.planId]);
    await revokePrivateDrafts(tx, { planId: input.planId, reason: 'plan_purged', at: nowIso() });
    await tx.exec('DELETE FROM online_write_receipts WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM ai_generation_jobs WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_member_accounts WHERE plan_id = ?', [input.planId]);
    const receiptBlobRows = await tx.query<{ sha256: string | null }>(
      'SELECT DISTINCT sha256 FROM receipts WHERE plan_id = ? AND sha256 IS NOT NULL',
      [input.planId],
    );
    candidateShas = receiptBlobRows.rows
      .map((row) => row.sha256)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    await tx.exec('DELETE FROM receipts WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM expenses WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM itinerary_versions WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_members WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_sync_eligibility WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plans WHERE id = ?', [input.planId]);

    await writeAudit(tx, {
      actorUserId: input.actor.userId,
      actorRole: input.actor.platformRole,
      action: 'plan.purge',
      targetType: 'plan',
      targetId: input.planId,
      result: 'success',
      afterSnapshot: {
        library_id: null,
        purged_at: now,
        shared_plan: true,
      },
      reason: 'owner_purge',
      ip: input.actor.ip,
      userAgent: input.actor.userAgent,
      requestId: input.actor.requestId,
    });
    purged = true;
  });

  if (blockedCounts) {
    const counts = blockedCounts as { frozen: number; drafts: number; adopted: number };
    throw new AppError(
      409,
      'CONFLICT',
      {
        reason: 'purge_references_unresolved',
        frozen_share_links: counts.frozen,
        draft_baselines: counts.drafts,
        adopted_version_refs: counts.adopted,
      },
      '彻底删除前请先解除引用：撤销未撤销的冻结分享，并处理引用行程版本的草稿',
    );
  }
  if (!purged) throw AppError.notFound('计划不存在');
  let releasedBlobs = 0;
  try {
    const released = await gcUnreferencedBlobs(deps.db, blobRootForDataDir(deps.config.dataDir), {
      candidateShas,
    });
    releasedBlobs = released.length;
  } catch {
    // 清除已提交；blob 物理清理失败留待后续 GC 与体检。
  }
  return {
    plan_id: input.planId,
    purged: true,
    idempotent: false,
    library_id: null,
    epoch: null,
    purge_watermark: null,
    released_blobs: releasedBlobs,
    deleted_ops: 0,
  };
}
