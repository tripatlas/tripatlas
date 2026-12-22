/**
 * 公开 MCP 端点：管理员配置开关、用户级令牌、计划权限与草稿流程。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1, cloneTrip, type Trip } from './helpers/tripV1.js';

/** 两天合法行程（含地点 / 交通 / 餐食 / 住宿费用）。 */
function buildTrip(title = 'AI 合成行程'): Trip {
  const trip = buildTripV1(title, {
    days: 2,
    origin: '昆明',
    destination: '大理',
    spotName: '洱海',
    nightCost: { low: 500, high: 1200 },
    outboundCost: { low: 100, high: 180 },
  });
  trip.days = [
    {
      title: '出发',
      steps: [
        {
          id: 'd1-1',
          place: 'sight',
          slot: 'morning',
          do: '乘高铁到大理',
          move: {
            mode: 'rail',
            how: '高铁 昆明→大理',
            duration_min: 120,
            cost: { low: 100, high: 180 },
            line: 'D1234',
            first_last: '08:00-10:00',
            ticket_channel: '12306',
          },
        },
        { id: 'd1-2', place: 'sight', slot: 'afternoon', do: '游览洱海' },
        { id: 'd1-3', place: 'sight', slot: 'evening', do: '洱海夜游' },
      ],
      meals: {
        breakfast: { text: '早餐' },
        lunch: { text: '午餐' },
        dinner: { text: '晚餐' },
      },
      night: { area: 'stay', cost: { low: 500, high: 1200 }, reason: '靠近洱海' },
    },
    {
      title: '古城',
      steps: [
        { id: 'd2-1', place: 'sight', slot: 'morning', do: '洱海漫步' },
        {
          id: 'd2-2',
          place: 'home',
          slot: 'evening',
          do: '返程',
          move: { mode: 'rail', how: '高铁 大理→昆明', duration_min: 120 },
        },
      ],
    },
  ];
  return trip;
}

/** 作为 MCP 工具参数时把行程转成 JSON 对象记录。 */
function tripArg(trip: Trip | Record<string, unknown>): Record<string, unknown> {
  return trip as unknown as Record<string, unknown>;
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
        .send({ payload: tripArg(buildTrip()), source: 'import' });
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

  it('tools/list 默认只暴露读取与草稿工具；开启直写开关后才暴露正式写回工具', async () => {
    const response = await rpc(ownerMcpToken, 'tools/list');
    const tools = response.body['result']['tools'] as { name: string; annotations?: Record<string, unknown> }[];
    expect(tools.map((tool) => tool.name)).toEqual([
      'list_trips',
      'get_trip',
      'create_draft',
      'check_draft',
    ]);
    expect(tools.find((tool) => tool.name === 'get_trip')?.annotations?.['readOnlyHint']).toBe(true);
    expect(tools.find((tool) => tool.name === 'create_draft')?.annotations?.['readOnlyHint']).toBe(false);

    // 默认不暴露时直接调用直写工具会被拒绝。
    const denied = await callTool(ownerMcpToken, 'create_version', { trip: buildTrip('越权'), plan_id: planA });
    expect(denied.body['result']['isError']).toBe(true);
    expect(String(denied.body['result']['content'][0]['text'])).toContain('未开启外部 AI 直接写回');

    // 超管显式开启后暴露并可调用。
    const enabled = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        enabled: true,
        public_base_url: 'https://tripatlas.example.test',
        rate_limit_per_minute: 120,
        allow_direct_write: true,
      });
    expect(enabled.status).toBe(200);
    expect(enabled.body['allow_direct_write']).toBe(true);
    const withDirect = await rpc(ownerMcpToken, 'tools/list');
    const allTools = withDirect.body['result']['tools'] as { name: string; annotations?: Record<string, unknown> }[];
    expect(allTools.map((tool) => tool.name)).toEqual([
      'list_trips',
      'get_trip',
      'create_draft',
      'create_version',
      'adopt_draft',
      'check_draft',
    ]);
    expect(allTools.find((tool) => tool.name === 'create_version')?.annotations?.['readOnlyHint']).toBe(false);
    expect(allTools.find((tool) => tool.name === 'adopt_draft')?.annotations?.['readOnlyHint']).toBe(false);
    expect(allTools.find((tool) => tool.name === 'create_version')?.annotations?.['idempotentHint']).toBe(true);

    // 关闭 MCP 时即使传入 allow_direct_write=true 也必须收敛为 false；重新开启不会恢复直写。
    const disabled = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        enabled: false,
        public_base_url: 'https://tripatlas.example.test',
        rate_limit_per_minute: 120,
        allow_direct_write: true,
      });
    expect(disabled.status).toBe(200);
    expect(disabled.body['allow_direct_write']).toBe(false);
    const reopened = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        enabled: true,
        public_base_url: 'https://tripatlas.example.test',
        rate_limit_per_minute: 120,
      });
    expect(reopened.status).toBe(200);
    expect(reopened.body['allow_direct_write']).toBe(false);
    const after = await rpc(ownerMcpToken, 'tools/list');
    expect((after.body['result']['tools'] as { name: string }[]).map((tool) => tool.name)).toEqual([
      'list_trips',
      'get_trip',
      'create_draft',
      'check_draft',
    ]);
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
    // 返回行程作者态与编译后的只读视图。
    expect(payload['trip']['v']).toBe(1);
    expect(payload['trip']['title']).toBe('AI 合成行程');
    expect(payload['data']['title']).toBe('AI 合成行程');
    expect(payload['data']['meta']['days']).toBe(2);

    const participantRead = await callTool(participantMcpToken, 'get_trip', {});
    expect(participantRead.body['result']['structuredContent']['plan_id']).toBe(planA);

    const forbidden = await callTool(ownerMcpToken, 'get_trip', { plan_id: foreignPlan });
    expect(forbidden.body['result']['isError']).toBe(true);
    expect(String(forbidden.body['result']['content'][0]['text'])).toContain('不是该旅行的成员');
  });

  it('create_draft 校验完整数据与天数，只落草稿并返回评审地址', async () => {
    const changed = cloneTrip(buildTrip());
    changed.days[0]!.steps[1]!.do = '环洱海骑行';

    const response = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      trip: tripArg(changed),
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
        before: '游览洱海',
        after: '环洱海骑行',
      }),
    );

    // 幂等键重复提交返回同一草稿。
    const again = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      trip: tripArg(changed),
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

    // 行程天数以行程自身为真源：删减天数后仍须满足末天返程等硬规则。
    const partial = cloneTrip(buildTrip());
    partial.days = [partial.days[0]!];
    const invalidLastDay = await callTool(ownerMcpToken, 'create_draft', { plan_id: planA, trip: tripArg(partial) });
    expect(invalidLastDay.body['result']['isError']).toBe(true);
    expect(String(invalidLastDay.body['result']['content'][0]['text'])).toContain('最后一天缺少返回昆明的城际交通');

    // 合法的一日行程（含返程）可以提交，允许 AI 通过草稿增删天数；计划日期只在采纳时同步。
    const shorter = cloneTrip(buildTrip());
    shorter.days = [{ ...shorter.days[1]!, title: '一日往返' }];
    const shorterDraft = await callTool(ownerMcpToken, 'create_draft', { plan_id: planA, trip: tripArg(shorter) });
    expect(shorterDraft.body['result']['isError']).toBe(false);
    expect(shorterDraft.body['result']['structuredContent']['draft_id']).toBeTruthy();

    // 不合法的行程（缺 days）→ 工具错误。
    const broken = tripArg(cloneTrip(buildTrip()));
    delete broken['days'];
    const invalid = await callTool(ownerMcpToken, 'create_draft', { plan_id: planA, trip: broken });
    expect(invalid.body['result']['isError']).toBe(true);
    expect(String(invalid.body['result']['content'][0]['text'])).toContain('days');

    // 不存在的基准版本 ID → 草稿域错误转工具错误。
    const ahead = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      trip: tripArg(buildTrip()),
      base_version_id: 'missing-version-id',
    });
    expect(ahead.body['result']['isError']).toBe(true);
  });

  it('participant 只读：可看草稿但不能提交修改', async () => {
    const forbidden = await callTool(participantMcpToken, 'create_draft', {
      plan_id: planA,
      trip: tripArg(buildTrip()),
    });
    expect(forbidden.body['result']['isError']).toBe(true);
    expect(String(forbidden.body['result']['content'][0]['text'])).toContain('权限');
  });

  it('空计划从零生成：get_trip 返回计划资料 / 行程写作规范，create_draft 提交首版草稿', async () => {
    const brief = await callTool(ownerMcpToken, 'get_trip', { plan_id: planB });
    expect(brief.body['result']['isError']).toBe(false);
    const info = brief.body['result']['structuredContent'] as Record<string, unknown>;
    expect(info['plan_id']).toBe(planB);
    expect(info['has_active_trip']).toBe(false);
    expect(info['version_no']).toBe(0);
    expect(info['trip']).toBeNull();
    expect(info['data']).toBeNull();
    const plan = info['plan'] as Record<string, unknown>;
    expect(plan['title']).toBe('云南行程 B');
    expect(plan['days']).toBe(2);
    expect(plan['destinations']).toEqual(['大理']);
    const guide = String(info['guide']);
    expect(guide).toContain('行程 JSON 结构');
    expect(guide).toContain('"v" 固定为 1');
    expect(guide).toContain('"v": 1');
    expect(guide).toContain('硬规则');
    expect(guide).toContain('不要写 meta/stays/segments/budget_items/overview');
    expect(guide).not.toContain('需现场确认');

    const generated = buildTrip('从零生成的行程');
    const created = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planB,
      trip: tripArg(generated),
    });
    expect(created.body['result']['isError']).toBe(false);
    const draft = created.body['result']['structuredContent'] as Record<string, unknown>;
    expect(draft['base_version_id']).toBeNull();
    expect(draft['base_version_no']).toBe(0);
    expect(draft['diff']).toBeNull();
    expect(String(draft['diff_summary'])).toContain('没有可对比的旧版本');

    // 首版草稿同样以行程自身天数为准：缺少末天返程会被拒绝，合法的一日行程可提交。
    const partial = cloneTrip(generated);
    partial.days = [partial.days[0]!];
    const invalidLastDay = await callTool(ownerMcpToken, 'create_draft', { plan_id: planB, trip: tripArg(partial) });
    expect(invalidLastDay.body['result']['isError']).toBe(true);
    expect(String(invalidLastDay.body['result']['content'][0]['text'])).toContain('最后一天缺少返回昆明的城际交通');

    const shorter = cloneTrip(generated);
    shorter.days = [{ ...shorter.days[1]!, title: '一日往返' }];
    const shorterDraft = await callTool(ownerMcpToken, 'create_draft', { plan_id: planB, trip: tripArg(shorter) });
    expect(shorterDraft.body['result']['isError']).toBe(false);
    expect(shorterDraft.body['result']['structuredContent']['base_version_id']).toBeNull();

    // 已有生效版本后，get_trip 回到读取当前版本。
    const after = await callTool(ownerMcpToken, 'get_trip', { plan_id: planA });
    const afterInfo = after.body['result']['structuredContent'] as Record<string, unknown>;
    expect(afterInfo['has_active_trip']).toBe(true);
    expect((afterInfo['trip'] as Record<string, unknown>)['v']).toBe(1);
    expect((afterInfo['trip'] as Record<string, unknown>)['title']).toBe('AI 合成行程');
    expect((afterInfo['data'] as Record<string, unknown>)['title']).toBe('AI 合成行程');
  });

  it('check_draft 返回版本冲突、改动摘要和评审地址，且禁止跨账号查看', async () => {
    const created = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planA,
      trip: tripArg(buildTrip()),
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
