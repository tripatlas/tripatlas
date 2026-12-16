/**
 * 健康检查端点（健康检查与优雅停机 / 健康检查端点约定）。
 *
 * - `/healthz`：存活，**不查依赖**，响应体不含敏感信息；
 * - `/readyz`：DB 连通 **且** 迁移已完成，否则 503 + reason；
 * - `/api/health`：兼容运维探针（版本 + 驱动名 + 时间）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './helpers/harness.js';

describe('健康检查（健康检查与优雅停机）', () => {
  let harness: Harness;
  let unmigrated: Harness;

  beforeAll(async () => {
    harness = await createHarness();
    unmigrated = await createHarness({ migrate: false });
  });

  afterAll(async () => {
    await harness?.cleanup();
    await unmigrated?.cleanup();
  });

  it('GET /healthz → 200 {status:"ok"}，不查依赖、不含敏感信息', async () => {
    const response = await harness.request().get('/healthz');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });

    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('trip.db');
    expect(serialized).not.toContain('sqlite');
    expect(serialized).not.toContain('postgres');
    expect(serialized).not.toContain('version');
  });

  it('GET /readyz → 200 {status:"ready"}（DB 连通 + 迁移完成）', async () => {
    const response = await harness.request().get('/readyz');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ready' });
  });

  it('GET /readyz 在迁移未完成时 → 503 {status:"not_ready",reason:"migrations_pending"}', async () => {
    const response = await unmigrated.request().get('/readyz');
    expect(response.status).toBe(503);
    expect(response.body['status']).toBe('not_ready');
    expect(response.body['reason']).toBe('migrations_pending');
    // 同样不含敏感信息
    expect(JSON.stringify(response.body)).not.toContain('trip.db');
  });

  it('GET /api/health → {ok, version, db, time}', async () => {
    const response = await harness.request().get('/api/health');
    expect(response.status).toBe(200);
    expect(response.body['ok']).toBe(true);
    expect(typeof response.body['version']).toBe('string');
    expect(response.body['db']).toEqual({ driver: 'sqlite' });
    expect(typeof response.body['time']).toBe('string');
  });

  it('健康检查不需要登录', async () => {
    for (const path of ['/healthz', '/readyz', '/api/health']) {
      const response = await harness.request().get(path);
      expect(response.status, `${path} 不应要求登录`).toBe(200);
    }
  });
});
