/**
 * 账号计划库整计划在线彻底清除（首版清除屏障）。
 *
 * 语义（docs/sync-design.md §10.1）：
 * - `owner_purge`：仅已绑定计划的所有者账号可触发，且必须二次确认计划 ID；
 * - `recycle_bin_expired`：由回收站过期清扫以系统身份触发，要求计划仍处于回收站且已过期，
 *   不校验 owner 身份，墓碑与审计记录对应触发原因；
 * - 单事务内提升库 epoch 与 purge 水位、从合并状态移除计划（保留 appliedOps/origins
 *   以便已应用操作的精确重放仍判定为 duplicate），删除该计划的操作日志、回执、冲突、
 *   快照、作用域幂等记录、草稿与 AI 引用、旧表投影与绑定，仅保留无内容墓碑；
 * - 提交后回收不再被任何引用使用的 blob 与配额占用；
 * - 审计只记录元数据，不记录计划标题、备注、载荷或文件名。
 */

import { rmSync } from 'node:fs';

import { createMergeState, purgePlan, type MergeState } from '@tripatlas/sync';

import type { Config } from '../../config.js';
import type { Database, Row } from '../../db/driver/types.js';
import { blobPath, blobRootForDataDir } from '../../blob/store.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { revokePrivateDrafts } from '../drafts/privateSync.js';
import { collectPlanPurgeReferences, type PlanPurgeReferences } from '../plans/purgePreflight.js';
import { SyncLibraryRepository } from './repository.js';

export interface PurgeBoundPlanActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent?: string;
  requestId: string;
}

export interface PurgeBoundPlanInput {
  planId: string;
  actor: PurgeBoundPlanActor;
  /**
   * 触发来源：`owner_purge` 为用户在线二次确认；`recycle_bin_expired` 为回收站过期
   * 自动清除（系统触发，跳过 owner 身份校验，写入对应墓碑与审计原因）。
   */
  trigger?: PurgeBoundPlanTrigger;
  /** 系统过期清除时要求计划仍处于回收站且删除时间不晚于该截止时间（ISO）。 */
  deletedBefore?: string;
}

/** 已绑定计划彻底清除的触发来源。 */
export type PurgeBoundPlanTrigger = 'owner_purge' | 'recycle_bin_expired';

export interface PurgeBoundPlanResult {
  plan_id: string;
  purged: true;
  idempotent: boolean;
  library_id: string;
  epoch: number;
  purge_watermark: number;
  released_blobs: number;
  deleted_ops: number;
}

interface PurgeTransactionResult {
  idempotent: boolean;
  libraryId: string;
  newEpoch: number;
  purgeSeq: number;
  deletedOps: number;
  candidateShas: string[];
  purgedAt: string;
  blocked?: PlanPurgeReferences;
}

export async function purgeBoundPlan(
  deps: { db: Database; config: Config; logger: Logger },
  input: PurgeBoundPlanInput,
): Promise<PurgeBoundPlanResult> {
  const { db, config } = deps;
  const now = nowIso();
  const trigger: PurgeBoundPlanTrigger = input.trigger ?? 'owner_purge';
  const systemExpiry = trigger === 'recycle_bin_expired';

  const txResult = await db.transaction<PurgeTransactionResult>(async (tx) => {
    const repo = new SyncLibraryRepository(tx);

    const existingTombstone = await tx.query<Row>(
      `SELECT plan_id, library_id, purged_at, purged_by_user_id, library_epoch, purge_seq
       FROM plan_purge_tombstones WHERE plan_id = ?`,
      [input.planId],
    );
    const tombstone = existingTombstone.rows[0];
    if (tombstone) {
      if (!systemExpiry && String(tombstone['purged_by_user_id'] ?? '') !== input.actor.userId) {
        throw AppError.notFound('计划不存在');
      }
      return {
        idempotent: true,
        libraryId: String(tombstone['library_id']),
        newEpoch: Number(tombstone['library_epoch']),
        purgeSeq: Number(tombstone['purge_seq']),
        deletedOps: 0,
        candidateShas: [],
        purgedAt: String(tombstone['purged_at']),
      };
    }

    const binding = await repo.findBindingByPlan(input.planId);
    if (!binding) {
      throw AppError.notFound('计划不存在或尚未绑定同步库');
    }
    if (!systemExpiry && binding.owner_user_id !== input.actor.userId) {
      throw AppError.forbidden({ reason: 'bound_plan_owner_only' }, '只有计划所有者可以彻底清除已同步计划');
    }

    const library = await repo.lockLibrary(binding.library_id);
    if (!library) {
      throw AppError.notFound('账号计划库不存在');
    }
    if (systemExpiry) {
      const stillExpired = await tx.exec(
        'UPDATE plans SET updated_at = updated_at WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?',
        [input.planId, input.deletedBefore ?? now],
      );
      if (stillExpired === 0) {
        throw AppError.notFound('计划不在回收站或尚未过期');
      }
    }

    const refs = await collectPlanPurgeReferences(tx, input.planId);
    if (refs.blockers > 0) {
      if (!systemExpiry) {
        await writeAudit(tx, {
          actorUserId: input.actor.userId,
          actorRole: input.actor.platformRole,
          action: 'plan.purge',
          targetType: 'plan',
          targetId: input.planId,
          result: 'failed',
          afterSnapshot: {
            library_id: library.id,
            frozen_share_links: refs.frozenShareLinks.length,
            draft_baselines: refs.draftBaselines.length,
            adopted_version_refs: refs.adoptedVersionRefs.length,
          },
          reason: 'purge_references_unresolved',
          ip: input.actor.ip,
          userAgent: input.actor.userAgent ?? null,
          requestId: input.actor.requestId,
        });
      }
      return {
        idempotent: false,
        libraryId: library.id,
        newEpoch: Number(library.epoch),
        purgeSeq: Number(library.purge_watermark),
        deletedOps: 0,
        candidateShas: [],
        purgedAt: now,
        blocked: refs,
      };
    }

    const stateRow = await repo.findState(library.id);
    let state: MergeState;
    if (stateRow) {
      try {
        state = JSON.parse(stateRow.state_json) as MergeState;
      } catch {
        throw new AppError(
          409,
          'CONFLICT',
          { reason: 'library_state_corrupt', library_id: library.id },
          '计划库合并状态损坏，请先执行投影修复与体检',
        );
      }
    } else {
      state = createMergeState({ libraryId: library.id });
    }

    const blobRows = await tx.query<Row>(
      'SELECT DISTINCT sha256 FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?',
      [library.id, input.planId],
    );
    const candidateShas = blobRows.rows.map((row) => String(row['sha256']));
    const opRows = await tx.query<Row>(
      'SELECT payload_json FROM sync_ops WHERE library_id = ? AND plan_id = ?',
      [library.id, input.planId],
    );
    const deletedOps = opRows.rows.length;
    const deletedOpBytes = opRows.rows.reduce(
      (sum, row) => sum + Buffer.byteLength(String(row['payload_json'] ?? ''), 'utf8'),
      0,
    );

    // 计划相关子表（不依赖数据库外键级联，SQLite/PostgreSQL 行为一致）。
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
    await tx.exec('DELETE FROM receipts WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM expenses WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM itinerary_versions WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_members WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_sync_eligibility WHERE plan_id = ?', [input.planId]);

    // 同步操作日志、回执、冲突、快照与绑定。
    await tx.exec('DELETE FROM sync_conflicts WHERE library_id = ? AND plan_id = ?', [library.id, input.planId]);
    await tx.exec('DELETE FROM sync_ops WHERE library_id = ? AND plan_id = ?', [library.id, input.planId]);
    await tx.exec('DELETE FROM sync_op_receipts WHERE library_id = ? AND plan_id = ?', [library.id, input.planId]);
    await tx.exec('DELETE FROM sync_command_receipts WHERE library_id = ? AND plan_id = ?', [library.id, input.planId]);
    const snapshotRows = await tx.query<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM sync_snapshots WHERE library_id = ?',
      [library.id],
    );
    let deletedSnapshotBytes = 0;
    for (const row of snapshotRows.rows) {
      deletedSnapshotBytes += Buffer.byteLength(String(row.snapshot_json), 'utf8');
    }
    await tx.exec('DELETE FROM sync_snapshots WHERE library_id = ?', [library.id]);
    await tx.exec('DELETE FROM sync_blob_refs WHERE library_id = ? AND plan_id = ?', [library.id, input.planId]);
    await tx.exec('DELETE FROM plan_library_bindings WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plans WHERE id = ?', [input.planId]);

    const newEpoch = Number(library.epoch) + 1;
    const purgeSeq = Number(library.purge_watermark) + 1;
    const purgedAt = now;

    await tx.exec(
      `INSERT INTO plan_purge_tombstones
         (plan_id, library_id, purged_at, purged_by_user_id, library_epoch, purge_seq, reason, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (plan_id) DO UPDATE SET
         library_id = excluded.library_id,
         purged_at = excluded.purged_at,
         purged_by_user_id = excluded.purged_by_user_id,
         library_epoch = excluded.library_epoch,
         purge_seq = excluded.purge_seq,
         reason = excluded.reason,
         metadata_json = excluded.metadata_json`,
      [input.planId, library.id, purgedAt, input.actor.userId, newEpoch, purgeSeq, trigger, '{}'],
    );

    await tx.exec(
      'UPDATE plan_libraries SET epoch = ?, purge_watermark = ?, updated_at = ? WHERE id = ?',
      [newEpoch, purgeSeq, purgedAt, library.id],
    );
    const deletedStorageBytes = deletedOpBytes + deletedSnapshotBytes;
    await tx.exec(
      `UPDATE sync_quota_usage
       SET op_count = CASE WHEN op_count > ? THEN op_count - ? ELSE 0 END,
           storage_bytes = CASE WHEN storage_bytes > ? THEN storage_bytes - ? ELSE 0 END,
           snapshot_bytes = 0,
           updated_at = ?
       WHERE library_id = ?`,
      [deletedOps, deletedOps, deletedStorageBytes, deletedStorageBytes, purgedAt, library.id],
    );

    purgePlan(state, input.planId);
    await repo.upsertState({
      libraryId: library.id,
      epoch: newEpoch,
      librarySeq: Number(library.library_seq),
      stateJson: JSON.stringify(state),
      now: purgedAt,
    });

    await writeAudit(tx, {
      actorUserId: input.actor.userId,
      actorRole: input.actor.platformRole,
      action: 'plan.purge',
      targetType: 'plan',
      targetId: input.planId,
      result: 'success',
      afterSnapshot: {
        library_id: library.id,
        epoch: newEpoch,
        purge_watermark: purgeSeq,
        deleted_ops: deletedOps,
        candidate_blobs: candidateShas.length,
      },
      reason: trigger,
      ip: input.actor.ip,
      userAgent: input.actor.userAgent,
      requestId: input.actor.requestId,
    });

    return {
      idempotent: false,
      libraryId: library.id,
      newEpoch,
      purgeSeq,
      deletedOps,
      candidateShas,
      purgedAt,
    };
  });

  if (txResult.blocked) {
    const blocked = txResult.blocked;
    throw new AppError(
      409,
      'CONFLICT',
      {
        reason: 'purge_references_unresolved',
        frozen_share_links: blocked.frozenShareLinks.length,
        draft_baselines: blocked.draftBaselines.length,
        adopted_version_refs: blocked.adoptedVersionRefs.length,
      },
      '彻底删除前请先解除引用：撤销未撤销的冻结分享，并处理引用行程版本的草稿',
    );
  }

  if (txResult.idempotent) {
    return {
      plan_id: input.planId,
      purged: true,
      idempotent: true,
      library_id: txResult.libraryId,
      epoch: txResult.newEpoch,
      purge_watermark: txResult.purgeSeq,
      released_blobs: 0,
      deleted_ops: 0,
    };
  }

  // 提交后回收无引用 blob；文件删除失败不改变已提交的清除结果，体检会报告孤立文件。
  let releasedBlobs = 0;
  const blobRoot = blobRootForDataDir(config.dataDir);
  for (const sha256 of txResult.candidateShas) {
    const refs = await db.query<Row>('SELECT COUNT(*) AS count FROM sync_blob_refs WHERE sha256 = ?', [sha256]);
    if (Number(refs.rows[0]?.['count'] ?? 0) > 0) continue;
    const blobRow = await db.query<Row>('SELECT byte_size FROM sync_blobs WHERE sha256 = ?', [sha256]);
    if (blobRow.rows.length === 0) continue;
    const byteSize = Number(blobRow.rows[0]?.['byte_size'] ?? 0);
    const cleanupAt = nowIso();
    await db.transaction(async (tx) => {
      await tx.exec('DELETE FROM sync_blobs WHERE sha256 = ?', [sha256]);
      await tx.exec(
        `UPDATE sync_quota_usage
         SET storage_bytes = CASE WHEN storage_bytes > ? THEN storage_bytes - ? ELSE 0 END,
             blob_count = CASE WHEN blob_count > 0 THEN blob_count - 1 ELSE 0 END,
             updated_at = ?
         WHERE library_id = ?`,
        [byteSize, byteSize, cleanupAt, txResult.libraryId],
      );
    });
    try {
      rmSync(blobPath(blobRoot, sha256), { force: true });
    } catch {
      // 物理文件清理失败留给体检与 blob 对账处理。
    }
    releasedBlobs += 1;
  }

  return {
    plan_id: input.planId,
    purged: true,
    idempotent: false,
    library_id: txResult.libraryId,
    epoch: txResult.newEpoch,
    purge_watermark: txResult.purgeSeq,
    released_blobs: releasedBlobs,
    deleted_ops: txResult.deletedOps,
  };
}
