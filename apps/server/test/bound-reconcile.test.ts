/**
 * 已绑定计划历史漂移修复：旧表绕过命令层写入的版本与生效指针被反向补齐到同步寄存器，
 * 修复后携带最新 active id 的 version.create 快照保存不再被 active_version_mismatch 拒绝。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createLogger } from '../src/logger.js';
import { reconcileBoundPlanFromSql } from '../src/modules/syncLibrary/reconcile.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildBoundPayload, seedBoundPlan } from './helpers/boundPlan.js';
import { buildTripV1 } from './helpers/tripV1.js';

const silentLogger = createLogger({
  level: 'error',
  format: 'json',
  write: () => undefined,
  writeError: () => undefined,
});

describe('已绑定计划 · 旧表漂移修复', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'reconcile@example.com', 'password-123', '修复用户');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('旧表绕过命令层写入的生效快照经 reconcile 补齐寄存器后，后续保存恢复成功且幂等', async () => {
    const { planId, ownerMemberId } = await createPlan(harness, ownerToken, '漂移修复计划');
    await seedBoundPlan(harness, ownerUserId, planId, ownerMemberId);

    const baseline0 = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(baseline0.status).toBe(200);
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(baseline0.body['revision']),
        base_tokens: { 'plan/activeVersionId': (baseline0.body['tokens'] as Record<string, string>)['plan/activeVersionId'] ?? 'absent' },
        payload: {
          payload: buildBoundPayload('第一版'),
          expected_active_version_id: null,
          base_version_id: null,
          source: 'manual',
          import_level: 'L0',
        },
      });
    expect(created.status).toBe(200);
    const version1 = String(created.body['version_id']);

    // 模拟历史绕过命令层的直接 SQL 写入：新增生效快照并改 active_version_id，但不写寄存器。
    const legacySnapshotId = 'itin_legacy_snapshot_0001';
    const sourceRow = (
      await harness.db.query<Record<string, unknown>>(
        'SELECT * FROM itinerary_versions WHERE plan_id = ? AND id = ?',
        [planId, version1],
      )
    ).rows[0]!;
    const legacyData = JSON.stringify(buildTripV1('旧表直接写入', { days: 2, origin: '昆明', destination: '大理' }));
    const now = new Date().toISOString();
    await harness.db.exec(
      `INSERT INTO itinerary_versions
         (id, plan_id, kind, version_no, display_order, data_json, phases_json, fingerprint,
          contract_version, renderer_version, source, import_level, import_report_json,
          derived_from_version_id, created_by, note, deleted_at, created_at,
          archive_kind, archive_name, archive_trigger)
       VALUES (?, ?, 'snapshot', NULL, 0, ?, ?, ?, ?, ?, 'manual', 'L0', NULL, ?, ?, NULL, NULL, ?, NULL, NULL, NULL)`,
      [
        legacySnapshotId,
        planId,
        legacyData,
        JSON.stringify(sourceRow['phases_json'] ? JSON.parse(String(sourceRow['phases_json'])) : []),
        String(sourceRow['fingerprint']),
        String(sourceRow['contract_version']),
        String(sourceRow['renderer_version']),
        version1,
        ownerMemberId,
        now,
      ],
    );
    await harness.db.exec('UPDATE plans SET active_version_id = ? WHERE id = ?', [legacySnapshotId, planId]);

    const beforeReconcile = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const rejected = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(beforeReconcile.body['revision']),
        base_tokens: { 'plan/activeVersionId': (beforeReconcile.body['tokens'] as Record<string, string>)['plan/activeVersionId'] ?? 'absent' },
        payload: {
          payload: buildBoundPayload('修复前保存'),
          expected_active_version_id: legacySnapshotId,
          base_version_id: legacySnapshotId,
          source: 'manual',
          kind: 'snapshot',
        },
      });
    expect(rejected.status).toBe(409);
    expect(rejected.body['error']['details']['reason']).toBe('active_version_mismatch');

    const reconciled = await reconcileBoundPlanFromSql({ db: harness.db, logger: silentLogger }, planId);
    expect(reconciled.changed).toBe(true);
    expect(reconciled.activeVersionId).toBe(legacySnapshotId);
    expect(reconciled.reconciledVersionIds).toContain(legacySnapshotId);

    // 幂等：再次修复没有缺失寄存器，不再生成新操作。
    const again = await reconcileBoundPlanFromSql({ db: harness.db, logger: silentLogger }, planId);
    expect(again.changed).toBe(false);

    const itinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(itinerary.status).toBe(200);
    expect((itinerary.body['active'] as { id: string }).id).toBe(legacySnapshotId);

    const afterReconcile = await harness
      .request()
      .get(`/api/plans/${planId}/sync-commands/baseline`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const saved = await harness
      .request()
      .post(`/api/plans/${planId}/sync-commands`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        command: 'version.create',
        base_revision_id: String(afterReconcile.body['revision']),
        base_tokens: { 'plan/activeVersionId': (afterReconcile.body['tokens'] as Record<string, string>)['plan/activeVersionId'] ?? 'absent' },
        payload: {
          payload: buildBoundPayload('修复后保存'),
          expected_active_version_id: legacySnapshotId,
          base_version_id: legacySnapshotId,
          source: 'manual',
          kind: 'snapshot',
        },
      });
    expect(saved.status).toBe(200);
    const savedId = String(saved.body['version_id']);
    expect(savedId).not.toBe(legacySnapshotId);

    const afterSave = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((afterSave.body['active'] as { id: string }).id).toBe(savedId);
  });
});
