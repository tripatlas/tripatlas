/**
 * AI 配置安全回归：复用已保存 Key 必须绑定原端点；模型目录在线刷新只走 http(s)、
 * 不跟随重定向并限制响应体积。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { Config } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { decryptScopedSecret } from '../src/lib/crypto.js';
import {
  AI_CATALOG_MAX_RESPONSE_BYTES,
  createAiCatalogService,
  type AiCatalogService,
} from '../src/modules/ai/catalogService.js';
import type { AiModelListConfig, AiProviderClient, AiRuntimeConfig } from '../src/modules/ai/providers.js';
import { createHarness, promoteToSuperAdmin, registerUser, testConfig, type Harness } from './helpers/harness.js';

interface ProviderCalls {
  test: AiRuntimeConfig[];
  list: AiModelListConfig[];
}

function createRecordingProvider(): { provider: AiProviderClient; calls: ProviderCalls } {
  const calls: ProviderCalls = { test: [], list: [] };
  const provider: AiProviderClient = {
    async testConnection(config) {
      calls.test.push(config);
      return { ok: true, code: null, message: '连接成功', latency_ms: 1 };
    },
    async generate() {
      return { text: '{}' };
    },
    async listModels(config) {
      calls.list.push(config);
      return [{ id: 'model-a', label: 'Model A' }];
    },
  };
  return { provider, calls };
}

describe('AI 配置保存的 Key 绑定端点', () => {
  let harness: Harness;
  let userToken: string;
  let userId: string;
  let adminToken: string;
  let calls: ProviderCalls;

  beforeAll(async () => {
    const recording = createRecordingProvider();
    calls = recording.calls;
    harness = await createHarness({ aiProvider: recording.provider });
    const user = await registerUser(harness, 'ai-sec-user@example.com', 'password-123', '安全测试用户');
    userToken = user.token;
    userId = user.userId;
    const admin = await registerUser(harness, 'ai-sec-admin@example.com', 'password-123', '安全测试管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('个人配置：config_id + 改 base_url / protocol / model 无新 Key 被拒，不调用外部服务', async () => {
    const created = await harness
      .request()
      .post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.secret.test/v1',
        model: 'model-a',
        api_key: 'sk-user-secret-0001',
      });
    expect(created.status).toBe(201);
    const configId = String(created.body['id']);
    const enabled = await harness
      .request()
      .post(`/api/me/ai-configs/${configId}/enable`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(enabled.status).toBe(200);

    const testBefore = calls.test.length;
    const listBefore = calls.list.length;

    for (const changed of [
      { protocol: 'openai_chat', base_url: 'https://attacker.test/v1', model: 'model-a' },
      { protocol: 'anthropic_messages', base_url: 'https://api.secret.test/v1', model: 'model-a' },
      { protocol: 'openai_chat', base_url: 'https://api.secret.test/v1', model: 'model-b' },
    ]) {
      const rejected = await harness
        .request()
        .post('/api/me/ai-config/test')
        .set('Authorization', `Bearer ${userToken}`)
        .send({ ...changed, config_id: configId });
      expect(rejected.status).toBe(400);
      expect(rejected.body['error']?.['code']).toBe('AI_KEY_MISSING');
    }
    // 未指定 config_id 时复用当前启用项同样不能带偏。
    const activeRejected = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://attacker.test/v1', model: 'model-a' });
    expect(activeRejected.status).toBe(400);
    expect(activeRejected.body['error']?.['code']).toBe('AI_KEY_MISSING');

    const modelsRejected = await harness
      .request()
      .post('/api/me/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://attacker.test/v1', config_id: configId });
    expect(modelsRejected.status).toBe(400);
    expect(modelsRejected.body['error']?.['code']).toBe('AI_KEY_MISSING');

    expect(calls.test).toHaveLength(testBefore);
    expect(calls.list).toHaveLength(listBefore);

    // 端点一致时复用已保存 Key，且发往保存的地址与模型。
    const tested = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.secret.test/v1',
        model: 'model-a',
        config_id: configId,
      });
    expect(tested.status).toBe(200);
    expect(tested.body['ok']).toBe(true);
    expect(calls.test.at(-1)).toMatchObject({
      protocol: 'openai_chat',
      baseUrl: 'https://api.secret.test/v1',
      model: 'model-a',
      apiKey: 'sk-user-secret-0001',
    });

    const listed = await harness
      .request()
      .post('/api/me/ai-models')
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.secret.test/v1', config_id: configId });
    expect(listed.status).toBe(200);
    expect(calls.list.at(-1)).toEqual({
      protocol: 'openai_chat',
      baseUrl: 'https://api.secret.test/v1',
      apiKey: 'sk-user-secret-0001',
    });

    // 用户显式输入新 Key 时允许测试新端点，且不会使用旧 Key。
    const temporary = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://attacker.test/v1',
        model: 'model-a',
        api_key: 'sk-temp-new-0002',
        config_id: configId,
      });
    expect(temporary.status).toBe(200);
    expect(calls.test.at(-1)).toMatchObject({
      baseUrl: 'https://attacker.test/v1',
      apiKey: 'sk-temp-new-0002',
    });
  });

  it('个人配置更新：改端点不填 Key 被拒；重新输入 Key 后旧密文被替换', async () => {
    const created = await harness
      .request()
      .post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.rotate.test/v1',
        model: 'model-a',
        api_key: 'sk-rotate-old-0001',
      });
    expect(created.status).toBe(201);
    const configId = String(created.body['id']);
    const before = await harness.db.query<{ base_url: string; api_key_ciphertext: string }>(
      'SELECT base_url, api_key_ciphertext FROM user_ai_configs WHERE id = ?',
      [configId],
    );

    const rejected = await harness
      .request()
      .put(`/api/me/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.rotate-new.test/v1', model: 'model-a' });
    expect(rejected.status).toBe(400);
    expect(rejected.body['error']?.['code']).toBe('AI_KEY_MISSING');
    const unchanged = await harness.db.query<{ base_url: string; api_key_ciphertext: string }>(
      'SELECT base_url, api_key_ciphertext FROM user_ai_configs WHERE id = ?',
      [configId],
    );
    expect(unchanged.rows[0]).toEqual(before.rows[0]);

    const rotated = await harness
      .request()
      .put(`/api/me/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.rotate-new.test/v1',
        model: 'model-a',
        api_key: 'sk-rotate-new-0002',
      });
    expect(rotated.status).toBe(200);
    const after = await harness.db.query<{ base_url: string; api_key_ciphertext: string }>(
      'SELECT base_url, api_key_ciphertext FROM user_ai_configs WHERE id = ?',
      [configId],
    );
    expect(after.rows[0]?.base_url).toBe('https://api.rotate-new.test/v1');
    expect(after.rows[0]?.api_key_ciphertext).not.toBe(before.rows[0]?.api_key_ciphertext);
    expect(
      decryptScopedSecret(
        String(after.rows[0]?.api_key_ciphertext ?? ''),
        harness.config.secretKey,
        `user_ai:${userId}:${configId}`,
      ),
    ).toBe('sk-rotate-new-0002');

    // 旧端点已不再匹配保存配置，未重新输入 Key 时拒绝。
    const oldEndpoint = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.rotate.test/v1',
        model: 'model-a',
        config_id: configId,
      });
    expect(oldEndpoint.status).toBe(400);

    const newEndpoint = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.rotate-new.test/v1',
        model: 'model-a',
        config_id: configId,
      });
    expect(newEndpoint.status).toBe(200);
    expect(calls.test.at(-1)?.apiKey).toBe('sk-rotate-new-0002');
    expect(calls.test.at(-1)?.baseUrl).toBe('https://api.rotate-new.test/v1');
  });

  it('平台配置：同样拒绝无新 Key 改端点，重新输入后替换旧密文', async () => {
    const created = await harness
      .request()
      .post('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.platform.test/v1',
        model: 'model-a',
        api_key: 'sk-platform-secret-0001',
      });
    expect(created.status).toBe(201);
    const configId = String(created.body['id']);
    const enabled = await harness
      .request()
      .post(`/api/admin/ai-configs/${configId}/enable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enabled.status).toBe(200);

    const before = await harness.db.query<{ base_url: string; api_key_ciphertext: string }>(
      'SELECT base_url, api_key_ciphertext FROM platform_ai_config WHERE id = ?',
      [configId],
    );
    const testBefore = calls.test.length;
    const listBefore = calls.list.length;

    const testRejected = await harness
      .request()
      .post('/api/admin/ai-config/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://attacker.test/v1',
        model: 'model-a',
        config_id: configId,
      });
    expect(testRejected.status).toBe(400);
    expect(testRejected.body['error']?.['code']).toBe('AI_KEY_MISSING');

    const modelsRejected = await harness
      .request()
      .post('/api/admin/ai-models')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://attacker.test/v1', config_id: configId });
    expect(modelsRejected.status).toBe(400);
    expect(modelsRejected.body['error']?.['code']).toBe('AI_KEY_MISSING');
    expect(calls.test).toHaveLength(testBefore);
    expect(calls.list).toHaveLength(listBefore);

    const activeRejected = await harness
      .request()
      .post('/api/admin/ai-config/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://attacker.test/v1', model: 'model-a' });
    expect(activeRejected.status).toBe(400);

    const updateRejected = await harness
      .request()
      .put(`/api/admin/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.platform-new.test/v1', model: 'model-a' });
    expect(updateRejected.status).toBe(400);
    expect(updateRejected.body['error']?.['code']).toBe('AI_KEY_MISSING');
    const unchanged = await harness.db.query<{ base_url: string; api_key_ciphertext: string }>(
      'SELECT base_url, api_key_ciphertext FROM platform_ai_config WHERE id = ?',
      [configId],
    );
    expect(unchanged.rows[0]).toEqual(before.rows[0]);

    const tested = await harness
      .request()
      .post('/api/admin/ai-config/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.platform.test/v1',
        model: 'model-a',
        config_id: configId,
      });
    expect(tested.status).toBe(200);
    expect(calls.test.at(-1)).toMatchObject({
      protocol: 'openai_chat',
      baseUrl: 'https://api.platform.test/v1',
      model: 'model-a',
      apiKey: 'sk-platform-secret-0001',
    });

    const rotated = await harness
      .request()
      .put(`/api/admin/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.platform-new.test/v1',
        model: 'model-a',
        api_key: 'sk-platform-secret-0002',
      });
    expect(rotated.status).toBe(200);
    const after = await harness.db.query<{ base_url: string; api_key_ciphertext: string }>(
      'SELECT base_url, api_key_ciphertext FROM platform_ai_config WHERE id = ?',
      [configId],
    );
    expect(after.rows[0]?.base_url).toBe('https://api.platform-new.test/v1');
    expect(after.rows[0]?.api_key_ciphertext).not.toBe(before.rows[0]?.api_key_ciphertext);
    expect(
      decryptScopedSecret(
        String(after.rows[0]?.api_key_ciphertext ?? ''),
        harness.config.secretKey,
        `platform_ai:${configId}`,
      ),
    ).toBe('sk-platform-secret-0002');

    const newEndpoint = await harness
      .request()
      .post('/api/admin/ai-models')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.platform-new.test/v1', config_id: configId });
    expect(newEndpoint.status).toBe(200);
    expect(calls.list.at(-1)).toEqual({
      protocol: 'openai_chat',
      baseUrl: 'https://api.platform-new.test/v1',
      apiKey: 'sk-platform-secret-0002',
    });
  });
});

describe('模型目录在线刷新的出站边界', () => {
  const logger = createLogger({ level: 'error', format: 'json' });
  const tempDirs: string[] = [];
  const services: AiCatalogService[] = [];
  const SAMPLE_CATALOG = {
    'custom-gw': {
      id: 'custom-gw',
      name: 'Custom Gateway',
      api: 'https://api.custom-gw.test/v1',
      models: { 'custom-model': { id: 'custom-model' } },
    },
  };

  function makeService(
    fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
    configOverrides: Partial<Config> = {},
  ): AiCatalogService {
    const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-catalog-sec-'));
    tempDirs.push(dir);
    const config: Config = { ...testConfig(dir), ...configOverrides };
    const service = createAiCatalogService({ config, logger, fetchImpl });
    services.push(service);
    return service;
  }

  afterEach(() => {
    for (const service of services.splice(0)) service.stopAutoRefresh();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('拒绝非 http(s) 目录源地址，不发起请求', async () => {
    let fetched = 0;
    const service = makeService(
      async () => {
        fetched += 1;
        return new Response(JSON.stringify(SAMPLE_CATALOG), { status: 200 });
      },
      { aiCatalogSourceUrl: 'data:application/json,%7B%7D' },
    );
    await expect(service.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'invalid_source' },
    });
    expect(fetched).toBe(0);
    expect(service.getView().meta.origin).toBe('bundled');
    expect(service.getView().meta.lastError).toContain('http(s)');
  });

  it('不跟随重定向（请求禁用自动重定向，3xx 响应被拒绝且目录不变）', async () => {
    const inits: RequestInit[] = [];
    const service = makeService(async (_input, init) => {
      inits.push(init ?? {});
      return new Response(null, { status: 302, headers: { location: 'https://evil.test/catalog.json' } });
    });
    await expect(service.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'redirect', status: 302 },
    });
    expect(inits).toHaveLength(1);
    expect(inits[0]?.redirect).toBe('manual');
    expect(service.getView().meta.origin).toBe('bundled');
    expect(service.getView().meta.lastError).toContain('重定向');
  });

  it('超过响应体积上限时拒绝并保留已有目录（声明长度与流式读取都限制）', async () => {
    const declared = makeService(
      async () =>
        new Response('{}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(AI_CATALOG_MAX_RESPONSE_BYTES + 1),
          },
        }),
    );
    await expect(declared.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'too_large' },
    });
    expect(declared.getView().meta.origin).toBe('bundled');
    expect(declared.getView().meta.lastError).toContain('上限');

    const encoder = new TextEncoder();
    const chunk = encoder.encode('x'.repeat(1024 * 1024));
    let chunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        if (chunks > Math.ceil(AI_CATALOG_MAX_RESPONSE_BYTES / chunk.byteLength) + 1) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const streamed = makeService(
      async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    await expect(streamed.refresh()).rejects.toMatchObject({
      status: 502,
      code: 'AI_CATALOG_REFRESH_FAILED',
      details: { reason: 'too_large' },
    });
    expect(streamed.getView().meta.origin).toBe('bundled');
    expect(streamed.getView().meta.lastError).toContain('上限');
  });

  it('正常响应仍可在限额内刷新并替换目录', async () => {
    const service = makeService(async () => new Response(JSON.stringify(SAMPLE_CATALOG), { status: 200 }));
    const view = await service.refresh();
    expect(view.meta.origin).toBe('remote');
    expect(view.meta.providers).toBe(1);
    expect(service.getView().meta.lastError).toBeNull();
  });
});
