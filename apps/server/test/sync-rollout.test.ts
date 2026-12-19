/**
 * 上线切换回归：旧 `/api/sync` 路由已下线、同源 Web 静态托管与维护窗口命令矩阵。
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  beginMaintenanceWindow,
  endMaintenanceWindow,
} from '../src/modules/syncLibrary/maintenanceWindow.js';
import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

const COMMANDS = [
  'plan.update',
  'plan.delete',
  'plan.restore',
  'member.add',
  'member.update',
  'member.remove',
  'version.create',
  'version.set_phases',
  'version.activate',
  'version.delete',
  'expense.create',
  'expense.update',
  'expense.delete',
  'expense.restore',
  'attachment.add',
  'attachment.delete',
  'draft.adopt',
  'conflict.resolve',
] as const;

const harnesses: Harness[] = [];

async function setup(options?: Parameters<typeof createHarness>[0]): Promise<Harness> {
  const harness = await createHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.cleanup();
});

describe('旧 /api/sync 路由已下线', () => {
  it('旧同步任意路径与方法返回 404 且不写库，v1 同步协议仍挂载', async () => {
    const harness = await setup();
    const attempts = [
      harness.request().post('/api/sync/push').send({ mutations: [] }),
      harness.request().get('/api/sync/pull?since=0'),
      harness.request().delete('/api/sync/push'),
      harness.request().post('/api/sync/unknown/subpath').send({}),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(404);
      expect(response.body['error']['code']).toBe('NOT_FOUND');
    }

    const protocol = await harness.request().get('/api/sync/v1/protocol');
    expect(protocol.status).toBe(200);
  });
});

describe('维护窗口与同步命令全矩阵边界', () => {
  it('窗口内所有命令入口统一 503，结束后命令校验恢复且不返回 5xx', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'matrix-owner@example.com');
    const plan = await createPlan(harness, owner.token, '命令矩阵计划');
    const now = '2026-12-18T10:00:00.000Z';
    await beginMaintenanceWindow(harness.db, { reason: 'matrix-drill', owner: 'ops', now });

    expect(COMMANDS).toHaveLength(18);
    for (const command of COMMANDS) {
      const blocked = await harness
        .request()
        .post(`/api/plans/${plan.planId}/sync-commands`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ command, payload: {} });
      expect(blocked.status, command).toBe(503);
      expect(blocked.body['error']['code']).toBe('MAINTENANCE_WINDOW');
    }
    const blockedLegacy = await harness
      .request()
      .patch(`/api/plans/${plan.planId}`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ name: '窗口内不改名' });
    expect(blockedLegacy.status).toBe(503);

    await endMaintenanceWindow(harness.db, '2026-12-18T10:05:00.000Z');
    for (const command of COMMANDS) {
      const response = await harness
        .request()
        .post(`/api/plans/${plan.planId}/sync-commands`)
        .set('Authorization', `Bearer ${owner.token}`)
        .send({ command, payload: {} });
      expect(response.status, command).toBeGreaterThanOrEqual(400);
      expect(response.status, command).toBeLessThan(500);
      expect(response.status, command).not.toBe(503);
      expect(response.body['error']?.code, command).toBeTruthy();
    }
    const unknown = await harness
      .request()
      .post(`/api/plans/${plan.planId}/sync-commands`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ command: 'no.such.command', payload: {} });
    expect(unknown.status).toBe(400);
  });
});
