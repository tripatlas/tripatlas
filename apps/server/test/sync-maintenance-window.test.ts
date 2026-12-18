/**
 * 回填维护窗口与切换演练：
 * - 维护窗口内非安全 HTTP 写入（旧计划路由、同步绑定、命令层）统一返回 503 MAINTENANCE_WINDOW；
 * - 回填必须显式处于窗口内；回填完成后绑定状态为 complete，投影与旧表标题一致；
 * - 窗口结束后绑定与写入恢复；
 * - 存在未完成回填的绑定记录时，绑定预览拒绝放行。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { AppError } from '../src/lib/errors.js';
import { backfillPlanForBinding } from '../src/modules/syncLibrary/backfill.js';
import {
  assertMaintenanceWindowActive,
  beginMaintenanceWindow,
  endMaintenanceWindow,
  getMaintenanceWindow,
} from '../src/modules/syncLibrary/maintenanceWindow.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const harnesses: Harness[] = [];

async function setup(): Promise<Harness> {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

function buildLocalRegisters(ownerMemberId: string, title: string): Record<string, unknown> {
  return {
    [`plan/title`]: title,
    [`plan/origin`]: '',
    [`plan/destinations`]: [],
    [`plan/dates`]: { from: null, to: null },
    [`plan/travelers`]: 1,
    [`plan/budget`]: { minYuan: null, maxYuan: null },
    [`plan/preferences`]: {},
    [`plan/accommodationStandard`]: null,
    [`plan/memberRoles`]: [],
    [`plan/notes`]: null,
    [`plan/lifecycle`]: { deleted: false, deletedAt: null },
    [`plan/activeVersionId`]: null,
    [`member/${ownerMemberId}/profile`]: { displayName: '演练用户', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

describe('同步回填维护窗口', () => {
  it('窗口内统一停写、完成回填并校验投影后恢复绑定写入', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'window-owner@example.com');
    const legacy = await createPlan(harness, owner.token, '待回填旧计划');
    const credential = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ label: '演练设备' });
    expect(credential.status).toBe(201);
    const deviceToken = String(credential.body['token']);
    const deviceAuth = { Authorization: `Bearer ${deviceToken}` };

    await expect(getMaintenanceWindow(harness.db)).resolves.toMatchObject({ active: false });
    await expect(assertMaintenanceWindowActive(harness.db)).rejects.toMatchObject({
      code: 'MAINTENANCE_WINDOW_REQUIRED',
    });

    const now = '2026-12-18T08:00:00.000Z';
    const window = await beginMaintenanceWindow(harness.db, {
      reason: 'backfill drill',
      owner: 'ops',
      now,
    });
    expect(window).toMatchObject({ active: true, reason: 'backfill drill', owner: 'ops', startedAt: now });

    // 非安全方法统一停写；只读接口保持可用。
    const blockedPlanCreate = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '窗口内不应创建' });
    expect(blockedPlanCreate.status).toBe(503);
    expect(blockedPlanCreate.body['error']['code']).toBe('MAINTENANCE_WINDOW');
    const blockedBind = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set(deviceAuth)
      .send({ manifest_hash: 'manifest-window' });
    expect(blockedBind.status).toBe(503);
    expect(blockedBind.body['error']['code']).toBe('MAINTENANCE_WINDOW');
    const blockedAuth = await harness
      .request()
      .post('/api/auth/login')
      .send({ email: 'window-owner@example.com', password: 'password-123' });
    expect(blockedAuth.status).toBe(503);
    const readHealth = await harness.request().get('/api/health');
    expect(readHealth.status).toBe(200);

    // 回填在窗口内执行，事务内完成投影与旧表等价校验。
    const backfill = await backfillPlanForBinding({
      db: harness.db,
      dataDir: harness.dir,
      ownerUserId: owner.userId,
      planId: legacy.planId,
      now,
    });
    expect(backfill.verified).toBe(true);
    const binding = await harness.db.query<{ backfill_status: string; baseline_seq: number }>(
      'SELECT backfill_status, baseline_seq FROM plan_library_bindings WHERE plan_id = ?',
      [legacy.planId],
    );
    expect(binding.rows[0]).toMatchObject({ backfill_status: 'complete', baseline_seq: backfill.librarySeq });
    const planRow = await harness.db.query<{ name: string }>('SELECT name FROM plans WHERE id = ?', [legacy.planId]);
    expect(planRow.rows[0]?.name).toBe('待回填旧计划');
    const baselineOps = await harness.db.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM sync_ops WHERE library_id = ? AND plan_id = ? AND op_type = 'baseline'",
      [backfill.libraryId, legacy.planId],
    );
    expect(Number(baselineOps.rows[0]?.total)).toBe(backfill.baselineOps);

    const ended = await endMaintenanceWindow(harness.db, '2026-12-18T08:05:00.000Z');
    expect(ended).toMatchObject({ active: false, endedAt: '2026-12-18T08:05:00.000Z' });
    await expect(assertMaintenanceWindowActive(harness.db)).rejects.toBeInstanceOf(AppError);

    // 窗口结束后绑定流程恢复。
    const bindBegin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set(deviceAuth)
      .send({ manifest_hash: 'manifest-window' });
    expect(bindBegin.status).toBe(201);
  });

  it('存在未完成回填的绑定记录时拒绝绑定预览', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'pending-owner@example.com');
    const plan = await createPlan(harness, owner.token, '待回填计划');
    const credential = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ label: '待回填设备' });
    const deviceToken = String(credential.body['token']);
    const deviceAuth = { Authorization: `Bearer ${deviceToken}` };

    const begin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set(deviceAuth)
      .send({ manifest_hash: 'manifest-pending' });
    expect(begin.status).toBe(201);
    const now = '2026-12-18T09:00:00.000Z';
    await harness.db.exec(
      `INSERT INTO plan_library_bindings
         (plan_id, library_id, owner_user_id, binding_session_id, bound_by_device_id, baseline_seq,
          backfill_status, backfilled_at, bound_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, 0, 'pending', NULL, ?, ?, ?)`,
      [plan.planId, String(begin.body['library_id']), owner.userId, now, now, now],
    );

    const preview = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set(deviceAuth)
      .send({
        binding_session_id: String(begin.body['binding_session_id']),
        preview_token: String(begin.body['preview_token']),
        manifest_hash: 'manifest-pending',
        local_plans: { [plan.planId]: buildLocalRegisters(plan.ownerMemberId, '待回填计划') },
      });
    expect(preview.status).toBe(409);
    expect(preview.body['error']['code']).toBe('CONFLICT');
    expect(preview.body['error']['details']).toMatchObject({
      reason: 'BACKFILL_INCOMPLETE',
      code: 'BACKFILL_INCOMPLETE',
      plan_id: plan.planId,
      backfill_status: 'pending',
    });
  });
});
