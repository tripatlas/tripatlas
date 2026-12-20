/**
 * 分享页服务端静态预渲染（§2.10「静态化」）。
 *
 * 钉住六条语义：
 * 1. `latest`：首字节里就有标题、第 1 天正文与 `og:title`，且**没有**账目字段与成员姓名；
 * 2. `frozen`：创建后再落新版本，分享页仍是旧版本内容；
 * 3. 密码保护：不带密码不给正文、也不给 `og:description` 摘要；
 * 4. 过期 / 撤销：410，且**不回显标题**；
 * 5. `show_map = 0`：HTML 里没有地图容器；
 * 6. 只读门禁：文本不含编辑 / 采纳 / 和 AI 改，也不含 `data-eid`。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, registerUser, type Harness } from './helpers/harness.js';

/** 成员展示名（刻意独特，便于断言「不出现在分享 HTML 里」）。 */
const OWNER_NAME = '欧阳独行';

/** 第 1 天标题（首页正文的指纹）。 */
const DAY1_TITLE = 'D1 落地长水机场';

/** 第二个版本独有的文本。 */
const V2_ONLY_TEXT = 'D1 换成了抚仙湖环湖';

/** 行程载荷工厂（可换标题 / 换第 1 天文案，用于区分版本）。 */
function tripPayload(options: { dayTitle: string; title?: string }): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: options.title ?? '滇西七日',
    meta: {
      travelers: 2,
      origin: '昆明',
      destinations: ['腾冲'],
      date_from: '2028-03-01',
      date_to: '2028-03-07',
      days: 7,
      nights: 6,
    },
    overview: {
      kpis: [{ label: '总天数', value: '7 天' }],
      route: [{ name: '昆明', kind: 'origin' }],
      decisions: ['腾冲放在后半程'],
    },
    stays: [{ city: '腾冲', nights: 4 }],
    reminders: [{ category: '订票时机', title: '提前订温泉酒店', content: '周末房紧张' }],
    days: [
      {
        day_no: 1,
        title: options.dayTitle,
        place_keys: ['p1'],
        slots: { morning: '抵达', afternoon: '入住', evening: '散步' },
      },
    ],
    places: [{ key: 'p1', name: '和顺古镇', type: 'spot', lat: 25.01, lng: 98.49 }],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [{ id: 'b1', day_no: 1, category: '住宿', item: '客栈', low: 400, high: 900 }],
  };
}

describe('分享页静态预渲染', () => {
  let harness: Harness;
  let ownerToken: string;
  let planId: string;
  let v1Id: string;

  /** 创建分享链接并返回 token。 */
  const createLink = async (body: Record<string, unknown>): Promise<string> => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(body);
    expect(created.status).toBe(201);
    return String(created.body['token']);
  };

  /** 拉取分享页 HTML。 */
  const fetchPage = async (token: string): Promise<{ status: number; text: string; type: string }> => {
    const response = await harness.request().get(`/s/${token}`).set('Accept', 'text/html');
    return {
      status: response.status,
      text: response.text,
      type: String(response.headers['content-type'] ?? ''),
    };
  };

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', OWNER_NAME);
    ownerToken = owner.token;

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: '滇西七日', destinations: ['腾冲'], headcount: 2 });
    planId = String(created.body['id']);

    const version = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: tripPayload({ dayTitle: DAY1_TITLE }), source: 'import' });
    v1Id = String(version.body['id']);
    await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions/${v1Id}/activate`)
      .set('Authorization', `Bearer ${ownerToken}`);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('latest：首字节含标题 / 第 1 天正文 / og:title，且无账目字段与成员姓名', async () => {
    const token = await createLink({ include_budget: true, show_members: false });
    const page = await fetchPage(token);

    expect(page.status).toBe(200);
    expect(page.type).toContain('text/html');
    // 内容
    expect(page.text).toContain('滇西七日');
    expect(page.text).toContain(DAY1_TITLE);
    // 社交 / 搜索元信息
    expect(page.text).toContain('og:title');
    expect(page.text).toContain('og:description');
    expect(page.text).toContain('og:type');
    expect(page.text).toContain('<title>');
    // 账目域绝不出平台（键名与语义都不能出现）
    expect(page.text).not.toMatch(/expenses|payer|balances|settlements/);
    // 成员姓名默认不出平台
    expect(page.text).not.toContain(OWNER_NAME);
  });

  it('frozen：创建后再落新版本，分享页仍是旧版本内容', async () => {
    const frozenToken = await createLink({ mode: 'frozen' });
    const latestToken = await createLink({ mode: 'latest' });

    // 冻结之后再落一个新版本并生效
    const v2 = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: tripPayload({ dayTitle: V2_ONLY_TEXT, title: '滇西七日（改）' }), source: 'import' });
    await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions/${String(v2.body['id'])}/activate`)
      .set('Authorization', `Bearer ${ownerToken}`);

    const frozenPage = await fetchPage(frozenToken);
    expect(frozenPage.status).toBe(200);
    expect(frozenPage.text).toContain(DAY1_TITLE);
    expect(frozenPage.text).not.toContain(V2_ONLY_TEXT);

    // 跟随最新的链接同步更新（对照，证明差异来自 mode 而不是缓存失效不彻底）
    const latestPage = await fetchPage(latestToken);
    expect(latestPage.text).toContain(V2_ONLY_TEXT);

    // API 口径与预渲染一致
    const api = await harness.request().get(`/api/public/plans/${frozenToken}`);
    expect(String(api.body['itinerary']?.['days']?.[0]?.['title'] ?? '')).toBe(DAY1_TITLE);
  });

  it('密码保护：不带密码 → 不返回正文、也不返回 og:description 摘要', async () => {
    const token = await createLink({ password: '2468' });
    const page = await fetchPage(token);

    expect(page.status).toBe(200);
    expect(page.text).not.toContain(DAY1_TITLE);
    expect(page.text).not.toContain('og:description');
    expect(page.text).not.toContain('滇西七日');
    expect(page.text).toContain('访问密码');
  });

  it('撤销 / 过期：410，且不泄漏标题', async () => {
    const revokedToken = await createLink({});
    const listed = await harness
      .request()
      .get(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const linkId = String(
      (listed.body as Array<{ id: string; token: string | null }>).find((item) => item.token === revokedToken)?.id ?? '',
    );
    await harness
      .request()
      .delete(`/api/plans/${planId}/share-links/${linkId}`)
      .set('Authorization', `Bearer ${ownerToken}`);

    const revokedPage = await fetchPage(revokedToken);
    expect(revokedPage.status).toBe(410);
    expect(revokedPage.text).not.toContain('滇西七日');
    expect(revokedPage.text).not.toContain(DAY1_TITLE);

    const expiredToken = await createLink({ expires_at: '2020-01-01T00:00:00.000Z' });
    const expiredPage = await fetchPage(expiredToken);
    expect(expiredPage.status).toBe(410);
    expect(expiredPage.text).not.toContain('滇西七日');
  });

  it('show_map = 0：HTML 里没有地图容器', async () => {
    const withoutMap = await createLink({ show_map: false });
    const withMap = await createLink({ show_map: true });

    const withoutMapPage = await fetchPage(withoutMap);
    expect(withoutMapPage.status).toBe(200);
    // 正文仍在（用与版本无关的地点名做指纹：前面的 frozen 用例已把生效版本换成 v2）
    expect(withoutMapPage.text).toContain('和顺古镇');
    expect(withoutMapPage.text).not.toContain('<div id="map"');

    const withMapPage = await fetchPage(withMap);
    expect(withMapPage.text).toContain('<div id="map"');

    // 公开 DTO 也带着这个开关，前端据此决定是否渲染地图区域
    const api = await harness.request().get(`/api/public/plans/${withoutMap}`);
    expect(api.body['public_meta']?.['show_map']).toBe(false);
  });

  it('只读门禁：不含编辑 / 采纳 / 和 AI 改，也不含 data-eid', async () => {
    const token = await createLink({ include_budget: true });
    const page = await fetchPage(token);

    expect(page.text).not.toContain('编辑');
    expect(page.text).not.toContain('采纳');
    expect(page.text).not.toContain('和 AI 改');
    expect(page.text).not.toContain('data-eid');
  });

  it('预渲染立即计入访问次数：无 JS 客户端也受 max_views 约束', async () => {
    const token = await createLink({ max_views: 1 });
    const first = await fetchPage(token);
    expect(first.status).toBe(200);
    expect(first.text).toContain('滇西七日');

    const second = await fetchPage(token);
    expect(second.status).toBe(410);
    expect(second.text).not.toContain('滇西七日');

    const api = await harness.request().get(`/api/public/plans/${token}`);
    expect(api.status).toBe(410);
    expect((api.body as { error: { details: { reason: string } } }).error.details.reason).toBe('max_views');
  });

  it('预渲染签发一次性查看凭证：同一浏览器预渲染 + SPA API 只计一次', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ max_views: 1 });
    expect(created.status).toBe(201);
    const token = String(created.body['token']);
    const linkId = String(created.body['id']);

    const page = await harness.request().get(`/s/${token}`).set('Accept', 'text/html');
    expect(page.status).toBe(200);
    const rawSetCookie = page.headers['set-cookie'];
    const setCookie = Array.isArray(rawSetCookie) ? String(rawSetCookie[0] ?? '') : String(rawSetCookie ?? '');
    expect(setCookie).toContain('tripatlas_share_view=');
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0] ?? '';
    expect(cookiePair).toContain('tripatlas_share_view=');

    const countOf = async (): Promise<number> => {
      const { rows } = await harness.db.query<{ view_count: number }>(
        'SELECT view_count FROM share_links WHERE id = ?',
        [linkId],
      );
      return Number(rows[0]?.view_count ?? 0);
    };
    expect(await countOf()).toBe(1);

    // SPA 随后用同一 Cookie 读取 DTO：跳过重复计数，并清除一次性凭证。
    const api = await harness.request().get(`/api/public/plans/${token}`).set('Cookie', cookiePair);
    expect(api.status).toBe(200);
    expect(String(api.headers['set-cookie'] ?? '')).toContain('Max-Age=0');
    expect(await countOf()).toBe(1);

    // 凭证已消费：重放或新请求都不再跳过计数，max_views=1 已用尽。
    const replay = await harness.request().get(`/api/public/plans/${token}`).set('Cookie', cookiePair);
    expect(replay.status).toBe(410);
    expect((replay.body as { error: { details: { reason: string } } }).error.details.reason).toBe('max_views');
    expect(await countOf()).toBe(1);
  });

  it('预渲染入口限流：同一 IP 超出窗口上限返回 429', async () => {
    const limitedHarness = await createHarness();
    try {
      for (let i = 0; i < 30; i += 1) {
        const response = await limitedHarness.request().get('/s/not-a-real-token');
        expect(response.status).toBe(404);
      }
      const limited = await limitedHarness.request().get('/s/not-a-real-token');
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
    } finally {
      await limitedHarness.cleanup();
    }
  });
});

/**
 * 取出 `<div id="root">` 的内层 HTML（配平扫描，正文里本身有嵌套 div）。
 *
 * @param html 完整 HTML。
 * @returns 根节点内层内容（找不到返回空串）。
 */
function rootInner(html: string): string {
  const openTag = '<div id="root">';
  const open = html.indexOf(openTag);
  if (open === -1) return '';
  const tagPattern = /<div\b|<\/div>/g;
  tagPattern.lastIndex = open;
  let depth = 0;
  let match: RegExpExecArray | null = tagPattern.exec(html);
  while (match) {
    if (match[0] === '</div>') {
      depth -= 1;
      if (depth === 0) return html.slice(open + openTag.length, match.index);
    } else {
      depth += 1;
    }
    match = tagPattern.exec(html);
  }
  return '';
}

describe('分享页预渲染与 SPA 外壳（不出现两份内容）', () => {
  let distDir: string;
  let shellHarness: Harness;
  let ownerToken = '';
  let planId = '';

  beforeAll(async () => {
    // 造一份「真实形状」的前端产物：`#root` 是空的，页面脚本由 index.html 引入。
    distDir = mkdtempSync(join(tmpdir(), 'tripatlas-share-dist-'));
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Tripatlas</title></head>' +
        '<body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
      'utf8',
    );
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("app");', 'utf8');

    shellHarness = await createHarness({ webDistDir: distDir });
    const owner = await registerUser(shellHarness, 'shell@example.com', 'password-123', '壳用户');
    ownerToken = owner.token;
    const plan = await shellHarness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: '外壳计划', destinations: ['腾冲'], headcount: 2 });
    planId = String(plan.body['id']);
    const version = await shellHarness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: tripPayload({ dayTitle: DAY1_TITLE }), source: 'import' });
    await shellHarness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions/${String(version.body['id'])}/activate`)
      .set('Authorization', `Bearer ${ownerToken}`);
  });

  afterAll(async () => {
    await shellHarness?.cleanup();
    rmSync(distDir, { recursive: true, force: true });
  });

  it('预渲染正文在 #root 内部，页面脚本仍在（前端挂载即整体接管）', async () => {
    const created = await shellHarness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(created.body['token']);

    const page = await shellHarness
      .request()
      .get(`/s/${token}`)
      .set('Accept', 'text/html');
    expect(page.status).toBe(200);

    const html = page.text;
    // 按 `<div` / `</div>` 配平取出 `#root` 的**内层 HTML**（正文里本身有嵌套 div）
    const insideRoot = rootInner(html);
    // ① 正文在根节点内部（服务端那份会被 React 整体替换，不会与前端并存）
    expect(insideRoot).toContain(DAY1_TITLE);
    // ② 原有的页面脚本与资源引用没被吃掉（否则前端根本不会启动）
    expect(html).toContain('<script type="module" src="/assets/app.js">');
    // ③ `<title>` 已被真实标题替换（微信 / 搜索读到的是行程名，不是站点名）
    expect(html).toMatch(/<title>[^<]*滇西七日[^<]*<\/title>/);
    expect(html).not.toContain('<title>Tripatlas</title>');
    // ④ 只有一份正文骨架：一个根节点、一份渲染器骨架
    // （`DAY1_TITLE` 会出现两次是正常的：一次是可见正文，一次是数据区 JSON 载荷）
    expect(html.split('<div id="root">').length - 1).toBe(1);
    expect(html.split('<div id="app"').length - 1).toBe(1);
  });

  it('标题与正文含 $$ / $` 等替换模式时不破坏外壳 HTML', async () => {
    const tricky = '折$$与$`特价';
    const plan = await shellHarness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: '注入测试', destinations: ['腾冲'], headcount: 2 });
    expect(plan.status).toBe(201);
    const trickyPlanId = String(plan.body['id']);
    const version = await shellHarness
      .request()
      .post(`/api/plans/${trickyPlanId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: tripPayload({ dayTitle: tricky, title: tricky }), source: 'import' });
    expect(version.status).toBe(201);
    await shellHarness
      .request()
      .post(`/api/plans/${trickyPlanId}/itinerary/versions/${String(version.body['id'])}/activate`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const created = await shellHarness
      .request()
      .post(`/api/plans/${trickyPlanId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(created.body['token']);

    const page = await shellHarness.request().get(`/s/${token}`).set('Accept', 'text/html');
    expect(page.status).toBe(200);
    const html = page.text;
    expect(html).toContain(`<title>${tricky}</title>`);
    expect(html).toContain(`<meta property="og:title" content="${tricky}">`);
    expect(html).toContain(tricky);
    expect(html.match(/<html/g)?.length).toBe(1);
    expect(html.match(/<\/html>/g)?.length).toBe(1);
    expect(html.split('<div id="root">').length - 1).toBe(1);
  });
});
