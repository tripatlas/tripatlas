/**
 * AI 模型列表路由：权限、临时 Key 与已保存 Key 复用、地址校验。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createAiProviderClient } from '../src/modules/ai/providers.js';
import type { JsonRequestInput } from '../src/modules/ai/safeHttp.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

describe('AI 模型列表路由', () => {
  let harness: Harness;
  let userToken: string;
  let adminToken: string;
  let adminId: string;
  const listCalls: JsonRequestInput[] = [];

  const provider = createAiProviderClient({
    resolveTarget: async (baseUrl) => ({ url: new URL(baseUrl), addresses: [] }),
    requester: async (request) => {
      listCalls.push(request);
      return {
        status: 200,
        json: {
          data: [
            { id: 'model-b', name: 'Model B', think_efforts: { default_effort: 'medium' } },
            { id: 'model-a', name: 'Model A', default_reasoning_effort: 'unknown' },
          ],
        },
        bytes: 100,
      };
    },
  });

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

  it('未登录拒绝；登录用户可用表单临时 Key 查询模型及明确的默认档位', async () => {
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
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B', default_reasoning_effort: 'medium' },
    ]);
    expect(listCalls.at(-1)?.url.toString()).toBe('https://api.example.com/v1/models');
    expect(listCalls.at(-1)?.headers['Authorization']).toBe('Bearer sk-temp');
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
    expect(listCalls.at(-1)?.headers['Authorization']).toBe('Bearer sk-saved');

    const bad = await harness
      .request()
      .post('/api/me/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'http://127.0.0.1/v1', api_key: 'sk-x' });
    expect(bad.status).toBe(400);
  });

  it('平台模型列表仅超管可用，复用平台已保存 Key 并返回明确的默认档位', async () => {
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
    expect(response.body['models']).toEqual([
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B', default_reasoning_effort: 'medium' },
    ]);
    expect(listCalls.at(-1)?.headers['Authorization']).toBe('Bearer sk-platform');
  });
});
