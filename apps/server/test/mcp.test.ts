/**
 * 公开 MCP 端点：管理员配置开关、用户级令牌、计划权限与草稿流程。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core/contract';

import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

/** 两天合法行程（含地点 / 交通 / 餐食 / 预算）。 */
function buildTrip(title = 'AI 合成行程'): Record<string, unknown> {
  return {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title,
    meta: {
      travelers: 2,
      origin: '昆明',
      destinations: ['大理'],
      date_from: '2032-06-01',
      date_to: '2032-06-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2032-06-01',
        title: '出发',
        place_keys: ['p1', 'p2'],
        slots: { morning: '机场集合', afternoon: '飞抵大理', evening: '入住古城' },
        meal_ids: ['m1', 'm2', 'm3'],
        note: '',
      },
      {
        day_no: 2,
        date: '2032-06-02',
        title: '古城',
        place_keys: ['p2'],
        slots: { morning: '古城漫步', afternoon: '喜洲古镇', evening: '返回昆明' },
        meal_ids: ['m4', 'm5', 'm6'],
        note: '',
      },
    ],
    places: [
      { key: 'p1', name: '昆明', type: 'city' },
      { key: 'p2', name: '大理', type: 'city' },
    ],
    place_infos: {},
    ratings: {},
    meals: {
      m1: { id: 'm1', day_no: 1, slot: 'breakfast', text: '早餐' },
      m2: { id: 'm2', day_no: 1, slot: 'lunch', text: '午餐' },
      m3: { id: 'm3', day_no: 1, slot: 'dinner', text: '晚餐' },
      m4: { id: 'm4', day_no: 2, slot: 'breakfast', text: '早餐' },
      m5: { id: 'm5', day_no: 2, slot: 'lunch', text: '午餐' },
      m6: { id: 'm6', day_no: 2, slot: 'dinner', text: '晚餐' },
    },
    segments: [
      { id: 's1', day_no: 1, mode: 'air', from_key: 'p1', to_key: 'p2', name: '昆明—大理', how: '飞机' },
    ],
    transit_details: {
      '1|p1>p2': { line: 'MU1234', first_last: '08:00-09:10', ticket_channel: '航司官网' },
    },
    budget_items: [
      { id: 'b1', day_no: 1, category: '城际交通', item: '往返', low: 1000, high: 2000, count_basis: 'per_person' },
    ],
  };
}

function clone(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

describe('公开 MCP 端点', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerMcpToken: string;
  let participantToken: string;
  let participantMcpToken: string;
  let otherToken: string;
  let otherMcpToken: string;
  let adminToken: string;
  let planA: string;
  let planAVersionId: string;
  let planB: string;
  let foreignPlan: string;

  const rpc = (
    token: string | null,
    method: string,
    params?: unknown,
    options: { id?: number | null } = {},
  ) => {
    const request = harness.request().post('/api/mcp');
    if (token !== null) request.set('Authorization', `Bearer ${token}`);
    const body: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) body['params'] = params;
    if (options.id !== null) body['id'] = options.id ?? 1;
    return request.send(body);
  };

  const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
    rpc(token, 'tools/call', { name, arguments: args });

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const participant = await registerUser(harness, 'part@example.com', 'password-123', '同行');
    participantToken = participant.token;
    const other = await registerUser(harness, 'other@example.com', 'password-123', '其他用户');
    otherToken = other.token;
    const admin = await registerUser(harness, 'admin@example.com', 'password-123', '管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);

    const createPlan = async (token: string, name: string): Promise<string> => {
      const response = await harness
        .request()
        .post('/api/plans')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name,
          origin: '昆明',
          destinations: ['大理'],
          headcount: 2,
          start_date: '2032-06-01',
          end_date: '2032-06-02',
        });
      expect(response.status).toBe(201);
      return String(response.body['id']);
    };
    const saveTrip = async (token: string, planId: string): Promise<string> => {
      const response = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${token}`)
        .send({ payload: buildTrip(), source: 'import' });
      expect(response.status).toBe(201);
      return String(response.body['id']);
    };

    planA = await createPlan(ownerToken, '云南行程 A');
    planB = await createPlan(ownerToken, '云南行程 B');
    planAVersionId = await saveTrip(ownerToken, planA);
    foreignPlan = await createPlan(otherToken, '别人的行程');
    await saveTrip(otherToken, foreignPlan);

    const invite = await harness
      .request()
      .post(`/api/plans/${planA}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    expect(invite.status).toBe(201);
    await harness
      .request()
      .post(`/api/invitations/${String(invite.body['token'])}/accept`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({});

    const issue = async (token: string): Promise<string> => {
      const response = await harness
        .request()
        .post('/api/me/mcp-token')
        .set('Authorization', `Bearer ${token}`);
      expect(response.status).toBe(201);
      return String(response.body['token']);
    };
    ownerMcpToken = await issue(ownerToken);
    participantMcpToken = await issue(participantToken);
    otherMcpToken = await issue(otherToken);

    // 管理员开启 MCP 并配置公开地址。
    const config = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 120 });
    expect(config.status).toBe(200);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('管理配置仅超管可读写，并校验公开地址与限流范围', async () => {
    const denied = await harness
      .request()
      .get('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(denied.status).toBe(403);

    const current = await harness
      .request()
      .get('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(current.status).toBe(200);
    expect(current.body['enabled']).toBe(true);
    expect(current.body['public_base_url']).toBe('https://tripatlas.example.test');

    const badUrl = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'http://example.com', rate_limit_per_minute: 30 });
    expect(badUrl.status).toBe(400);

    const badLimit = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 0 });
    expect(badLimit.status).toBe(400);
  });

  it('用户令牌可读取、重置与吊销，旧令牌立即失效', async () => {
    const view = await harness
      .request()
      .get('/api/me/mcp-access')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(view.status).toBe(200);
    expect(view.body['has_token']).toBe(true);
    expect(view.body['endpoint']).toBe('https://tripatlas.example.test/api/mcp');
    expect(view.body['token']).toBe(ownerMcpToken);

    const rotated = await harness
      .request()
      .post('/api/me/mcp-token')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(rotated.status).toBe(201);
    const newToken = String(rotated.body['token']);
    expect(newToken).not.toBe(ownerMcpToken);

    expect((await rpc(ownerMcpToken, 'ping')).status).toBe(401);
    expect((await rpc(newToken, 'ping')).status).toBe(200);

    ownerMcpToken = newToken;
  });

  it('关闭总开关时端点返回 503 中文提示', async () => {
    await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: false, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 120 });
    const disabled = await rpc(ownerMcpToken, 'ping');
    expect(disabled.status).toBe(503);
    expect(disabled.body['error']['code']).toBe('MCP_DISABLED');

    await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 120 });
  });

  it('缺少或无效令牌返回 401', async () => {
    expect((await rpc(null, 'ping')).status).toBe(401);
    expect((await rpc('wrong-token', 'ping')).status).toBe(401);
  });

  it('initialize 返回协议版本、服务信息与使用指引；通知返回 202', async () => {
    const response = await rpc(ownerMcpToken, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(response.status).toBe(200);
    expect(response.body['result']['protocolVersion']).toBe('2025-03-26');
    expect(response.body['result']['serverInfo']['name']).toBe('tripatlas-itinerary');
    expect(String(response.body['result']['instructions'])).toContain('create_draft');

    const notified = await rpc(ownerMcpToken, 'notifications/initialized', undefined, { id: null });
    expect(notified.status).toBe(202);
    expect(notified.text).toBe('');
  });

  it('tools/list 暴露读取、草稿与正式写回工具，并按权限与命令层执行', async () => {
    const response = await rpc(ownerMcpToken, 'tools/list');
    const tools = response.body['result']['tools'] as { name: string; annotations?: Record<string, unknown> }[];
    expect(tools.map((tool) => tool.name)).toEqual([
      'list_trips',
      'get_trip',
      'create_draft',
      'create_version',
      'adopt_draft',
      'check_draft',
    ]);
    expect(tools.find((tool) => tool.name === 'get_trip')?.annotations?.['readOnlyHint']).toBe(true);
    expect(tools.find((tool) => tool.name === 'create_draft')?.annotations?.['readOnlyHint']).toBe(false);
    expect(tools.find((tool) => tool.name === 'create_version')?.annotations?.['readOnlyHint']).toBe(false);
    expect(tools.find((tool) => tool.name === 'adopt_draft')?.annotations?.['readOnlyHint']).toBe(false);
    expect(tools.find((tool) => tool.name === 'create_version')?.annotations?.['idempotentHint']).toBe(true);
  });

  it('list_trips 只返回当前账号可访问的旅行与角色', async () => {
    const ownerTrips = (await callTool(ownerMcpToken, 'list_trips')).body['result']['structuredContent']['trips'] as Record<string, unknown>[];
    expect(ownerTrips.map((trip) => trip['plan_id']).sort()).toEqual([planA, planB].sort());
    expect(ownerTrips.find((trip) => trip['plan_id'] === planA)?.['version_no']).toBe(1);

    const participantTrips = (await callTool(participantMcpToken, 'list_trips')).body['result']['structuredContent']['trips'] as Record<string, unknown>[];
    expect(participantTrips.map((trip) => trip['plan_id'])).toEqual([planA]);
    expect(participantTrips[0]?.['role']).toBe('participant');

    const otherTrips = (await callTool(otherMcpToken, 'list_trips')).body['result']['structuredContent']['trips'] as Record<string, unknown>[];
    expect(otherTrips.map((trip) => trip['plan_id'])).toEqual([foreignPlan]);
  });

  it('get_trip 按计划权限读取；账号有多个计划时必须指定 plan_id', async () => {
    const missingPlan = await callTool(ownerMcpToken, 'get_trip', {});
    expect(missingPlan.body['result']['isError']).toBe(true);
    expect(String(missingPlan.body['result']['content'][0]['text'])).toContain('plan_id');

    const ok = await callTool(ownerMcpToken, 'get_trip', { plan_id: planA });
    const payload = ok.body['result']['structuredContent'];
    expect(payload['plan_id']).toBe(planA);
    expect(payload['version_no']).toBe(1);
    expect(payload['data']['title']).toBe('AI 合成行程');

    const participantRead = await callTool(participantMcpToken, 'get_trip', {});
    expect(participantRead.body['result']['structuredContent']['plan_id']).toBe(planA);

    const forbidden = await callTool(ownerMcpToken, 'get_trip', { plan_id: foreignPlan });
    expect(forbidden.body['result']['isError']).toBe(true);
    expect(String(forbidden.body['result']['content'][0]['text'])).toContain('不是该旅行的成员');
  });

  it('create_draft 校验完整数据与天数，只落草稿并返回评审地址', async () => {
    const payload = clone(buildTrip());
    const days = payload['days'] as Record<string, unknown>[];
    (days[0]!['slots'] as Record<string, unknown>)['afternoon'] = '改去喜洲古镇';

    const response = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      payload,
      base_version_id: planAVersionId,
      client_mutation_id: 'mcp-draft-1',
    });
    expect(response.body['result']['isError']).toBe(false);
    const created = response.body['result']['structuredContent'] as Record<string, unknown>;
    expect(String(created['draft_id'])).toMatch(/^draft_/);
    expect(created['status']).toBe('pending');
    expect(created['base_version_id']).toBe(planAVersionId);
    expect(created['base_version_no']).toBe(1);
    expect(created['review_path']).toBe(`/plans/${planA}/drafts/${String(created['draft_id'])}`);
    expect(created['diff_summary']).toBeTruthy();
    const diff = created['diff'] as Record<string, unknown>;
    expect(diff['changed_day_nos']).toEqual([1]);
    expect((diff['days'] as Array<Record<string, unknown>>)[0]?.['lines']).toContainEqual(
      expect.objectContaining({
        kind: 'value',
        label: '下午',
        before: '飞抵大理',
        after: '改去喜洲古镇',
      }),
    );

    // 幂等键重复提交返回同一草稿。
    const again = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      payload,
      base_version_id: planAVersionId,
      client_mutation_id: 'mcp-draft-1',
    });
    expect(again.body['result']['structuredContent']['draft_id']).toBe(created['draft_id']);

    // 正式行程版本数不变。
    const itinerary = await harness
      .request()
      .get(`/api/plans/${planA}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((itinerary.body['versions'] as unknown[]).length).toBe(1);

    // 天数与当前版本不一致 → 工具错误。
    const partial = clone(buildTrip());
    partial['days'] = [(partial['days'] as Record<string, unknown>[])[0]];
    const wrongDays = await callTool(ownerMcpToken, 'create_draft', { plan_id: planA, payload: partial });
    expect(wrongDays.body['result']['isError']).toBe(true);
    expect(String(wrongDays.body['result']['content'][0]['text'])).toContain('2 天');

    // 不存在的基准版本 ID → 草稿域错误转工具错误。
    const ahead = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      payload: buildTrip(),
      base_version_id: 'missing-version-id',
    });
    expect(ahead.body['result']['isError']).toBe(true);
  });

  it('participant 只读：可看草稿但不能提交修改', async () => {
    const forbidden = await callTool(participantMcpToken, 'create_draft', {
      plan_id: planA,
      payload: buildTrip(),
    });
    expect(forbidden.body['result']['isError']).toBe(true);
    expect(String(forbidden.body['result']['content'][0]['text'])).toContain('权限');
  });

  it('空计划从零生成：get_trip 返回计划资料 / 写作规范 / 空骨架，create_draft 提交首版草稿', async () => {
    const brief = await callTool(ownerMcpToken, 'get_trip', { plan_id: planB });
    expect(brief.body['result']['isError']).toBe(false);
    const info = brief.body['result']['structuredContent'] as Record<string, unknown>;
    expect(info['plan_id']).toBe(planB);
    expect(info['has_active_trip']).toBe(false);
    expect(info['version_no']).toBe(0);
    expect(info['data']).toBeNull();
    const plan = info['plan'] as Record<string, unknown>;
    expect(plan['title']).toBe('云南行程 B');
    expect(plan['days']).toBe(2);
    expect(plan['destinations']).toEqual(['大理']);
    expect((info['skeleton'] as Record<string, unknown>)['days']).toEqual([]);
    expect(String(info['guide'])).toContain('TripData 顶层字段必须齐全');
    expect(String(info['guide'])).not.toContain('只输出一个 JSON');

    const generated = buildTrip('从零生成的行程');
    const created = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planB,
      payload: generated,
    });
    expect(created.body['result']['isError']).toBe(false);
    const draft = created.body['result']['structuredContent'] as Record<string, unknown>;
    expect(draft['base_version_id']).toBeNull();
    expect(draft['base_version_no']).toBe(0);
    expect(draft['diff']).toBeNull();
    expect(String(draft['diff_summary'])).toContain('没有可对比的旧版本');

    // 首版草稿同样校验天数必须与计划一致。
    const partial = clone(generated);
    partial['days'] = [(partial['days'] as Record<string, unknown>[])[0]];
    const wrongDays = await callTool(ownerMcpToken, 'create_draft', { plan_id: planB, payload: partial });
    expect(wrongDays.body['result']['isError']).toBe(true);
    expect(String(wrongDays.body['result']['content'][0]['text'])).toContain('要求的 2 天');

    // 已有生效版本后，get_trip 回到读取当前版本。
    const after = await callTool(ownerMcpToken, 'get_trip', { plan_id: planA });
    const afterInfo = after.body['result']['structuredContent'] as Record<string, unknown>;
    expect(afterInfo['has_active_trip']).toBe(true);
    expect((afterInfo['data'] as Record<string, unknown>)['title']).toBe('AI 合成行程');
  });

  it('check_draft 返回版本冲突、改动摘要和评审地址，且禁止跨账号查看', async () => {
    const created = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      payload: buildTrip(),
    });
    const draftId = String(created.body['result']['structuredContent']['draft_id']);

    const detail = await callTool(ownerMcpToken, 'check_draft', { draft_id: draftId });
    const payload = detail.body['result']['structuredContent'] as Record<string, unknown>;
    expect(payload['draft_id']).toBe(draftId);
    expect(payload['status']).toBe('pending');
    expect(payload['review_path']).toBe(`/plans/${planA}/drafts/${draftId}`);
    expect(payload['diff']).not.toBeNull();
    expect(payload['conflict_diff']).toBeNull();
    expect(payload['diff_summary']).toBeTruthy();

    const foreign = await callTool(otherMcpToken, 'check_draft', { draft_id: draftId });
    expect(foreign.body['result']['isError']).toBe(true);
  });

  it('未知工具与未知方法返回 JSON-RPC 错误', async () => {
    const unknownTool = await callTool(ownerMcpToken, 'delete_trip', {});
    expect(unknownTool.body['error']['code']).toBe(-32602);
    const unknownMethod = await rpc(ownerMcpToken, 'resources/list');
    expect(unknownMethod.body['error']['code']).toBe(-32601);
  });

  it('按用户令牌限流', async () => {
    const limitedUser = await registerUser(harness, 'limited@example.com', 'password-123', '限流用户');
    const issued = await harness
      .request()
      .post('/api/me/mcp-token')
      .set('Authorization', `Bearer ${limitedUser.token}`);
    const limitedToken = String(issued.body['token']);
    await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 1 });
    try {
      expect((await rpc(limitedToken, 'ping')).status).toBe(200);
      const limited = await rpc(limitedToken, 'ping');
      expect(limited.status).toBe(429);
      expect(limited.body['error']['code']).toBe('RATE_LIMITED');
    } finally {
      await harness
        .request()
        .put('/api/admin/mcp-config')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ enabled: true, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 120 });
    }
  });
});
