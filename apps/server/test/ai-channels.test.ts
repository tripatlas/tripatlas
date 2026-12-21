/**
 * 外部 AI 接入状态（`GET /api/plans/:planId/ai-channels`）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

describe('GET /api/plans/:planId/ai-channels', () => {
  let harness: Harness;
  let ownerToken: string;
  let adminToken: string;
  let planId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const admin = await registerUser(harness, 'admin@example.com', 'password-123', '管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);
    const plan = await createPlan(harness, ownerToken, '通道分级');
    planId = plan.planId;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('默认关闭 MCP，只返回 MCP 状态字段', async () => {
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/ai-channels`)
      .set('Authorization', `Bearer ${ownerToken}`);

    expect(response.status).toBe(200);
    expect(response.body['mcp']).toMatchObject({ enabled: false, token_ready: false });
    expect(String(response.body['mcp']['endpoint'])).toContain('/api/mcp');
    expect(Object.keys(response.body)).toEqual(['mcp']);
  });

  it('管理员开启并配置公开地址后，端点使用公开地址；用户令牌状态同步', async () => {
    const saved = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'https://tripatlas.example.test/', rate_limit_per_minute: 30 });
    expect(saved.status).toBe(200);
    expect(saved.body['public_base_url']).toBe('https://tripatlas.example.test');
    expect(saved.body['enabled']).toBe(true);

    const before = await harness
      .request()
      .get(`/api/plans/${planId}/ai-channels`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(before.body['mcp']).toMatchObject({
      enabled: true,
      endpoint: 'https://tripatlas.example.test/api/mcp',
      token_ready: false,
    });

    const token = await harness
      .request()
      .post('/api/me/mcp-token')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(token.status).toBe(201);
    expect(String(token.body['token'])).toMatch(/^tmcp_/);

    const after = await harness
      .request()
      .get('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(after.status).toBe(200);
    expect(after.body['rate_limit_per_minute']).toBe(30);

    const channels = await harness
      .request()
      .get(`/api/plans/${planId}/ai-channels`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(channels.body['mcp']['token_ready']).toBe(true);

    // 还原全局开关，避免影响其他用例。
    await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: false, public_base_url: null, rate_limit_per_minute: 60 });
  });

  it('未登录 → 401', async () => {
    const response = await harness.request().get(`/api/plans/${planId}/ai-channels`);
    expect(response.status).toBe(401);
  });
});
