/**
 * 上线切换回归：旧 `/api/sync` 410 退役观察窗口、同源 Web 静态托管与维护窗口命令矩阵。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SYNC_MIN_CLIENT_VERSION, SYNC_PROTOCOL_VERSION } from '@tripatlas/sync';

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
const tempDirs: string[] = [];

async function setup(options?: Parameters<typeof createHarness>[0]): Promise<Harness> {
  const harness = await createHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.cleanup();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function buildFakeDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-rollout-dist-'));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
    'utf8',
  );
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("rollout");', 'utf8');
  return dir;
}

describe('旧 /api/sync 410 观察窗口与 Web 同源回归', () => {
  it('退役开关开启后旧同步任意路径返回 410 且不写库，Web 与其余 API 保持可用', async () => {
    const distDir = buildFakeDist();
    const harness = await setup({
      webDistDir: distDir,
      config: { syncLegacyApiRetired: true },
    });

    const before = await harness.db.query<{ total: number }>('SELECT COUNT(*) AS total FROM sync_mutations');
    const attempts = [
      harness.request().post('/api/sync/push').send({ mutations: [] }),
      harness.request().get('/api/sync/pull?since=0'),
      harness.request().delete('/api/sync/push'),
      harness.request().post('/api/sync/unknown/subpath').send({}),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(410);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body['error']).toMatchObject({
        code: 'LEGACY_SYNC_RETIRED',
        details: {
          min_client_version: SYNC_MIN_CLIENT_VERSION,
          protocol_version: SYNC_PROTOCOL_VERSION,
        },
      });
      expect(String(response.body['error']['request_id'] ?? '').length).toBeGreaterThan(0);
    }
    const after = await harness.db.query<{ total: number }>('SELECT COUNT(*) AS total FROM sync_mutations');
    expect(Number(after.rows[0]?.total)).toBe(Number(before.rows[0]?.total));

    // Web 深链仍回入口，同源 API 与认证、创建计划不受影响。
    const deepLink = await harness.request().get('/plans/abc/conflicts').set('Accept', 'text/html');
    expect(deepLink.status).toBe(200);
    expect(deepLink.text).toContain('<div id="root">');
    const asset = await harness.request().get('/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers['content-type']).toContain('javascript');
    const health = await harness.request().get('/api/health');
    expect(health.status).toBe(200);
    const unknownApi = await harness.request().get('/api/__missing').set('Accept', 'text/html');
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.body['error']['code']).toBe('NOT_FOUND');

    const owner = await registerUser(harness, 'legacy-retired@example.com');
    const plan = await createPlan(harness, owner.token, '退役窗口计划');
    const listed = await harness
      .request()
      .get('/api/plans')
      .set('Authorization', `Bearer ${owner.token}`);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain(plan.planId);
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
