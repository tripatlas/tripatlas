/**
 * 分享 DTO 白名单断言（分享接口的物理隔离 / 导出规格与往返无损 / 分享接口零账单字段）。
 *
 * 覆盖 分享接口的物理隔离 列出的 6 条自动化断言：
 * - 分享接口零账单字段-1 顶层字段集 ⊆ {budget_items, itinerary, plan_public, public_meta}
 * - 分享接口零账单字段-2 递归键扫描（禁键）
 * - 分享接口零账单字段-3 成员姓名扫描（show_members=false 时不得出现任何成员 display_name）
 * - 分享接口零账单字段-4 票据路径扫描（不得出现 /uploads/、/receipts/）
 * - 分享接口零账单字段-5 方法限制（POST/PUT/DELETE → 405）
 * - 分享接口零账单字段-6 撤销即时生效（撤销后 GET → 410）
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sha256 } from '../src/lib/crypto.js';
import { createHarness, registerUser, type Harness } from './helpers/harness.js';

/** 分享接口的物理隔离 的禁键正则。 */
const FORBIDDEN_KEY = /^(expenses?|settlements?|transfers?|balances?|shares|paid|due|net|payer|receipts?|contacts?|emails?|phones?)$/i;

/** 成员展示名（刻意取得独特，避免与行程内容重名）。 */
const OWNER_NAME = '孟长风';
const MEMBER_NAME = '林檎柠檬';

/** 预算项备注（刻意取得独特，用于断言 include_notes=false 时被剥掉）。 */
const BUDGET_NOTE = '含双早与接送机';

/** 行程载荷（只含行程域字段）。 */
const TRIP_PAYLOAD = {
  contract_version: '2.0',
  renderer_version: '1.5',
  title: '云南七日游',
  meta: {
    travelers: 2,
    origin: '昆明',
    destinations: ['西双版纳', '腾冲'],
    date_from: '2027-02-01',
    date_to: '2027-02-07',
    days: 7,
    nights: 6,
  },
  overview: {
    kpis: [{ label: '总天数', value: '7 天' }],
    route: [{ name: '昆明', kind: 'origin' }],
    decisions: ['除夕放在版纳最暖'],
  },
  stays: [{ city: '西双版纳', nights: 4 }],
  reminders: [{ category: '订票时机', content: '春节前出行需早订' }],
  days: [
    {
      day_no: 1,
      title: '2/1 抵达版纳',
      place_keys: ['p1'],
      slots: { morning: '抵达', afternoon: '入住', evening: '夜市' },
      note: '记得带防晒',
    },
  ],
  places: [{ key: 'p1', name: '告庄西双景', type: 'spot', lat: 22.0, lng: 100.9 }],
  place_infos: {},
  ratings: {},
  meals: {},
  segments: [],
  transit_details: {},
  budget_items: [{ id: 'b1', day_no: 1, category: '住宿', item: '酒店', low: 500, high: 1200, note: BUDGET_NOTE }],
};

/** 递归扫描：收集所有键名与所有字符串值。 */
function walk(node: unknown, keys: string[], strings: string[]): void {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, keys, strings);
    return;
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      keys.push(key);
      walk(value, keys, strings);
    }
    return;
  }
  if (typeof node === 'string') strings.push(node);
}

describe('分享 DTO 白名单（分享接口的物理隔离 / 分享接口零账单字段）', () => {
  let harness: Harness;
  let ownerToken: string;
  let memberToken: string;
  let planId: string;
  let memberId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', OWNER_NAME);
    ownerToken = owner.token;
    const member = await registerUser(harness, 'member@example.com', 'password-123', MEMBER_NAME);
    memberToken = member.token;

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: '云南七日游', destinations: ['西双版纳', '腾冲'], headcount: 2 });
    planId = String(created.body['id']);

    // 邀请成员 B 并接受（让成员名单里有两个**独特**的昵称）
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    const inviteToken = String(invitation.body['token']);
    const accepted = await harness
      .request()
      .post(`/api/invitations/${inviteToken}/accept`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ display_name: MEMBER_NAME });
    memberId = String(accepted.body['id']);

    // 写入并激活一个行程版本
    const version = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: TRIP_PAYLOAD, source: 'import', client_mutation_id: 'itin-1' });
    await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions/${version.body['id']}/activate`)
      .set('Authorization', `Bearer ${ownerToken}`);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('分享接口零账单字段-1 顶层字段集 ⊆ {budget_items, itinerary, plan_public, public_meta}', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: false });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    expect(response.status).toBe(200);
    expect(Object.keys(response.body as Record<string, unknown>).sort()).toEqual(
      ['budget_items', 'itinerary', 'plan_public', 'public_meta'].filter((key) =>
        Object.keys(response.body as Record<string, unknown>).includes(key),
      ).sort(),
    );
    for (const key of Object.keys(response.body as Record<string, unknown>)) {
      expect(['budget_items', 'itinerary', 'plan_public', 'public_meta']).toContain(key);
    }
  });

  it('分享接口零账单字段-2 递归键扫描：不存在任何禁键', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: true });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    const keys: string[] = [];
    const strings: string[] = [];
    walk(response.body, keys, strings);

    const offending = keys.filter((key) => FORBIDDEN_KEY.test(key));
    expect(offending, `分享响应出现禁键：${offending.join(', ')}`).toEqual([]);
  });

  it('分享接口零账单字段-3 成员姓名扫描：show_members=false 时不得出现任何成员 display_name', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: false });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    const keys: string[] = [];
    const strings: string[] = [];
    walk(response.body, keys, strings);

    expect(strings).not.toContain(OWNER_NAME);
    expect(strings).not.toContain(MEMBER_NAME);
    expect((response.body['plan_public'] as Record<string, unknown>)['members']).toBeUndefined();
  });

  it('分享接口零账单字段-3b show_members=true 时成员昵称只允许出现在 plan_public.members[].display_name', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: true });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    const planPublic = response.body['plan_public'] as { members?: { display_name: string }[] };
    expect(planPublic.members).toBeDefined();
    const names = (planPublic.members ?? []).map((member) => member.display_name);
    expect(names).toContain(MEMBER_NAME);
    // 昵称项里**只有** display_name 一个键（无 id / 无联系方式 / 无财务）
    for (const member of planPublic.members ?? []) {
      expect(Object.keys(member)).toEqual(['display_name']);
    }
  });

  it('分享接口零账单字段-4 票据扫描：响应中不存在 /uploads/ 与 /receipts/ 路径片段', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: true });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('/uploads/');
    expect(serialized).not.toContain('/receipts/');
  });

  it('include_budget=false 时 budget_items 键整个不存在', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: false, show_members: false });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    expect(Object.keys(response.body as Record<string, unknown>)).not.toContain('budget_items');
  });

  it('include_notes=false 时预算项备注被剥掉（不留 note 键）', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: false, include_notes: false });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    expect(response.status).toBe(200);
    // 备注文本整体不出现（不是空串占位）。
    expect(JSON.stringify(response.body)).not.toContain(BUDGET_NOTE);
    // budget_items 存在，但元素没有 note 键。
    const budgetItems = response.body['budget_items'] as Record<string, unknown>[];
    expect(Array.isArray(budgetItems)).toBe(true);
    expect(budgetItems.length).toBeGreaterThan(0);
    for (const item of budgetItems) {
      expect(Object.keys(item)).not.toContain('note');
    }
  });

  it('include_notes=true 时预算项备注保留', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ include_budget: true, show_members: false, include_notes: true });
    const token = String(link.body['token']);

    const response = await harness.request().get(`/api/public/plans/${token}`);
    expect(response.status).toBe(200);
    const budgetItems = response.body['budget_items'] as { note?: string }[];
    expect(budgetItems[0]?.note).toBe(BUDGET_NOTE);
  });

  it('分享接口零账单字段-5 方法限制：分享接口只注册 GET，其它方法 → 405', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(link.body['token']);

    for (const method of ['post', 'put', 'delete', 'patch'] as const) {
      const response = await harness.request()[method](`/api/public/plans/${token}`).send({});
      expect(response.status, `${method} 应当被拒绝`).toBe(405);
      expect((response.body as { error: { code: string } }).error.code).toBe('METHOD_NOT_ALLOWED');
    }
  });

  it('分享接口零账单字段-6 撤销即时生效：撤销后 GET → 410 LINK_REVOKED', async () => {
    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(link.body['token']);
    const linkId = String(link.body['id']);

    expect((await harness.request().get(`/api/public/plans/${token}`)).status).toBe(200);

    const revoked = await harness
      .request()
      .delete(`/api/plans/${planId}/share-links/${linkId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(revoked.status).toBe(204);

    const after = await harness.request().get(`/api/public/plans/${token}`);
    expect(after.status).toBe(410);
    expect((after.body as { error: { code: string } }).error.code).toBe('LINK_REVOKED');
  });

  it('分享链接列表向创建者返回可复制的 token，但绝不返回 token_hash', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});

    const response = await harness
      .request()
      .get(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(200);
    const items = response.body as { id: string; token: string | null }[];
    const link = items.find((item) => item.id === created.body['id']);
    expect(link?.token).toBe(String(created.body['token']));

    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('token_hash');
    expect(serialized).not.toContain('token_ciphertext');
  });

  it('匿名分享接口不返回 token 或 token 哈希', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(created.body['token']);
    const response = await harness.request().get(`/api/public/plans/${token}`);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain('"token"');
    expect(serialized).not.toContain('token_hash');
    expect(serialized).not.toContain('token_ciphertext');
  });

  it('分享令牌只按加盐 HMAC 存储，未加盐裸 sha256 哈希不再可读', async () => {
    const created = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    const token = String(created.body['token']);
    const linkId = String(created.body['id']);
    const stored = await harness.db.query<{ token_hash: string }>(
      'SELECT token_hash FROM share_links WHERE id = ?',
      [linkId],
    );
    expect(stored.rows[0]?.token_hash.startsWith('v1$')).toBe(true);
    expect(stored.rows[0]?.token_hash).not.toBe(sha256(token));

    await harness.db.exec('UPDATE share_links SET token_hash = ? WHERE id = ?', [sha256(token), linkId]);
    const legacy = await harness.request().get(`/api/public/plans/${token}`);
    expect(legacy.status).toBe(404);
  });

  it('participant 无权管理分享链接（share:manage）', async () => {
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(response.status).toBe(403);
    expect((response.body as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    expect(memberId).toBeTruthy();
  });
});
