/**
 * 回收站自动过期：
 * - 默认 30 天（可配置）后彻底清除未绑定/已绑定计划并写元数据审计；
 * - 引用预检未通过（未撤销冻结分享、草稿基线/采纳引用）时跳过，记录告警与去重审计；
 * - 引用解除后下一轮清扫继续清除；dry-run 只报告不落库。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { Config } from '../src/config.js';
import type { LogFields, Logger } from '../src/logger.js';
import {
  RECYCLE_BIN_SYSTEM_ACTOR_ID,
  sweepExpiredRecycleBin,
} from '../src/modules/plans/recycleBin.js';
import { startRecycleBinScheduler } from '../src/modules/plans/recycleBinScheduler.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const harnesses: Harness[] = [];

async function setup(config?: Partial<Config>): Promise<Harness> {
  const harness = await createHarness({ ...(config ? { config } : {}) });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

function buildPayload(title: string): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: {},
    transit_details: {},
    budget_items: [],
  };
}

async function createVersion(harness: Harness, token: string, planId: string): Promise<string> {
  const response = await harness
    .request()
    .post(`/api/plans/${planId}/itinerary/versions`)
    .set('Authorization', `Bearer ${token}`)
    .send({ payload: buildPayload('回收站测试版本'), source: 'import' });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return String(response.body['id']);
}

async function createExpense(
  harness: Harness,
  token: string,
  planId: string,
  memberId: string,
  note = '回收站账单备注',
): Promise<string> {
  const response = await harness
    .request()
    .post(`/api/plans/${planId}/expenses`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      occurred_on: '2031-05-02',
      phase_auto: true,
      category: '餐饮',
      payment_method: '现金',
      payer_id: memberId,
      amount: 1500,
      currency: 'CNY',
      unit_basis: 'per_group',
      split_mode: 'equal',
      participants: [memberId],
      note,
    });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return String(response.body['id']);
}

async function backdateDeletedAt(harness: Harness, planId: string, daysAgo: number): Promise<void> {
  const deletedAt = new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  await harness.db.exec('UPDATE plans SET deleted_at = ? WHERE id = ?', [deletedAt, planId]);
}

async function countRows(harness: Harness, sql: string, params: unknown[]): Promise<number> {
  const result = await harness.db.query<{ c: number }>(sql, params as never[]);
  return Number(result.rows[0]?.c ?? 0);
}

function captureLogger(): {
  logger: Logger;
  warnings: Array<{ message: string; fields?: LogFields }>;
  errors: Array<{ message: string; fields?: LogFields }>;
} {
  const warnings: Array<{ message: string; fields?: LogFields }> = [];
  const errors: Array<{ message: string; fields?: LogFields }> = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message, fields) => {
      warnings.push({ message, ...(fields ? { fields } : {}) });
    },
    error: (message, fields) => {
      errors.push({ message, ...(fields ? { fields } : {}) });
    },
    child: () => logger,
  };
  return { logger, warnings, errors };
}

describe('回收站自动过期清扫', () => {
  it('未到期保留，到期后未绑定计划被彻底清除并写最小审计；dry-run 不落库', async () => {
    const harness = await setup();
    const { token, userId } = await registerUser(harness, 'recycle-owner@example.com');
    const { planId, ownerMemberId } = await createPlan(harness, token, '回收站自动过期计划');

    const draft = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        payload: buildPayload('无基准草稿'),
        source_channel: 'manual',
      });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const draftId = String(draft.body['id']);

    const versionId = await createVersion(harness, token, planId);
    const expenseId = await createExpense(harness, token, planId, ownerMemberId);

    const share = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${token}`)
      .send({ mode: 'latest' });
    expect(share.status, JSON.stringify(share.body)).toBe(201);
    const shareId = String(share.body['id']);

    await harness.db.exec(
      `INSERT INTO online_write_receipts
         (idempotency_key, owner_id, plan_id, operation, result_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['recycle-online-receipt', userId, planId, 'draft.create', draftId, new Date().toISOString()],
    );

    const removed = await harness
      .request()
      .delete(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(removed.status).toBe(204);
    await backdateDeletedAt(harness, planId, 29);

    const { logger } = captureLogger();
    const beforeExpiry = new Date().toISOString();
    const notExpired = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger },
      { now: beforeExpiry },
    );
    expect(notExpired.scanned).toBe(0);
    expect(notExpired.purged).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(1);

    await backdateDeletedAt(harness, planId, 31);
    const now = new Date().toISOString();

    const dryRun = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger },
      { now, dryRun: true },
    );
    expect(dryRun.scanned).toBe(1);
    expect(dryRun.would_purge).toBe(1);
    expect(dryRun.purged).toBe(0);
    expect(dryRun.plans[0]).toMatchObject({ plan_id: planId, outcome: 'would_purge' });
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(1);

    const report = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger },
      { now },
    );
    expect(report.scanned).toBe(1);
    expect(report.purged).toBe(1);
    expect(report.skipped).toBe(0);
    expect(report.failed).toBe(0);
    expect(report.plans[0]).toMatchObject({ plan_id: planId, outcome: 'purged', library_bound: false });

    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plan_members WHERE plan_id = ?', [planId])).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM itinerary_versions WHERE id = ?', [versionId])).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM expenses WHERE id = ?', [expenseId])).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM drafts WHERE id = ?', [draftId])).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM share_links WHERE id = ?', [shareId])).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM online_write_receipts WHERE plan_id = ?', [planId])).toBe(0);

    const audit = await harness.db.query<{
      actor_user_id: string;
      actor_role: string;
      result: string;
      reason: string;
      after_snapshot: string;
    }>(
      `SELECT actor_user_id, actor_role, result, reason, after_snapshot
         FROM audit_log
        WHERE action = 'plan.purge' AND target_type = 'plan' AND target_id = ?`,
      [planId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.actor_user_id).toBe(RECYCLE_BIN_SYSTEM_ACTOR_ID);
    expect(audit.rows[0]?.actor_role).toBe('system');
    expect(audit.rows[0]?.result).toBe('success');
    expect(audit.rows[0]?.reason).toBe('recycle_bin_expired');
    const snapshot = String(audit.rows[0]?.after_snapshot ?? '');
    expect(snapshot).toContain('retention_days');
    expect(snapshot).not.toContain('回收站自动过期计划');
    expect(snapshot).not.toContain('回收站账单备注');

    const second = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger },
      { now },
    );
    expect(second.scanned).toBe(0);
  });

  it('回收站保留天数可配置', async () => {
    const harness = await setup({ recycleBinRetentionDays: 7 });
    const { token } = await registerUser(harness, 'recycle-config@example.com');
    const { planId } = await createPlan(harness, token, '短保留期计划');
    await harness.request().delete(`/api/plans/${planId}`).set('Authorization', `Bearer ${token}`);
    await backdateDeletedAt(harness, planId, 8);

    const now = new Date().toISOString();
    const report = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger: captureLogger().logger },
      { now },
    );
    expect(report.retention_days).toBe(7);
    expect(report.purged).toBe(1);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(0);

    // 同一配置下未满 7 天的计划不会被清除。
    const { planId: freshPlanId } = await createPlan(harness, token, '未满保留期计划');
    await harness.request().delete(`/api/plans/${freshPlanId}`).set('Authorization', `Bearer ${token}`);
    await backdateDeletedAt(harness, freshPlanId, 6);
    const second = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger: captureLogger().logger },
      { now },
    );
    expect(second.scanned).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [freshPlanId])).toBe(1);
  });

  it('引用未解除时跳过并记录告警/审计，引用解除后下一轮清除', async () => {
    const harness = await setup();
    const { token } = await registerUser(harness, 'recycle-blocked@example.com');
    const { planId } = await createPlan(harness, token, '存在阻塞引用的计划');
    const versionId = await createVersion(harness, token, planId);

    const frozen = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${token}`)
      .send({ mode: 'frozen' });
    expect(frozen.status, JSON.stringify(frozen.body)).toBe(201);

    const draft = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        payload: buildPayload('带基准的草稿'),
        source_channel: 'manual',
        base_version_id: versionId,
      });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const draftId = String(draft.body['id']);

    await harness.request().delete(`/api/plans/${planId}`).set('Authorization', `Bearer ${token}`);
    await backdateDeletedAt(harness, planId, 40);

    const { logger, warnings } = captureLogger();
    const now = new Date().toISOString();
    const deps = { db: harness.db, config: harness.config, logger };

    const skipped = await sweepExpiredRecycleBin(deps, { now });
    expect(skipped.scanned).toBe(1);
    expect(skipped.skipped).toBe(1);
    expect(skipped.purged).toBe(0);
    // 软删除已撤销冻结分享，剩余阻塞引用为草稿基线。
    expect(skipped.plans[0]).toMatchObject({
      plan_id: planId,
      outcome: 'skipped',
      blockers: 1,
      reason: 'purge_references_unresolved',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe('plan.recycle_bin_skipped');
    expect(warnings[0]?.fields).toMatchObject({
      planId,
      blockers: 1,
      frozenShareLinks: 0,
      draftBaselines: 1,
      adoptedVersionRefs: 0,
    });
    expect(JSON.stringify(warnings[0]?.fields)).not.toContain('存在阻塞引用的计划');

    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(1);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM drafts WHERE id = ?', [draftId])).toBe(1);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM itinerary_versions WHERE id = ?', [versionId])).toBe(1);

    const auditRows = async () =>
      harness.db.query<{ actor_user_id: string; result: string; reason: string; after_snapshot: string }>(
        `SELECT actor_user_id, result, reason, after_snapshot
           FROM audit_log
          WHERE action = 'plan.purge' AND target_type = 'plan' AND target_id = ?`,
        [planId],
      );
    const firstAudit = await auditRows();
    expect(firstAudit.rows).toHaveLength(1);
    expect(firstAudit.rows[0]?.actor_user_id).toBe(RECYCLE_BIN_SYSTEM_ACTOR_ID);
    expect(firstAudit.rows[0]?.result).toBe('failed');
    expect(firstAudit.rows[0]?.reason).toBe('purge_references_unresolved');
    expect(String(firstAudit.rows[0]?.after_snapshot)).toContain('frozen_share_links');

    // 同一回收站周期的重复清扫不重复写跳过审计，但继续告警。
    const skippedAgain = await sweepExpiredRecycleBin(deps, { now });
    expect(skippedAgain.skipped).toBe(1);
    expect(warnings).toHaveLength(2);
    expect((await auditRows()).rows).toHaveLength(1);

    // 解除引用：撤销冻结分享并清理草稿引用后，下一轮自动清除。
    await harness.db.exec('UPDATE share_links SET revoked = 1 WHERE plan_id = ?', [planId]);
    await harness.db.exec('DELETE FROM drafts WHERE id = ?', [draftId]);
    const purged = await sweepExpiredRecycleBin(deps, { now });
    expect(purged.scanned).toBe(1);
    expect(purged.purged).toBe(1);
    expect(purged.skipped).toBe(0);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(0);
    const afterAudit = await auditRows();
    expect(afterAudit.rows).toHaveLength(2);
    expect(afterAudit.rows.some((row) => row.result === 'success' && row.reason === 'recycle_bin_expired')).toBe(true);
  });

  it('定时清扫器：间隔为 0 不自动触发，runOnce 可手动执行且 stop 后停止', async () => {
    const harness = await setup({ recycleBinSweepIntervalMs: 0 });
    const { token } = await registerUser(harness, 'recycle-scheduler@example.com');
    const { planId } = await createPlan(harness, token, '调度器清扫计划');
    await harness.request().delete(`/api/plans/${planId}`).set('Authorization', `Bearer ${token}`);
    await backdateDeletedAt(harness, planId, 40);

    const { logger } = captureLogger();
    const scheduler = startRecycleBinScheduler(
      { db: harness.db, config: harness.config, logger },
      { runOnStart: true },
    );
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(1);

    const report = await scheduler.runOnce();
    expect(report?.purged).toBe(1);
    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(0);

    scheduler.stop();
    expect(await scheduler.runOnce()).toBeNull();
  });

  it('已绑定计划过期后系统触发库级彻底清除并提升 epoch/purge 水位', async () => {
    const harness = await setup();
    const { token, userId } = await registerUser(harness, 'recycle-bound@example.com');
    const { planId } = await createPlan(harness, token, '已绑定回收站计划');
    const removed = await harness
      .request()
      .delete(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(removed.status).toBe(204);
    await backdateDeletedAt(harness, planId, 45);

    const now = new Date().toISOString();
    const libraryId = 'lib_recycle_expired_1';
    await harness.db.exec(
      `INSERT INTO plan_libraries
         (id, account_user_id, epoch, library_seq, purge_watermark, protocol_version, merge_rules_version, created_at, updated_at)
       VALUES (?, ?, 1, 0, 0, 1, 1, ?, ?)`,
      [libraryId, userId, now, now],
    );
    await harness.db.exec(
      `INSERT INTO plan_library_bindings
         (plan_id, library_id, owner_user_id, baseline_seq, backfill_status, bound_at, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'complete', ?, ?, ?)`,
      [planId, libraryId, userId, now, now, now],
    );

    const { logger } = captureLogger();
    const report = await sweepExpiredRecycleBin(
      { db: harness.db, config: harness.config, logger },
      { now },
    );
    expect(report.purged).toBe(1);
    expect(report.plans[0]).toMatchObject({
      plan_id: planId,
      outcome: 'purged',
      library_bound: true,
    });

    expect(await countRows(harness, 'SELECT COUNT(*) AS c FROM plans WHERE id = ?', [planId])).toBe(0);
    expect(
      await countRows(harness, 'SELECT COUNT(*) AS c FROM plan_library_bindings WHERE plan_id = ?', [planId]),
    ).toBe(0);

    const library = await harness.db.query<{ epoch: number; purge_watermark: number }>(
      'SELECT epoch, purge_watermark FROM plan_libraries WHERE id = ?',
      [libraryId],
    );
    expect(Number(library.rows[0]?.epoch)).toBe(2);
    expect(Number(library.rows[0]?.purge_watermark)).toBe(1);

    const tombstone = await harness.db.query<{
      reason: string;
      purged_by_user_id: string;
      library_epoch: number;
      purge_seq: number;
    }>(
      'SELECT reason, purged_by_user_id, library_epoch, purge_seq FROM plan_purge_tombstones WHERE plan_id = ?',
      [planId],
    );
    expect(tombstone.rows).toHaveLength(1);
    expect(tombstone.rows[0]?.reason).toBe('recycle_bin_expired');
    expect(tombstone.rows[0]?.purged_by_user_id).toBe(RECYCLE_BIN_SYSTEM_ACTOR_ID);
    expect(Number(tombstone.rows[0]?.library_epoch)).toBe(2);
    expect(Number(tombstone.rows[0]?.purge_seq)).toBe(1);

    const audit = await harness.db.query<{ actor_user_id: string; actor_role: string; reason: string }>(
      `SELECT actor_user_id, actor_role, reason
         FROM audit_log
        WHERE action = 'plan.purge' AND target_type = 'plan' AND target_id = ?`,
      [planId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.actor_user_id).toBe(RECYCLE_BIN_SYSTEM_ACTOR_ID);
    expect(audit.rows[0]?.actor_role).toBe('system');
    expect(audit.rows[0]?.reason).toBe('recycle_bin_expired');
  });
});
