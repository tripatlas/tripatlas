/**
 * 取材出口（`/plan/:planId/ai.txt`）与通道分级（`/api/plans/:id/ai-channels`）。
 * ---------------------------------------------------------------
 * 验收口径：
 * - `renderAiTxt` 是**纯函数**：标题 / 每天 / 餐食 / 交通 / 预算 / 提醒齐全；
 * - 输出是**纯文本**（无 HTML 壳）、**永不含账目与成员姓名**；
 * - 鉴权三条路径：登录 itinerary:read 直读、`?share=` 只读、无凭证 401；失效令牌 404；
 * - 通道分级：未配置 → 最低档不可用；临时配置后可用（测完还原）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';
import { renderAiTxt } from '../src/modules/ai/txt.js';
import { compileStoredTrip, type Phase, type Trip, type TripData } from '@tripatlas/core';
import { buildTripV1, cloneTrip } from './helpers/tripV1.js';

/** 三天 Trip v1 夹具（含地点 / 口碑 / 餐食 / 交通 / 住宿费用 / 预算 / 提醒）。 */
function buildTrip(): Trip {
  const trip = buildTripV1('AI 取材行程', {
    days: 3,
    origin: '昆明',
    destination: '大理',
    spotName: '大理古城',
    nightCost: { low: 500, high: 1200 },
    outboundCost: { low: 900, high: 900 },
  });
  // 作者态（Trip v1）只保留地点与行程；预算、交通段、住宿卡片由编译器生成。
  trip.places = {
    sight: { name: '大理古城', type: 'spot', city: '大理', rating: { verdict: '必去' } },
    erhai: { name: '洱海', type: 'spot', city: '大理' },
    stay: { name: '古城片区', type: 'area', city: '大理' },
    home: { name: '昆明', type: 'city', city: '昆明' },
  };
  trip.days = [
    {
      title: '抵达大理',
      steps: [
        {
          id: 'd1-1',
          place: 'sight',
          slot: 'morning',
          do: '游览大理古城',
          move: {
            mode: 'air',
            how: '飞机 昆明→大理',
            duration_min: 70,
            cost: { low: 900, high: 900, basis: 'per_person' },
          },
        },
        { id: 'd1-2', place: 'erhai', slot: 'afternoon', do: '骑行洱海' },
        { id: 'd1-3', place: 'sight', slot: 'evening', do: '古城散步' },
      ],
      meals: {
        breakfast: { text: '小锅米线' },
        dinner: { text: '当地晚餐', cost: { low: 50, high: 80 } },
      },
      night: { area: 'stay', cost: { low: 500, high: 1200 }, reason: '走路可达' },
      note: '带薄外套',
    },
    {
      title: '环洱海',
      steps: [
        { id: 'd2-1', place: 'erhai', slot: 'morning', do: '骑行洱海' },
        { id: 'd2-2', place: 'sight', slot: 'afternoon', do: '游览大理古城' },
      ],
      night: { area: 'stay', cost: { low: 500, high: 1200 }, reason: '走路可达' },
    },
    {
      title: '返程',
      steps: [
        { id: 'd3-1', place: 'home', slot: 'morning', do: '返程', move: { mode: 'rail', how: '高铁 大理→昆明', duration_min: 120 } },
      ],
    },
  ];
  trip.reminders = [{ category: '订票时机', text: '春节城际交通紧张' }];
  return trip;
}

/** 按计划上下文把 Trip v1 编译成 AI 取材视图（与读路径一致）。 */
function compiledFixture(): { data: TripData; phases: Phase[] } {
  const compiled = compileStoredTrip(buildTrip(), {
    title: 'AI 取材',
    origin: '昆明',
    destinations: ['大理'],
    date_from: '2031-05-01',
    date_to: '2031-05-03',
    days: 3,
    travelers: 2,
  });
  return { data: compiled.view, phases: compiled.phases };
}

describe('机器可读纯文本视图（纯函数）', () => {
  it('三天 fixture → 标题 / 每天 / 餐食 / 交通 / 预算 / 提醒齐全', () => {
    const { data, phases } = compiledFixture();
    const text = renderAiTxt(data, phases);

    expect(text.startsWith('# 行程：AI 取材行程')).toBe(true);
    expect(text).toContain('> 出发地 昆明 · 3 天 2 晚 · 2031-05-01—2031-05-03 · 2 人');
    expect(text).toContain('## 阶段');
    expect(text).toContain('- 古城片区 2 晚（第1–3天，2 晚）');

    expect(text).toContain('## 第 1 天 2031-05-01');
    expect(text).toContain('## 第 2 天 2031-05-02'); // 日期由 date_from + day_no 推导
    expect(text).toContain('## 第 3 天 2031-05-03');

    expect(text).toContain('### 上午');
    expect(text).toContain('### 下午');
    expect(text).toContain('### 晚上');
    expect(text).toContain('### 餐食');
    expect(text).toContain('- 早餐：小锅米线');
    expect(text).toContain('- 晚餐：当地晚餐');
    expect(text).toContain('### 当日交通');
    expect(text).toContain('- 飞机 昆明 → 大理古城（约 1 小时 10 分钟，¥900/人）');
    expect(text).toContain('### 看点');
    expect(text).toContain('- 大理古城（必去）');
    expect(text).toContain('### 备注');
    expect(text).toContain('带薄外套');

    expect(text).toContain('## 住宿');
    expect(text).toContain('- 大理 2 晚（古城片区，约 ¥500–¥1,200/晚）：走路可达');
    expect(text).toContain('## 预算估算（合计，单位：元）');
    expect(text).toContain('- 城际交通 1,800（节俭）— 1,800（舒适）');
    expect(text).toContain('- 住宿 1,000（节俭）— 2,400（舒适）');
    expect(text).toContain('- 餐饮 100（节俭）— 160（舒适）');
    expect(text).toContain('## 特别提醒');
    expect(text).toContain('- 订票时机：春节城际交通紧张');

    // 结尾是单个换行
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('纯文本、无 HTML 壳，且永不含账目与成员字段', () => {
    const { data, phases } = compiledFixture();
    const text = renderAiTxt(data, phases);

    expect(text).not.toContain('<html');
    expect(text).not.toContain('<div');
    for (const word of ['expenses', 'payer', 'paid', 'balances', 'members']) {
      expect(text.toLowerCase()).not.toContain(word);
    }
  });
});

describe('GET /plan/:planId/ai.txt', () => {
  let harness: Harness;
  let ownerToken: string;
  let planId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const plan = await createPlan(harness, ownerToken, 'AI 取材');
    planId = plan.planId;
    // 补齐计划资料（出发地 / 人数 / 日期），让编译视图的出现地与每日日期来自计划上下文。
    const patched = await harness
      .request()
      .patch(`/api/plans/${planId}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        origin: '昆明',
        destinations: ['大理'],
        headcount: 2,
        start_date: '2031-05-01',
        end_date: '2031-05-03',
      });
    expect(patched.status).toBe(200);

    const created = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip() as unknown as Record<string, unknown>, source: 'import' });
    expect(created.status).toBe(201);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('已登录且具备 itinerary:read → 200 text/plain 纯文本', async () => {
    const response = await harness
      .request()
      .get(`/plan/${planId}/ai.txt`)
      .set('Authorization', `Bearer ${ownerToken}`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.text).toContain('# 行程：AI 取材行程');
    expect(response.text).toContain('## 第 1 天 2031-05-01');
    // 存储的 Trip v1 经编译器产出完整文本（阶段 / 住宿由 night 聚合派生）。
    expect(response.text).toContain('## 阶段');
    expect(response.text).toContain('- 古城片区 2 晚（第1–3天，2 晚）');
    expect(response.text).toContain('## 住宿');
    expect(response.text).toContain('- 大理 2 晚（古城片区，约 ¥500–¥1,200/晚）：走路可达');
    expect(response.text).not.toContain('拥有者');
    expect(response.text).not.toContain('expenses');
    expect(response.text).not.toContain('payer');
  });

  it('分享令牌 → 200，且内容不含成员姓名与账目', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: true });
    expect(link.status).toBe(201);
    const token = String(link.body['token']);

    const response = await harness.request().get(`/plan/${planId}/ai.txt?share=${token}`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(response.text).toContain('# 行程：AI 取材行程');
    expect(response.text).not.toContain('拥有者');
    expect(response.text).not.toContain('expenses');
    expect(response.text).not.toContain('paid');
  });

  it('无凭证 → 401', async () => {
    const response = await harness.request().get(`/plan/${planId}/ai.txt`);
    expect(response.status).toBe(401);
    expect((response.body as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
  });

  it('失效令牌 → 404（不区分「不存在」与「已失效」）', async () => {
    const response = await harness.request().get(`/plan/${planId}/ai.txt?share=not-a-real-token`);
    expect(response.status).toBe(404);
  });

  it('令牌属于别的计划 → 404', async () => {
    const other = await createPlan(harness, ownerToken, '另一个旅行');
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(link.body['token']);

    const response = await harness.request().get(`/plan/${other.planId}/ai.txt?share=${token}`);
    expect(response.status).toBe(404);
  });

  it('分享令牌遵守 frozen 快照，并按次消耗 max_views', async () => {
    const plan = await createPlan(harness, ownerToken, '冻结取材计划');
    const v1Payload = cloneTrip(buildTrip());
    v1Payload.title = 'V1 旧行程';
    const v1 = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: v1Payload as unknown as Record<string, unknown>, source: 'import' });
    expect(v1.status).toBe(201);

    const frozenLink = await harness
      .request()
      .post(`/api/plans/${plan.planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ mode: 'frozen', max_views: 1 });
    expect(frozenLink.status).toBe(201);
    const frozenToken = String(frozenLink.body['token']);
    const frozenLinkId = String(frozenLink.body['id']);

    const v2Payload = cloneTrip(buildTrip());
    v2Payload.title = 'V2 新行程';
    const v2 = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: v2Payload as unknown as Record<string, unknown>, source: 'import' });
    expect(v2.status).toBe(201);
    await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions/${String(v2.body['id'])}/activate`)
      .set('Authorization', `Bearer ${ownerToken}`);

    const first = await harness.request().get(`/plan/${plan.planId}/ai.txt?share=${frozenToken}`);
    expect(first.status).toBe(200);
    expect(first.text).toContain('V1 旧行程');
    expect(first.text).not.toContain('V2 新行程');
    const viewRow = await harness.db.query<{ view_count: number }>(
      'SELECT view_count FROM share_links WHERE id = ?',
      [frozenLinkId],
    );
    expect(Number(viewRow.rows[0]?.view_count)).toBe(1);

    const second = await harness.request().get(`/plan/${plan.planId}/ai.txt?share=${frozenToken}`);
    expect(second.status).toBe(404);

    const latestLink = await harness
      .request()
      .post(`/api/plans/${plan.planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ mode: 'latest' });
    const latest = await harness.request().get(`/plan/${plan.planId}/ai.txt?share=${String(latestLink.body['token'])}`);
    expect(latest.status).toBe(200);
    expect(latest.text).toContain('V2 新行程');
    expect(latest.text).not.toContain('V1 旧行程');
  });
});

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

  it('默认关闭 MCP，只读文本可用，不再暴露 HTML 任务包通道', async () => {
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/ai-channels`)
      .set('Authorization', `Bearer ${ownerToken}`);

    expect(response.status).toBe(200);
    expect(response.body['mcp']).toMatchObject({ enabled: false, token_ready: false });
    expect(response.body['html']).toBeUndefined();
    expect(response.body['readonly_text']).toBe(true);
    expect(String(response.body['mcp']['endpoint'])).toContain('/api/mcp');
    // 旧版内部分级字段不再暴露给前端。
    expect(response.body['l1']).toBeUndefined();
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
      .get(`/api/admin/mcp-config`)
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
