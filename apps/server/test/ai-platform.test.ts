/**
 * 平台内 AI：个人 / 平台配置、连通测试、生成任务与首版草稿。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  flattenAiPrompt,
  type AiLayeredPrompt,
  type AiPromptInput,
  type AiProviderUsage,
} from '@tripatlas/core';

import type { AiProviderClient, AiRuntimeConfig } from '../src/modules/ai/providers.js';
import { decryptScopedSecret } from '../src/lib/crypto.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

/** 构造 N 天的合法行程输出（出发地杭州、目的地云岭，2 人）。 */
function tripForDays(days: number, title = 'AI 行程'): Record<string, unknown> {
  const places: Record<string, unknown> = {
    home: { name: '杭州', type: 'city', city: '杭州' },
    dest: { name: '云岭古城', type: 'area', city: '云岭' },
    park: {
      name: '云岭公园',
      type: 'spot',
      city: '云岭',
      ticket: { low: 50, high: 80, basis: 'per_person' },
      rating: { verdict: '值得去', duration: '2 小时', evidence: '核心景区' },
    },
    station: { name: '云岭站', type: 'station', city: '云岭' },
  };
  const dayList: Array<Record<string, unknown>> = [];
  for (let i = 0; i < days; i += 1) {
    const dayNo = i + 1;
    const isLast = dayNo === days;
    const steps: Array<Record<string, unknown>> = [];
    if (dayNo === 1) {
      steps.push({
        place: 'station',
        slot: 'morning',
        do: '高铁抵达云岭站',
        move: { mode: 'rail', how: '高铁 杭州→云岭', duration_min: 90, cost: { low: 100, high: 150, basis: 'per_person' } },
      });
      steps.push({
        place: 'dest',
        slot: 'afternoon',
        do: '进城入住',
        move: { mode: 'bus', how: '公交进城', duration_min: 25, cost: { low: 5, high: 10, basis: 'per_person' } },
      });
    } else {
      steps.push({
        place: 'park',
        slot: 'morning',
        do: '游览云岭公园',
        move: { mode: 'walk', how: '步行前往', duration_min: 15 },
      });
      steps.push({
        place: 'park',
        slot: 'afternoon',
        do: '游览',
        move: { mode: 'walk', how: '园内步行', duration_min: 5 },
      });
    }
    if (dayNo === 1) {
      steps.push({ place: 'park', slot: 'evening', do: '傍晚散步', move: { mode: 'walk', how: '步行', duration_min: 10 } });
    }
    if (isLast) {
      steps.push({
        place: 'station',
        slot: 'afternoon',
        do: '返回云岭站',
        move: { mode: 'taxi', how: '打车到站', duration_min: 20, cost: { low: 20, high: 30, basis: 'per_group' } },
      });
      steps.push({
        place: 'home',
        slot: 'evening',
        do: '高铁返回杭州',
        move: { mode: 'rail', how: '高铁 云岭→杭州', duration_min: 90, cost: { low: 100, high: 150, basis: 'per_person' } },
      });
    }
    steps.forEach((step, index) => {
      step['id'] = `d${dayNo}-${index + 1}`;
    });
    dayList.push({
      title: `D${dayNo} 云岭`,
      steps,
      meals: {
        lunch: { text: '当地简餐', cost: { low: 30, high: 50, basis: 'per_person' } },
        dinner: { text: '当地晚餐', cost: { low: 40, high: 70, basis: 'per_person' } },
      },
      ...(isLast
        ? {}
        : { night: { area: 'dest', cost: { low: 200, high: 300, basis: 'per_group' }, reason: '住古城方便游览' } }),
    });
  }
  return {
    v: 1,
    title,
    summary: ['住古城一晚', '高铁往返'],
    places,
    days: dayList,
    reminders: [{ category: '订票时机', text: '高铁票提前购买' }],
    extras: [],
  };
}

interface FakeProvider extends AiProviderClient {
  generateCalls: Array<{
    config: AiRuntimeConfig;
    prompt: AiPromptInput;
    text: string;
    options?: Parameters<AiProviderClient['generate']>[2];
  }>;
  testCalls: AiRuntimeConfig[];
  setResponder: (
    fn: (config: AiRuntimeConfig, prompt: AiPromptInput) => Promise<FakeReply> | FakeReply,
  ) => void;
  setTestResult: (ok: boolean) => void;
}

type FakeReply = string | { text: string; usage?: AiProviderUsage; truncated?: boolean };

/** 可编程的供应商替身：不访问公网。 */
function createFakeProvider(): FakeProvider {
  let responder: (config: AiRuntimeConfig, prompt: AiPromptInput) => Promise<FakeReply> | FakeReply =
    () => JSON.stringify({ trip: tripForDays(2) });
  let testOk = true;
  const fake: FakeProvider = {
    generateCalls: [],
    testCalls: [],
    setResponder(fn) {
      responder = fn;
    },
    setTestResult(ok) {
      testOk = ok;
    },
    async testConnection(config) {
      fake.testCalls.push(config);
      return testOk
        ? { ok: true, code: null, message: '连接成功', latency_ms: 3 }
        : { ok: false, code: 'AI_AUTH_FAILED', message: 'AI 服务鉴权失败，请检查 API Key', latency_ms: 3 };
    },
    async generate(config, prompt, options) {
      fake.generateCalls.push({ config, prompt, text: flattenAiPrompt(prompt), options });
      const reply = await responder(config, prompt);
      return typeof reply === 'string' ? { text: reply } : reply;
    },
    async listModels() {
      return [];
    },
  };
  return fake;
}

/** 轮询等待任务结束。 */
async function waitForJob(
  harness: Harness,
  token: string,
  jobId: string,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  for (;;) {
    const response = await harness
      .request()
      .get(`/api/ai-generations/${jobId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(200);
    const status = String(response.body['status']);
    if (['succeeded', 'failed', 'cancelled'].includes(status)) return response.body as Record<string, unknown>;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`任务超时未结束：${status}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('平台内 AI', () => {
  const fake = createFakeProvider();
  let harness: Harness;
  let ownerToken: string;
  let otherToken: string;
  let adminToken: string;
  let participantToken: string;
  let planId: string;
  let ownerUserId: string;

  beforeAll(async () => {
    harness = await createHarness({ aiProvider: fake });
    const owner = await registerUser(harness, 'ai-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
    const other = await registerUser(harness, 'ai-other@example.com', 'password-123', '其他用户');
    otherToken = other.token;
    const admin = await registerUser(harness, 'ai-admin@example.com', 'password-123', '管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);
    const participant = await registerUser(harness, 'ai-part@example.com', 'password-123', '同行');
    participantToken = participant.token;

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'AI 规划测试',
        origin: '杭州',
        destinations: ['云岭'],
        headcount: 2,
        start_date: '2031-05-01',
        end_date: '2031-05-02',
        budget_low_cents: 200000,
        budget_high_cents: 400000,
        notes: '想看日出',
      });
    expect(created.status).toBe(201);
    planId = String(created.body['id']);

    const members = await harness
      .request()
      .get(`/api/plans/${planId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const invite = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    if (invite.status === 201 && invite.body['token']) {
      await harness
        .request()
        .post(`/api/invitations/${String(invite.body['token'])}/accept`)
        .set('Authorization', `Bearer ${participantToken}`)
        .send({});
    }
    expect(Array.isArray(members.body)).toBe(true);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('个人配置：未知网关可手动选 high，Key 只写不读并加密落库', async () => {
    const custom = { protocol: 'openai_chat', base_url: 'https://api.example.com/v1', model: 'vendor/private-model' };
    const initial = await harness
      .request()
      .get('/api/me/ai-configs')
      .set('Authorization', `Bearer ${otherToken}`);
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual([]);
    expect(JSON.stringify(initial.body)).not.toContain('api_key_ciphertext');

    const saved = await harness
      .request()
      .post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({
        ...custom,
        base_url: `${custom.base_url}/`,
        api_key: 'sk-very-secret-987654',
        reasoning_effort: 'high',
      });
    expect(saved.status).toBe(201);
    const configId = String(saved.body['id']);
    expect(saved.body['configured']).toBe(true);
    expect(saved.body['base_url']).toBe('https://api.example.com/v1');
    expect(saved.body['model']).toBe('vendor/private-model');
    expect(saved.body['reasoning_effort']).toBe('high');
    expect(saved.body['has_key']).toBe(true);
    expect(saved.body['key_hint']).toBe('••••7654');
    expect(JSON.stringify(saved.body)).not.toContain('sk-very-secret-987654');

    const enabled = await harness
      .request()
      .post(`/api/me/ai-configs/${configId}/enable`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(enabled.status).toBe(200);
    expect(enabled.body['enabled']).toBe(true);

    const { rows } = await harness.db.query<{ user_id: string; api_key_ciphertext: string }>(
      'SELECT user_id, api_key_ciphertext FROM user_ai_configs',
    );
    const row = rows.find((item) => item.api_key_ciphertext.length > 0);
    expect(row?.api_key_ciphertext).toBeTruthy();
    expect(row?.api_key_ciphertext).not.toContain('sk-very-secret');
    expect(row?.user_id).not.toBe(ownerUserId);

    // 不填 Key 保存其它字段：端点不变时旧 Key 保留。
    const updated = await harness
      .request()
      .put(`/api/me/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...custom, name: '改名配置' });
    expect(updated.status).toBe(200);
    expect(updated.body['key_hint']).toBe('••••7654');
    expect(updated.body['name']).toBe('改名配置');
    expect(updated.body['reasoning_effort']).toBe('high');

    const tested = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${otherToken}`)
      .send(custom);
    expect(tested.status).toBe(200);
    expect(tested.body['ok']).toBe(true);
    expect(fake.testCalls.at(-1)?.apiKey).toBe('sk-very-secret-987654');
    expect(fake.testCalls.at(-1)?.baseUrl).toBe('https://api.example.com/v1');

    fake.setTestResult(false);
    const failedTest = await harness
      .request()
      .post('/api/me/ai-config/test')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({
        protocol: 'anthropic_messages',
        base_url: 'https://api.anthropic.com/v1',
        model: 'claude-test',
        api_key: 'bad-key-00000000',
      });
    expect(failedTest.status).toBe(200);
    expect(failedTest.body['ok']).toBe(false);
    expect(failedTest.body['code']).toBe('AI_AUTH_FAILED');
    fake.setTestResult(true);

    const cleared = await harness
      .request()
      .delete(`/api/me/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(cleared.status).toBe(204);
  });

  it.each([
    ['anthropic_messages', 'https://api.anthropic.com/v1', 'claude-opus-4-6', 'max', 'minimal'],
    ['gemini_generate', 'https://generativelanguage.googleapis.com/v1beta', 'gemini-3-flash-preview', 'minimal', 'none'],
    ['anthropic_messages', 'https://gateway.example.com/v1', 'private-model', 'max', 'minimal'],
    ['gemini_generate', 'https://gateway.example.com/v1beta', 'private-model', 'minimal', 'max'],
  ])('%s 原生档位可保存，拒绝不适用的选项并保留原配置', async (protocol, base_url, model, effort, invalid) => {
    const config = { protocol, base_url, model };
    const saved = await harness.request().post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...config, api_key: 'test-native-configuration', reasoning_effort: effort });
    expect(saved.status).toBe(201);
    const id = saved.body['id'];
    const rejected = await harness.request().put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...config, reasoning_effort: invalid });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.details).toEqual({ field: 'reasoning_effort' });
    const list = await harness.request().get('/api/me/ai-configs').set('Authorization', `Bearer ${otherToken}`);
    expect(list.body).toContainEqual(expect.objectContaining({ id, model, reasoning_effort: effort }));
  });

  it('思考强度按模型目录校验：支持 max/xhigh、拒绝不支持档位、读取不静默降级', async () => {
    const goDeepseek = {
      protocol: 'openai_chat',
      base_url: 'https://opencode.ai/inference/go/openai/v1',
      model: 'deepseek-v4.1-flash',
    };
    const saved = await harness
      .request()
      .post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...goDeepseek, api_key: 'sk-reasoning-12345678', reasoning_effort: 'max' });
    expect(saved.status).toBe(201);
    const id = String(saved.body['id']);
    expect(saved.body['reasoning_effort']).toBe('max');

    const xhigh = await harness
      .request()
      .put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-6-sol',
        api_key: 'sk-reasoning-12345678',
        reasoning_effort: 'xhigh',
      });
    expect(xhigh.status).toBe(200);
    expect(xhigh.body['reasoning_effort']).toBe('xhigh');

    const rejected = await harness
      .request()
      .put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...goDeepseek, api_key: 'sk-reasoning-12345678', reasoning_effort: 'none' });
    expect(rejected.status).toBe(400);
    expect(rejected.body['error']?.['code']).toBe('AI_CONFIG_INVALID');
    expect(rejected.body['error']?.['details']).toEqual({ field: 'reasoning_effort' });

    // 省略思考强度时沿用已保存值；已保存档位不被新模型支持时同样拒绝，不静默降级。
    const omittedRejected = await harness
      .request()
      .put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...goDeepseek, api_key: 'sk-reasoning-12345678' });
    expect(omittedRejected.status).toBe(400);
    expect(omittedRejected.body['error']?.['code']).toBe('AI_CONFIG_INVALID');

    const maxUpdate = await harness
      .request()
      .put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...goDeepseek, api_key: 'sk-reasoning-12345678', reasoning_effort: 'max' });
    expect(maxUpdate.status).toBe(200);
    expect(maxUpdate.body['reasoning_effort']).toBe('max');

    const unknownModelOnKnownProvider = await harness
      .request()
      .put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({
        ...goDeepseek,
        model: 'vendor/private-model',
        api_key: 'sk-reasoning-12345678',
        reasoning_effort: 'high',
      });
    expect(unknownModelOnKnownProvider.status).toBe(400);
    expect(unknownModelOnKnownProvider.body['error']?.['code']).toBe('AI_CONFIG_INVALID');
    expect(unknownModelOnKnownProvider.body['error']?.['details']).toEqual({ field: 'reasoning_effort' });

    const invalidSyntax = await harness
      .request()
      .put(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ ...goDeepseek, api_key: 'sk-reasoning-12345678', reasoning_effort: 'bogus value' });
    expect(invalidSyntax.status).toBe(400);

    // 直接写入模型目录不支持的旧档位：读取原样返回，不在读取时静默重置。
    await harness.db.exec("UPDATE user_ai_configs SET reasoning_effort = 'none' WHERE id = ?", [id]);
    const listed = await harness
      .request()
      .get('/api/me/ai-configs')
      .set('Authorization', `Bearer ${otherToken}`);
    expect(listed.status).toBe(200);
    const stored = (listed.body as Array<Record<string, unknown>>).find((item) => item['id'] === id);
    expect(stored?.['reasoning_effort']).toBe('none');
    expect(stored?.['model']).toBe('deepseek-v4.1-flash');

    const cleared = await harness
      .request()
      .delete(`/api/me/ai-configs/${id}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(cleared.status).toBe(204);
  });

  it('保存时拒绝非 HTTPS 与内网地址；加密作用域不可跨行解密', async () => {
    for (const baseUrl of [
      'http://api.example.com/v1',
      'https://127.0.0.1/v1',
      'https://10.0.0.8/v1',
      'https://localhost/v1',
      'https://[::1]/v1',
    ]) {
      const response = await harness
        .request()
        .post('/api/me/ai-configs')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ protocol: 'openai_chat', base_url: baseUrl, model: 'm', api_key: 'sk-12345678' });
      expect([400, 422]).toContain(response.status);
      expect(String(response.body['error']?.['code'] ?? '')).toMatch(/AI_/);
    }
    const ok = await harness
      .request()
      .post('/api/me/ai-configs')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ protocol: 'openai_chat', base_url: 'https://api.example.com/v1', model: 'gpt-test', api_key: 'sk-owner-12345678' });
    expect(ok.status).toBe(201);
    const enabled = await harness
      .request()
      .post(`/api/me/ai-configs/${String(ok.body['id'])}/enable`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(enabled.status).toBe(200);
    const { rows } = await harness.db.query<{ id: string; api_key_ciphertext: string }>(
      'SELECT id, api_key_ciphertext FROM user_ai_configs WHERE user_id = ?',
      [ownerUserId],
    );
    const cipher = String(rows[0]?.api_key_ciphertext ?? '');
    expect(decryptScopedSecret(cipher, harness.config.secretKey, `user_ai:${ownerUserId}:${rows[0]?.id}`)).toBe('sk-owner-12345678');
    expect(decryptScopedSecret(cipher, harness.config.secretKey, 'user_ai:someone-else')).toBeNull();
  });

  it('平台全局配置仅超管可管理，Key 不进响应与审计', async () => {
    const denied = await harness
      .request()
      .get('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(denied.status).toBe(403);

    const initial = await harness
      .request()
      .get('/api/admin/ai-settings')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(initial.status).toBe(200);
    expect(initial.body['daily_limit']).toBe(10);
    expect(initial.body['max_concurrency']).toBe(1);

    const settings = await harness
      .request()
      .put('/api/admin/ai-settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ daily_limit: 2, max_concurrency: 1, geocode_during_generation: false });
    expect(settings.status).toBe(200);
    expect(settings.body['daily_limit']).toBe(2);

    const saved = await harness
      .request()
      .post('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'gemini_generate',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-test',
        api_key: 'platform-secret-key-1234',
      });
    expect(saved.status).toBe(201);
    expect(saved.body['enabled']).toBe(false);
    expect(saved.body['has_key']).toBe(true);
    expect(JSON.stringify(saved.body)).not.toContain('platform-secret-key-1234');
    const profileId = String(saved.body['id']);
    expect(profileId).toBeTruthy();
    const listed = await harness
      .request()
      .get('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listed.status).toBe(200);
    expect((listed.body as Array<{ id: string }>).some((item) => item.id === profileId)).toBe(true);

    const tested = await harness
      .request()
      .post('/api/admin/ai-config/test')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'gemini_generate',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-test',
        config_id: profileId,
      });
    expect(tested.status).toBe(200);
    expect(tested.body['ok']).toBe(true);

    const { rows: audits } = await harness.db.query<{ action: string; after_snapshot: string | null }>(
      "SELECT action, after_snapshot FROM audit_log WHERE action LIKE 'platform.ai_config.%'",
    );
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain('platform-secret-key-1234');
  });

  it('平台关闭时不提供平台来源，也不会静默回退到个人配置', async () => {
    // owner 有个人配置，但显式选平台来源且全局关闭 → 必须拒绝。
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'platform', client_mutation_id: 'no-fallback-1' });
    expect(response.status).toBe(409);
    expect(response.body['error']?.['code']).toBe('AI_NOT_CONFIGURED');

    const options = await harness
      .request()
      .get(`/api/plans/${planId}/ai-options`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(options.status).toBe(200);
    expect(options.body['personal_configured']).toBe(true);
    expect(options.body['platform_available']).toBe(false);
    expect(options.body['default_source']).toBe('personal');
    expect(options.body['can_generate']).toBe(true);
  });

  it('只有 itinerary:write 能发起生成；固定（不存在的）邀请成员为参与角色时被拒', async () => {
    // 未加入计划的其他用户：连选项都读不到。
    const nonMember = await harness
      .request()
      .get(`/api/plans/${planId}/ai-options`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(nonMember.status).toBe(403);

    const submit = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ source: 'personal', client_mutation_id: 'participant-1' });
    // 参与角色不在计划内则 403；若邀请未成功（缺少必填字段）同样被拒。
    expect(submit.status).toBe(403);
  });

  it('个人生成：幂等提交、只落草稿，采纳后才产生首版 v1', async () => {
    fake.setResponder(() => JSON.stringify({ trip: tripForDays(2, '云岭两日') }));
    fake.generateCalls.length = 0;
    const beforeItinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(beforeItinerary.body['versions']).toHaveLength(0);

    const submitted = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        source: 'personal',
        extra_requirements: '节奏慢一点，多安排当地美食',
        client_mutation_id: 'owner-gen-1',
      });
    expect(submitted.status).toBe(202);
    const job = await waitForJob(harness, ownerToken, String(submitted.body['id']));
    expect(job['status']).toBe('succeeded');
    expect(job['source']).toBe('personal');
    expect(job['draft_id']).toBeTruthy();

    // 同幂等键重复提交 → 返回同一任务，不再次调用模型。
    const duplicate = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', extra_requirements: '不同内容', client_mutation_id: 'owner-gen-1' });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body['id']).toBe(submitted.body['id']);
    expect(fake.generateCalls).toHaveLength(1);

    const prompt = fake.generateCalls[0]!.text;
    expect(prompt).toContain('AI 规划测试');
    expect(prompt).toContain('节奏慢一点，多安排当地美食');
    expect(prompt).not.toContain('ai-owner@example.com');
    expect(prompt).not.toContain('sk-owner-12345678');
    // 发到模型的是计划资料，不是账目字段。
    expect(prompt).not.toContain('expenses');

    // 生成成功但不进版本列表。
    const itinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(itinerary.body['versions']).toHaveLength(0);

    const draftRes = await harness
      .request()
      .get(`/api/drafts/${String(job['draft_id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(draftRes.status).toBe(200);
    expect(draftRes.body['status']).toBe('pending');
    expect(draftRes.body['base_version_id']).toBeNull();
    expect(Number(draftRes.body['base_version_no'])).toBe(0);
    expect(draftRes.body['source_channel']).toBe('platform_ai');
    // 首版草稿没有改前版本，不生成对比。
    expect(draftRes.body['diff']).toBeNull();
    expect(draftRes.body['conflict_diff']).toBeNull();

    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(job['draft_id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    expect(adopted.body['version']['version_no']).toBe(1);
    expect(adopted.body['version']['source']).toBe('ai');
    expect(String(adopted.body['version']['note'])).toContain('首版');

    const after = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(after.body['versions']).toHaveLength(1);
    expect(after.body['versions'][0]['version_no']).toBe(1);
  });

  it('分层提示词与追加式校验重试：稳定前缀不变，重试复用缓存并记录命中率', async () => {
    fake.generateCalls.length = 0;
    let call = 0;
    const badOutput = JSON.stringify({ trip: tripForDays(3) });
    const goodOutput = JSON.stringify({ trip: tripForDays(2, '修复后') });
    fake.setResponder(() => {
      call += 1;
      if (call === 1) {
        return {
          text: badOutput,
          usage: {
            promptTokens: 4000,
            completionTokens: 500,
            totalTokens: 4500,
            cachedTokens: 0,
            cacheWriteTokens: 4000,
          },
        };
      }
      return {
        text: goodOutput,
        usage: {
          promptTokens: 4500,
          completionTokens: 500,
          totalTokens: 5000,
          cachedTokens: 4000,
        },
      };
    });
    const submitted = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        source: 'personal',
        extra_requirements: '节奏慢一点',
        client_mutation_id: 'owner-gen-repair',
      });
    expect(submitted.status).toBe(202);
    const job = await waitForJob(harness, ownerToken, String(submitted.body['id']));
    expect(job['status']).toBe('succeeded');
    expect(fake.generateCalls).toHaveLength(2);

    const first = fake.generateCalls[0]!.prompt as AiLayeredPrompt;
    const second = fake.generateCalls[1]!.prompt as AiLayeredPrompt;
    expect(first.system).toContain('【硬规则】');
    expect(first.system).toContain('【输出结构】');
    expect(first.system).not.toContain('AI 规划测试');
    expect(first.system).not.toContain('节奏慢一点');
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]?.role).toBe('user');
    expect(first.messages[0]?.content).toContain('【旅行需求】');
    expect(first.messages[0]?.content).toContain('AI 规划测试');
    expect(first.messages[0]?.content).toContain('补充要求：节奏慢一点');

    // 校验重试只追加 assistant 上次输出与 user 校验问题，system 与首条 user 保持字节一致。
    expect(second.system).toBe(first.system);
    expect(second.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(second.messages[0]?.content).toBe(first.messages[0]?.content);
    expect(second.messages[1]?.content).toBe(badOutput);
    expect(second.messages[2]?.content).toContain('【校验未通过的问题（逐条修正）】');
    expect(second.messages[2]?.content).toContain('天数');

    const usage = job['usage'] as Record<string, unknown>;
    expect(usage['calls']).toBe(2);
    expect(usage['prompt_tokens']).toBe(8500);
    expect(usage['cached_tokens']).toBe(4000);
    expect(usage['cache_write_tokens']).toBe(4000);
    expect(usage['cache_hit_rate']).toBe(0.4706);
    const attempts = job['attempts'] as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(2);
    expect((attempts[0]?.['usage'] as Record<string, unknown>)['cacheWriteTokens']).toBe(4000);
    expect((attempts[1]?.['usage'] as Record<string, unknown>)['cachedTokens']).toBe(4000);
  });

  it('自动档输出被长度截断时追加输出预算重试并成功', async () => {
    fake.generateCalls.length = 0;
    let call = 0;
    const goodOutput = JSON.stringify({ trip: tripForDays(2, '截断重试') });
    fake.setResponder(() => {
      call += 1;
      if (call === 1) {
        return {
          text: '{"v":1,"title":"截断',
          truncated: true,
          usage: {
            promptTokens: 3000,
            completionTokens: 32768,
            totalTokens: 35768,
            cachedTokens: 2900,
          },
        };
      }
      return goodOutput;
    });
    const submitted = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', client_mutation_id: 'owner-gen-truncated' });
    expect(submitted.status).toBe(202);
    const job = await waitForJob(harness, ownerToken, String(submitted.body['id']));
    expect(job['status']).toBe('succeeded');
    expect(call).toBe(2);
    expect(fake.generateCalls).toHaveLength(2);
    // 未指定手动档位：跟随供应商默认，自动预算按默认档位预留。
    expect(fake.generateCalls[0]?.options?.reasoningEffort).toBe('provider_default');
    expect(fake.generateCalls[0]?.options?.maxTokens).toBe(40960);
    expect(fake.generateCalls[1]?.options?.maxTokens).toBe(57344);
    const attempts = job['attempts'] as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.['failure_kind']).toBe('truncated');
    expect(attempts[1]?.['ok']).toBe(true);
    expect(job['draft_id']).toBeTruthy();
  });

  it('输出非法 / 天数不符：任务失败且不产生草稿', async () => {
    const before = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=all`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const beforeCount = (before.body as unknown[]).length;

    fake.setResponder(() => '这不是 JSON');
    const submitted = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', client_mutation_id: 'owner-gen-bad-json' });
    expect(submitted.status).toBe(202);
    const failed = await waitForJob(harness, ownerToken, String(submitted.body['id']));
    expect(failed['status']).toBe('failed');
    expect(failed['error_code']).toBe('AI_OUTPUT_INVALID');
    expect(failed['draft_id']).toBeNull();

    fake.setResponder(() => JSON.stringify({ trip: tripForDays(3) }));
    const wrongDays = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', client_mutation_id: 'owner-gen-wrong-days' });
    expect(wrongDays.status).toBe(202);
    const failed2 = await waitForJob(harness, ownerToken, String(wrongDays.body['id']));
    expect(failed2['status']).toBe('failed');
    expect(failed2['error_code']).toBe('AI_OUTPUT_INVALID');
    expect(String(failed2['error_message'])).toContain('天数');

    const after = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=all`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((after.body as unknown[]).length).toBe(beforeCount);
  });

  it('平台全局开启：所有 itinerary:write 用户可用，受每人每日上限约束；清空后不受理', async () => {
    const created = await harness
      .request()
      .post('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.example.com/v1',
        model: 'gpt-5.2',
        api_key: 'platform-secret-key-1234',
        reasoning_effort: 'high',
      });
    expect(created.status).toBe(201);
    const configId = String(created.body['id']);
    expect(created.body).toMatchObject({ model: 'gpt-5.2', reasoning_effort: 'high' });
    const configs = await harness
      .request()
      .get('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(configs.status).toBe(200);
    expect(configs.body).toContainEqual(
      expect.objectContaining({ id: configId, model: 'gpt-5.2', reasoning_effort: 'high' }),
    );
    const enabled = await harness
      .request()
      .post(`/api/admin/ai-configs/${configId}/enable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enabled.status).toBe(200);
    expect(enabled.body['enabled']).toBe(true);
    const settings = await harness
      .request()
      .put('/api/admin/ai-settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ daily_limit: 1, max_concurrency: 1, geocode_during_generation: false });
    expect(settings.status).toBe(200);

    fake.setResponder(() => JSON.stringify({ trip: tripForDays(2, '平台生成') }));
    const first = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'platform', client_mutation_id: 'platform-1' });
    expect(first.status).toBe(202);
    const done = await waitForJob(harness, ownerToken, String(first.body['id']));
    expect(done['status']).toBe('succeeded');
    expect(fake.generateCalls.at(-1)?.config.apiKey).toBe('platform-secret-key-1234');
    expect(fake.generateCalls.at(-1)).toMatchObject({
      config: { baseUrl: 'https://api.example.com/v1', model: 'gpt-5.2' },
      options: { reasoningEffort: 'high', maxTokens: 40960 },
    });

    const second = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'platform', client_mutation_id: 'platform-2' });
    expect(second.status).toBe(429);
    expect(second.body['error']?.['code']).toBe('AI_QUOTA_EXCEEDED');

    const options = await harness
      .request()
      .get(`/api/plans/${planId}/ai-options`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(options.body['platform_available']).toBe(true);
    expect(options.body['platform_remaining']).toBe(0);
    // 两个来源都可用时仍默认个人来源。
    expect(options.body['default_source']).toBe('personal');

    const cleared = await harness
      .request()
      .delete(`/api/admin/ai-configs/${configId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(cleared.status).toBe(204);
    const optionsAfter = await harness
      .request()
      .get(`/api/plans/${planId}/ai-options`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(optionsAfter.body['platform_available']).toBe(false);
  });

  it('任务仅发起人可读取与取消；取消后的结果不产生草稿', async () => {
    fake.setResponder(
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve(JSON.stringify({ trip: tripForDays(2, '被取消') })), 80);
        }),
    );
    const submitted = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', client_mutation_id: 'owner-gen-cancel' });
    expect(submitted.status).toBe(202);
    const jobId = String(submitted.body['id']);

    const active = await harness
      .request()
      .get(`/api/plans/${planId}/ai-generations/active`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(active.status).toBe(200);
    expect((active.body['job'] as { id?: string } | null)?.id).toBe(jobId);
    const foreignActive = await harness
      .request()
      .get(`/api/plans/${planId}/ai-generations/active`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect([403, 404]).toContain(foreignActive.status);

    const intruder = await harness
      .request()
      .get(`/api/ai-generations/${jobId}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(intruder.status).toBe(404);

    const cancel = await harness
      .request()
      .post(`/api/ai-generations/${jobId}/cancel`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(cancel.status).toBe(200);
    expect(cancel.body['status']).toBe('cancelled');
    await new Promise((resolve) => setTimeout(resolve, 150));
    const final = await harness
      .request()
      .get(`/api/ai-generations/${jobId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(final.body['status']).toBe('cancelled');
    expect(final.body['draft_id']).toBeNull();
    const activeAfter = await harness
      .request()
      .get(`/api/plans/${planId}/ai-generations/active`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(activeAfter.status).toBe(200);
    expect(activeAfter.body['job']).toBeNull();

    // Fake provider 不感知 signal：执行器在落草稿前必须检查取消状态并丢弃结果。
    const drafts = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=all`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const cancelledDraft = (drafts.body as Array<{ payload?: { title?: string } }>).find(
      (item) => item.payload?.title === '被取消',
    );
    expect(cancelledDraft).toBeUndefined();
  });

  it('并发提交平台生成时每日配额不会被突破', async () => {
    const fresh = await registerUser(harness, 'ai-race@example.com', 'password-123', '并发用户');
    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${fresh.token}`)
      .send({
        name: '并发配额测试',
        origin: '杭州',
        destinations: ['云岭'],
        headcount: 2,
        start_date: '2031-05-01',
        end_date: '2031-05-02',
      });
    expect(created.status).toBe(201);
    const racePlanId = String(created.body['id']);
    const createdConfig = await harness
      .request()
      .post('/api/admin/ai-configs')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.example.com/v1',
        model: 'platform-model',
        api_key: 'platform-secret-key-1234',
      });
    expect(createdConfig.status).toBe(201);
    const raceConfigId = String(createdConfig.body['id']);
    const enabledConfig = await harness
      .request()
      .post(`/api/admin/ai-configs/${raceConfigId}/enable`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(enabledConfig.status).toBe(200);
    const raceSettings = await harness
      .request()
      .put('/api/admin/ai-settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ daily_limit: 2, max_concurrency: 2, geocode_during_generation: false });
    expect(raceSettings.status).toBe(200);
    fake.setResponder(
      () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve(JSON.stringify({ trip: tripForDays(2, '并发') })), 30);
        }),
    );

    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        harness
          .request()
          .post(`/api/plans/${racePlanId}/ai-generations`)
          .set('Authorization', `Bearer ${fresh.token}`)
          .send({ source: 'platform', client_mutation_id: `race-${index}` }),
      ),
    );
    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses.filter((status) => status === 202)).toHaveLength(2);
    expect(statuses.filter((status) => status === 429)).toHaveLength(4);

    await harness
      .request()
      .delete(`/api/admin/ai-configs/${raceConfigId}`)
      .set('Authorization', `Bearer ${adminToken}`);
  });

  it('基于当前行程局部补丁改写：只发相关切片并要求补丁，草稿衔接版本冲突检测', async () => {
    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'AI 改写测试',
        origin: '杭州',
        destinations: ['云岭'],
        headcount: 2,
        start_date: '2031-05-01',
        end_date: '2031-05-02',
      });
    expect(created.status).toBe(201);
    const editPlanId = String(created.body['id']);
    // 先生成一版行程并采纳为基准版本 v1
    fake.setResponder(() => JSON.stringify(tripForDays(2, '原始行程')));
    const genSubmit = await harness
      .request()
      .post(`/api/plans/${editPlanId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', client_mutation_id: 'owner-edit-base' });
    expect(genSubmit.status).toBe(202);
    const genJob = await waitForJob(harness, ownerToken, String(genSubmit.body['id']));
    expect(genJob['status']).toBe('succeeded');
    const adoptedBase = await harness
      .request()
      .post(`/api/drafts/${String(genJob['draft_id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adoptedBase.status).toBe(201);
    const baseVersionId = String(adoptedBase.body['version']['id']);

    // AI 编辑只回补丁（一组 TripOp），不再回吐整份行程。
    fake.setResponder(() =>
      JSON.stringify({
        reply: '第二天下午改为洱海骑行',
        ops: [{ op: 'setStepDo', step_id: 'd2-2', do: '洱海骑行' }],
      }),
    );
    fake.generateCalls.length = 0;

    const submitted = await harness
      .request()
      .post(`/api/plans/${editPlanId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        source: 'personal',
        mode: 'edit',
        base_version_id: baseVersionId,
        extra_requirements: '第二天下午改成洱海骑行',
        client_mutation_id: 'owner-edit-1',
      });
    expect(submitted.status).toBe(202);
    const job = await waitForJob(harness, ownerToken, String(submitted.body['id']));
    expect(job['status']).toBe('succeeded');
    expect(job['draft_id']).toBeTruthy();

    const prompt = fake.generateCalls.at(-1)!.text;
    // 只发相关切片：带基准版本号、第 2 天的步骤与涉及地点，不含无关第 1 天正文。
    expect(prompt).toContain('相关切片');
    expect(prompt).toContain('"version_no":1');
    expect(prompt).toContain('d2-2');
    expect(prompt).toContain('云岭公园');
    expect(prompt).toContain('第二天下午改成洱海骑行');
    expect(prompt).not.toContain('D1 云岭');
    expect(prompt).not.toContain('expenses');
    expect(fake.generateCalls).toHaveLength(1);

    // 编辑提示词同样分层：稳定补丁规则在 system，计划资料/切片/修改要求在 user。
    const editPrompt = fake.generateCalls.at(-1)!.prompt as AiLayeredPrompt;
    expect(editPrompt.system).toContain('addReminder');
    expect(editPrompt.system).not.toContain('AI 改写测试');
    expect(editPrompt.system).not.toContain('第二天下午改成洱海骑行');
    expect(editPrompt.messages).toHaveLength(1);
    expect(editPrompt.messages[0]?.content).toContain('【相关切片');
    expect(editPrompt.messages[0]?.content).toContain('第二天下午改成洱海骑行');

    const draft = await harness
      .request()
      .get(`/api/drafts/${String(job['draft_id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(draft.status).toBe(200);
    expect(draft.body['base_version_id']).toBe(baseVersionId);
    expect(Number(draft.body['base_version_no'])).toBe(1);
    expect(draft.body['source_channel']).toBe('platform_ai');
    expect(draft.body['diff']['changed_day_nos']).toEqual([2]);
    const afternoonLine = (draft.body['diff']['days'][1]['lines'] as Array<Record<string, unknown>>).find(
      (line) => line['label'] === '下午' && line['kind'] === 'value',
    );
    expect(String(afternoonLine?.['after'] ?? '')).toContain('洱海骑行');

    const stale = await harness
      .request()
      .post(`/api/plans/${editPlanId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        source: 'personal',
        mode: 'edit',
        base_version_id: 'missing-version-id',
        client_mutation_id: 'owner-edit-stale',
      });
    expect(stale.status).toBe(409);

    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(job['draft_id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    expect(adopted.body['version']['version_no']).toBe(2);

    const active = await harness
      .request()
      .get(`/api/plans/${editPlanId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const versionId = String(active.body['active']['id']);
    const activeDetail = await harness
      .request()
      .get(`/api/plans/${editPlanId}/itinerary/versions/${versionId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(activeDetail.status).toBe(200);
    expect(activeDetail.body['data']['title']).toBe('原始行程');
    expect(activeDetail.body['data']['days'][1]['slots']['afternoon']).toContain('洱海骑行');
    // 版本真源是应用补丁后的行程：步骤 id 稳定不变，do 已更新。
    expect(activeDetail.body['trip']['v']).toBe(1);
    expect(activeDetail.body['trip']['days'][1]['steps'][1]['id']).toBe('d2-2');
    expect(activeDetail.body['trip']['days'][1]['steps'][1]['do']).toBe('洱海骑行');
  });
});
