/**
 * 回收站自动过期清扫。
 *
 * 语义：
 * - 仅处理软删除时间早于 `now - RECYCLE_BIN_RETENTION_DAYS`（默认 30 天）的计划；
 * - 彻底清除前用 `collectPlanPurgeReferences` 做引用预检：存在未撤销冻结分享或
 *   草稿基线/采纳引用时跳过，记录告警日志与跳过审计（同一回收站周期只写一次审计）；
 * - 已绑定计划走 `purgeBoundPlan`（系统触发：提升库 epoch / purge 水位、清理日志/快照/
 *   冲突/blob 并写无内容墓碑）；未绑定计划在单事务内清理该计划投影与依赖行；
 * - 清除审计只记录标识、计数与时间，不记录计划标题、备注或载荷。
 */
import type { Config } from '../../config.js';
import type { Database, Row } from '../../db/driver/types.js';
import { blobRootForDataDir, gcUnreferencedBlobs } from '../../blob/store.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { purgeBoundPlan } from '../syncLibrary/purgeService.js';
import { revokePrivateDrafts } from '../drafts/privateSync.js';
import { collectPlanPurgeReferences, type PlanPurgeReferences } from './purgePreflight.js';

/** 系统自动清除使用的审计/墓碑操作者标识。 */
export const RECYCLE_BIN_SYSTEM_ACTOR_ID = 'system:recycle_bin';

/** 单次清扫默认最多处理的计划数。 */
const DEFAULT_SWEEP_LIMIT = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 清扫依赖。 */
export interface RecycleBinSweepDeps {
  db: Database;
  config: Config;
  logger: Logger;
}

/** 清扫选项。 */
export interface RecycleBinSweepOptions {
  /** 当前时间（ISO 8601，测试与 CLI 可注入）；缺省取系统时间。 */
  now?: string;
  /** 只做预检盘点，不执行任何删除/审计写入。 */
  dryRun?: boolean;
  /** 本次最多扫描的过期计划数。 */
  limit?: number;
}

/** 单个计划在本次清扫中的结果。 */
export interface RecycleBinPlanOutcome {
  plan_id: string;
  outcome: 'purged' | 'would_purge' | 'skipped' | 'failed';
  blockers?: number;
  library_bound?: boolean;
  released_blobs?: number;
  reason?: string;
}

/** 一次回收站清扫报告。 */
export interface RecycleBinSweepReport {
  now: string;
  cutoff: string;
  retention_days: number;
  dry_run: boolean;
  scanned: number;
  purged: number;
  would_purge: number;
  skipped: number;
  failed: number;
  plans: RecycleBinPlanOutcome[];
}

/**
 * 记录引用未解除的跳过审计。
 *
 * 同一计划同一回收站周期（`audit.created_at >= plans.deleted_at`）只记录一次，避免
 * 每次定时清扫重复写审计；告警日志仍按次输出。
 */
async function recordSkipAudit(
  db: Database,
  input: {
    planId: string;
    deletedAt: string;
    refs: PlanPurgeReferences;
    retentionDays: number;
  },
): Promise<void> {
  const existing = await db.query<Row>(
    `SELECT id FROM audit_log
      WHERE action = 'plan.purge'
        AND result = 'failed'
        AND reason = 'purge_references_unresolved'
        AND target_type = 'plan'
        AND target_id = ?
        AND created_at >= ?
      LIMIT 1`,
    [input.planId, input.deletedAt],
  );
  if (existing.rows.length > 0) return;

  await writeAudit(db, {
    actorUserId: RECYCLE_BIN_SYSTEM_ACTOR_ID,
    actorRole: 'system',
    action: 'plan.purge',
    targetType: 'plan',
    targetId: input.planId,
    result: 'failed',
    afterSnapshot: {
      frozen_share_links: input.refs.frozenShareLinks.length,
      draft_baselines: input.refs.draftBaselines.length,
      adopted_version_refs: input.refs.adoptedVersionRefs.length,
      blockers: input.refs.blockers,
      retention_days: input.retentionDays,
    },
    reason: 'purge_references_unresolved',
    ip: 'system',
    requestId: `recycle-bin:${input.planId}`,
  });
}

interface PurgeUnboundOutcome {
  purged: boolean;
  candidateShas: string[];
}

/**
 * 清除未绑定同步库的过期回收站计划（单事务、方言中立）。
 *
 * 先以条件更新锁定/确认计划仍处于已过期回收站状态，避免与恢复操作并发时误删
 * 已恢复计划；随后删除该计划的全部投影与依赖行并写清除审计。
 */
async function purgeUnboundExpiredPlan(
  deps: RecycleBinSweepDeps,
  input: { planId: string; deletedAt: string; cutoff: string; retentionDays: number },
): Promise<PurgeUnboundOutcome> {
  const { db } = deps;
  return db.transaction(async (tx): Promise<PurgeUnboundOutcome> => {
    const locked = await tx.exec(
      'UPDATE plans SET updated_at = updated_at WHERE id = ? AND deleted_at IS NOT NULL AND deleted_at <= ?',
      [input.planId, input.cutoff],
    );
    if (locked === 0) return { purged: false, candidateShas: [] };

    const receiptBlobRows = await tx.query<{ sha256: string | null }>(
      'SELECT DISTINCT sha256 FROM receipts WHERE plan_id = ? AND sha256 IS NOT NULL',
      [input.planId],
    );
    const candidateShas = receiptBlobRows.rows
      .map((row) => row.sha256)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);

    const now = nowIso();
    await tx.exec(
      'DELETE FROM share_access_log WHERE share_link_id IN (SELECT id FROM share_links WHERE plan_id = ?)',
      [input.planId],
    );
    await tx.exec('DELETE FROM share_links WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM invitations WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_flags WHERE plan_id = ?', [input.planId]);
    await revokePrivateDrafts(tx, { planId: input.planId, reason: 'plan_purged', at: now });
    await tx.exec('DELETE FROM online_write_receipts WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM ai_generation_jobs WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_member_accounts WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM receipts WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM expenses WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM itinerary_versions WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_members WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plan_sync_eligibility WHERE plan_id = ?', [input.planId]);
    await tx.exec('DELETE FROM plans WHERE id = ?', [input.planId]);

    await writeAudit(tx, {
      actorUserId: RECYCLE_BIN_SYSTEM_ACTOR_ID,
      actorRole: 'system',
      action: 'plan.purge',
      targetType: 'plan',
      targetId: input.planId,
      result: 'success',
      afterSnapshot: {
        library_id: null,
        recycling_deleted_at: input.deletedAt,
        retention_days: input.retentionDays,
        purged_at: now,
      },
      reason: 'recycle_bin_expired',
      ip: 'system',
      requestId: `recycle-bin:${input.planId}`,
    });

    return { purged: true, candidateShas };
  });
}

/**
 * 执行一次回收站过期清扫。
 *
 * @param deps 数据库、配置与日志器。
 * @param options 当前时间、dry-run 与扫描上限。
 */
export async function sweepExpiredRecycleBin(
  deps: RecycleBinSweepDeps,
  options: RecycleBinSweepOptions = {},
): Promise<RecycleBinSweepReport> {
  const retentionDays = deps.config.recycleBinRetentionDays;
  const nowMs = Date.parse(options.now ?? nowIso());
  if (!Number.isFinite(nowMs)) {
    throw new Error(`无效的当前时间：${String(options.now)}`);
  }
  const now = new Date(nowMs).toISOString();
  const cutoff = new Date(nowMs - retentionDays * DAY_MS).toISOString();
  const dryRun = options.dryRun === true;
  const limit = options.limit ?? DEFAULT_SWEEP_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`limit 必须是正整数，收到 ${String(options.limit)}`);
  }

  const expired = await deps.db.query<Row>(
    `SELECT id, deleted_at
       FROM plans
      WHERE deleted_at IS NOT NULL AND deleted_at <= ?
      ORDER BY deleted_at ASC, id ASC
      LIMIT ?`,
    [cutoff, limit],
  );

  const plans: RecycleBinPlanOutcome[] = [];
  let purged = 0;
  let wouldPurge = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of expired.rows) {
    const planId = String(row['id']);
    const deletedAt = String(row['deleted_at']);

    let refs: PlanPurgeReferences;
    try {
      refs = await collectPlanPurgeReferences(deps.db, planId);
    } catch (error) {
      const code = error instanceof Error ? error.name : 'unknown';
      deps.logger.error('plan.recycle_bin_purge_failed', { planId, code });
      plans.push({ plan_id: planId, outcome: 'failed', reason: 'preflight_failed' });
      failed += 1;
      continue;
    }

    if (refs.blockers > 0) {
      deps.logger.warn('plan.recycle_bin_skipped', {
        planId,
        blockers: refs.blockers,
        frozenShareLinks: refs.frozenShareLinks.length,
        draftBaselines: refs.draftBaselines.length,
        adoptedVersionRefs: refs.adoptedVersionRefs.length,
        retentionDays,
      });
      if (!dryRun) {
        await recordSkipAudit(deps.db, { planId, deletedAt, refs, retentionDays });
      }
      plans.push({
        plan_id: planId,
        outcome: 'skipped',
        blockers: refs.blockers,
        reason: 'purge_references_unresolved',
      });
      skipped += 1;
      continue;
    }

    if (dryRun) {
      plans.push({ plan_id: planId, outcome: 'would_purge', blockers: 0 });
      wouldPurge += 1;
      continue;
    }

    try {
      const binding = await deps.db.query<Row>(
        'SELECT library_id FROM plan_library_bindings WHERE plan_id = ? LIMIT 1',
        [planId],
      );
      if (binding.rows.length > 0) {
        const result = await purgeBoundPlan(deps, {
          planId,
          trigger: 'recycle_bin_expired',
          deletedBefore: cutoff,
          actor: {
            userId: RECYCLE_BIN_SYSTEM_ACTOR_ID,
            platformRole: 'system',
            ip: 'system',
            requestId: `recycle-bin:${planId}`,
          },
        });
        deps.logger.info('plan.recycle_bin_purged', {
          planId,
          libraryBound: true,
          releasedBlobs: result.released_blobs,
          deletedOps: result.deleted_ops,
        });
        plans.push({
          plan_id: planId,
          outcome: 'purged',
          blockers: 0,
          library_bound: true,
          released_blobs: result.released_blobs,
        });
        purged += 1;
        continue;
      }

      const outcome = await purgeUnboundExpiredPlan(deps, {
        planId,
        deletedAt,
        cutoff,
        retentionDays,
      });
      if (!outcome.purged) {
        deps.logger.info('plan.recycle_bin_skipped', { planId, reason: 'not_expired_or_restored' });
        plans.push({ plan_id: planId, outcome: 'skipped', reason: 'not_expired_or_restored' });
        skipped += 1;
        continue;
      }
      let releasedBlobs = 0;
      try {
        const released = await gcUnreferencedBlobs(deps.db, blobRootForDataDir(deps.config.dataDir), {
          candidateShas: outcome.candidateShas,
        });
        releasedBlobs = released.length;
      } catch (error) {
        const code = error instanceof Error ? error.name : 'unknown';
        deps.logger.warn('plan.recycle_bin_blob_gc_failed', { planId, code });
      }
      deps.logger.info('plan.recycle_bin_purged', {
        planId,
        libraryBound: false,
        releasedBlobs,
      });
      plans.push({
        plan_id: planId,
        outcome: 'purged',
        blockers: 0,
        library_bound: false,
        released_blobs: releasedBlobs,
      });
      purged += 1;
    } catch (error) {
      const code = error instanceof AppError ? error.code : error instanceof Error ? error.name : 'unknown';
      deps.logger.error('plan.recycle_bin_purge_failed', { planId, code });
      plans.push({ plan_id: planId, outcome: 'failed', reason: 'purge_failed' });
      failed += 1;
    }
  }

  return {
    now,
    cutoff,
    retention_days: retentionDays,
    dry_run: dryRun,
    scanned: expired.rows.length,
    purged,
    would_purge: wouldPurge,
    skipped,
    failed,
    plans,
  };
}
