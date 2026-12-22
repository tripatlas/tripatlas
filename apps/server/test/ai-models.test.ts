/**
 * AI 模型列表路由：权限、临时 Key 与已保存 Key 复用、地址校验。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AiModelListConfig, AiProviderClient, AiRuntimeConfig } from '../src/modules/ai/providers.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

describe('AI 模型列表路由', () => {
  let harness: Harness;
  let userToken: string;
  let adminToken: string;
  let adminId: string;
  const listCalls: AiModelListConfig[] = [];

  const provider: AiProviderClient = {
    async testConnection(_config: AiRuntimeConfig) {
      return { ok: true, code: null, message: '连接成功', latency_ms: 1 };
    },
    async generate() {
      return { text: '{}' };
    },
    async listModels(config) {
      listCalls.push(config);
      return [
        { id: 'model-b', label: 'Model B' },
        { id: 'model-a', label: 'Model A' },
      ];
    },
  };

  beforeAll(async () => {
    harness = await createHarness({ aiProvider: provider });
    const user = await registerUser(harness, 'models-user@example.com', 'password-123', '普通用户');
    userToken = user.token;
    const admin = await registerUser(harness, 'models-admin@example.com', 'password-123', '管理员');
    adminToken = admin.token;
    adminId = admin.userId;
    await promoteToSuperAdmin(harness, adminId);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('未登录拒绝；登录用户可用表单临时 Key 查询模型', async () => {
    const anonymous = await harness
      .request()
      .post('/api/me/ai-models')
      .send({ protocol: 'openai_chat', base_url: 'https://api.example.com/v1', api_key: 'sk-temp' });
    expect(anonymous.status).toBe(401);

    const response = await harness
      .request()
      .post('/api/me/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.example.com/v1', api_key: 'sk-temp' });
    expect(response.status).toBe(200);
    expect(response.body['models']).toEqual([
      { id: 'model-b', label: 'Model B' },
      { id: 'model-a', label: 'Model A' },
    ]);
    expect(listCalls.at(-1)).toEqual({
      protocol: 'openai_chat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-temp',
    });
  });

  it('保存配置后不传 Key 复用已保存 Key；非法地址 400', async () => {
    const saved = await harness
      .request()
      .post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.example.com/v1',
        model: 'model-a',
        api_key: 'sk-saved',
      });
    expect(saved.status).toBe(201);
    const enabled = await harness
      .request()
      .post(`/api/me/ai-configs/${String(saved.body['id'])}/enable`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(enabled.status).toBe(200);

    const response = await harness
      .request()
      .post('/api/me/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.example.com/v1' });
    expect(response.status).toBe(200);
    expect(listCalls.at(-1)?.apiKey).toBe('sk-saved');

    const bad = await harness
      .request()
      .post('/api/me/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'http://127.0.0.1/v1', api_key: 'sk-x' });
    expect(bad.status).toBe(400);
  });

  it('平台模型列表仅超管可用，并复用平台已保存 Key', async () => {
    const denied = await harness
      .request()
      .post('/api/admin/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.example.com/v1', api_key: 'sk-x' });
    expect(denied.status).toBe(403);

    const saved = await harness
      .request()
      .post('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.example.com/v1',
        model: 'model-a',
        api_key: 'sk-platform',
      });
    expect(saved.status).toBe(201);
    const enabled = await harness
      .request()
      .post(`/api/admin/ai-configs/${String(saved.body['id'])}/enable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enabled.status).toBe(200);

    const response = await harness
      .request()
      .post('/api/admin/ai-models')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.example.com/v1' });
    expect(response.status).toBe(200);
    expect(listCalls.at(-1)?.apiKey).toBe('sk-platform');
  });
});
