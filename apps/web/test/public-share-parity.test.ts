/**
 * fakeServer 公开分享与视图规则同源回归。
 * ---------------------------------------------------------------
 * - Web 测试桩的公开分享 DTO 直接复用核心白名单构造器，不再保留手写裁剪副本；
 * - 成员/版本视图与真实服务端共享同一套纯规则（owner 可见联系方式、归档字段校验）；
 * - 公开响应不得泄漏额度、账单、结算、票据路径或成员联系方式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildPublicPlanDTO } from '@tripatlas/core';

import { fakeServer, type FakeMember, type FakePlan, type FakeShareLink, type FakeVersion } from './support/fakeServer';

const NOW = '2031-06-01T00:00:00.000Z';
const PLAN_ID = 'plan_public_parity';

const DATA = {
  contract_version: '2.0',
  renderer_version: '1.5',
  title: '公开行程',
  meta: {
    travelers: 2,
    origin: '杭州',
    destinations: ['大理'],
    date_from: '2031-06-01',
    date_to: '2031-06-03',
    days: 3,
    nights: 2,
  },
  overview: {
    kpis: [
      { label: '预算估算', value: '¥1000' },
      { label: '行程天数', value: '3 天' },
    ],
    route: [{ name: '杭州', kind: 'origin' }],
    decisions: ['慢节奏'],
  },
  stays: [
    { city: '大理', nights: 2, price_range: '¥300', area: '古城', reason: '方便', hotels: ['客栈A'] },
  ],
  reminders: [{ category: '证件', content: '带身份证' }],
  days: [
    {
      day_no: 1,
      title: '第一天',
      date: '2031-06-01',
      place_keys: ['p1'],
      slots: { morning: '逛古城', afternoon: '', evening: '' },
      note: '日备注',
      meal_ids: [],
      timeline: [],
    },
  ],
  places: [{ key: 'p1', name: '苍山', type: 'spot' }],
  place_infos: {
    p1: {
      desc: '索道说明',
      ticket_note: '门票约 ¥40；开放 08:00-17:00',
      guide_url: 'https://example.test/guide',
    },
  },
  ratings: { p1: { score: '4.8', verdict: '必去', ticket: '¥40' } },
  meals: {},
  segments: [
    { id: 'seg1', day_no: 1, from_key: 'p1', to_key: 'p1', mode: 'road', cost_text: '约 ¥50' },
  ],
  transit_details: {},
  phases: [{ id: 'ph1', title: '阶段一', budget_total_low: 100, budget_total_high: 200 }],
  budget_items: [{ id: 'b1', item: '餐饮', category: '餐饮', low: 100, high: 200, note: '账单备注' }],
  // 敏感/非公开字段：白名单构造器不得带出。
  expenses: [{ id: 'exp-1', amount: 99900 }],
  settlements: [{ id: 'set-1', net: 100 }],
  payers: [{ id: 'payer-secret' }],
  receipts: ['/uploads/receipt.png'],
  contacts: [{ phone: '13800000000', email: 'part@example.com' }],
};

const MEMBERS: FakeMember[] = [
  {
    id: 'mem_owner',
    plan_id: PLAN_ID,
    user_id: 'u_owner',
    display_name: '张三',
    role: 'owner',
    contact: 'phone',
    contact_value: '13800000000',
    joined_at: NOW,
    status: 'active',
    seq: 1,
  },
  {
    id: 'mem_part',
    plan_id: PLAN_ID,
    user_id: 'u_part',
    display_name: '王五',
    role: 'participant',
    contact: 'email',
    contact_value: 'part@example.com',
    joined_at: NOW,
    status: 'active',
    seq: 2,
  },
  {
    id: 'mem_anon',
    plan_id: PLAN_ID,
    user_id: '',
    display_name: '匿名成员',
    role: 'participant',
    contact: 'none',
    joined_at: NOW,
    status: 'active',
    seq: 3,
  },
];

const PLAN: FakePlan = {
  id: PLAN_ID,
  owner_user_id: 'u_owner',
  name: '公开行程',
  subtitle: '副标题',
  origin: '杭州',
  destinations: ['大理'],
  headcount: 2,
  start_date: '2031-06-01',
  end_date: '2031-06-03',
  preferences: {},
  revision: 1,
  status: 'active',
  created_at: NOW,
  updated_at: NOW,
};

function version(id: string, versionNo: number, isActive: boolean, title: string): FakeVersion {
  return {
    id,
    plan_id: PLAN_ID,
    version_no: versionNo,
    source: 'manual',
    fingerprint: `fp-${id}`,
    contract_version: '2.0',
    renderer_version: '1.5',
    is_active: isActive,
    created_at: NOW,
    data: { ...DATA, title },
    phases: [],
  };
}

function link(
  token: string,
  overrides: Partial<FakeShareLink> & Pick<FakeShareLink, 'id' | 'include_budget' | 'show_members' | 'include_notes'>,
): FakeShareLink {
  return {
    plan_id: PLAN_ID,
    token,
    created_at: NOW,
    created_by: 'u_owner',
    view_count: 0,
    revoked: false,
    has_password: false,
    mode: 'latest',
    frozen_version_id: null,
    show_map: true,
    ...overrides,
  };
}

function collectKeys(value: unknown, keys: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      keys.add(key);
      collectKeys(item, keys);
    }
  }
  return keys;
}

async function getPublic(token: string): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/public/plans/${token}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

describe('fakeServer 公开分享与视图规则同源', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    fakeServer.seed({
      users: [
        {
          id: 'u_owner',
          email: 'owner@share.local',
          display_name: '张三',
          platform_role: 'user',
          status: 'active',
          created_at: NOW,
        },
        {
          id: 'u_part',
          email: 'part@share.local',
          display_name: '王五',
          platform_role: 'user',
          status: 'active',
          created_at: NOW,
        },
      ],
      members: MEMBERS,
      plans: [PLAN],
      versions: [version('ver_old', 0, false, '旧版行程'), version('ver_new', 1, true, '新版行程')],
      shareLinks: [
        link('tok_open', {
          id: 'share-open',
          include_budget: false,
          show_members: false,
          include_notes: false,
          show_map: false,
        }),
        link('tok_full', {
          id: 'share-full',
          include_budget: true,
          show_members: true,
          include_notes: true,
          show_map: true,
        }),
        link('tok_frozen', {
          id: 'share-frozen',
          include_budget: false,
          show_members: false,
          include_notes: false,
          mode: 'frozen',
          frozen_version_id: 'ver_old',
        }),
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('公开 DTO 与核心白名单构造器完全同源，且按链接开关裁剪', async () => {
    const open = await getPublic('tok_open');
    expect(open).toEqual(
      buildPublicPlanDTO({
        shareId: 'share-open',
        includeBudget: false,
        showMembers: false,
        includeNotes: false,
        showMap: false,
        generatedAt: NOW,
        plan: {
          name: PLAN.name,
          subtitle: PLAN.subtitle ?? null,
          origin: PLAN.origin,
          destinations: PLAN.destinations,
          headcount: PLAN.headcount,
          start_date: PLAN.start_date ?? null,
          end_date: PLAN.end_date ?? null,
          days: null,
          publicRoster: ['张三', '王五', '匿名成员'],
        },
        itinerary: {
          data: { ...DATA, title: '新版行程' },
          phases: [],
          contractVersion: '2.0',
          rendererVersion: '1.5',
        },
      }),
    );
    expect(Object.keys(open).sort()).toEqual(['itinerary', 'plan_public', 'public_meta']);
    const openMeta = open['public_meta'] as Record<string, unknown>;
    expect(openMeta).toMatchObject({
      show_map: false,
      includes_budget: false,
      show_members: false,
      include_notes: false,
      renderer_version: '1.5',
    });
    const openItinerary = open['itinerary'] as Record<string, unknown>;
    expect(openItinerary['title']).toBe('新版行程');
    expect(openItinerary['reminders']).toEqual([]);
    expect((openItinerary['days'] as Array<Record<string, unknown>>)[0]).not.toHaveProperty('note');
    const openJson = JSON.stringify(open);
    expect(openJson).not.toContain('预算估算');
    expect(openJson).not.toContain('price_range');
    expect(openJson).not.toContain('cost_text');
    expect(openJson).not.toContain('账单备注');
    expect(openJson).not.toContain('门票约');
    expect(openJson).not.toContain('日备注');
    expect(openJson).not.toContain('王五');
    expect(openJson).not.toContain('13800000000');
    expect(openJson).not.toContain('part@example.com');
  });

  it('完整配置展示预算/昵称/备注，但永不泄漏账单、结算或联系方式', async () => {
    const full = await getPublic('tok_full');
    expect(full['plan_public']).toMatchObject({
      members: [{ display_name: '张三' }, { display_name: '王五' }, { display_name: '匿名成员' }],
    });
    const itinerary = full['itinerary'] as Record<string, unknown>;
    expect(itinerary['reminders']).toEqual([{ category: '证件', content: '带身份证' }]);
    expect((itinerary['days'] as Array<Record<string, unknown>>)[0]?.['note']).toBe('日备注');
    expect((full['budget_items'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      item: '餐饮',
      category: '餐饮',
      low: 100,
      high: 200,
      note: '账单备注',
    });
    expect(JSON.stringify(full)).toContain('预算估算');
    const keys = collectKeys(full, new Set());
    for (const banned of [
      'expenses',
      'settlements',
      'transfers',
      'balances',
      'shares',
      'payer',
      'payers',
      'receipts',
      'contacts',
      'emails',
      'phones',
      'user_id',
      'contact_value',
    ]) {
      expect(keys.has(banned)).toBe(false);
    }
    const json = JSON.stringify(full);
    for (const secret of ['13800000000', 'part@example.com', '/uploads/', 'payer-secret', 'set-1']) {
      expect(json).not.toContain(secret);
    }
  });

  it('冻结链接只读取冻结版本，最新链接读取当前生效版本', async () => {
    const frozen = await getPublic('tok_frozen');
    expect((frozen['itinerary'] as Record<string, unknown>)['title']).toBe('旧版行程');
    const latest = await getPublic('tok_open');
    expect((latest['itinerary'] as Record<string, unknown>)['title']).toBe('新版行程');
  });

  it('成员列表按 owner 可见联系方式并输出匿名标记，与其他成员隐藏联系方式', async () => {
    const ownerToken = fakeServer.loginAs('owner@share.local').token;
    const ownerResp = await fetch(`/api/plans/${PLAN_ID}/members`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(ownerResp.status).toBe(200);
    const ownerRows = (await ownerResp.json()) as Array<Record<string, unknown>>;
    expect(ownerRows.find((row) => row['id'] === 'mem_part')).toMatchObject({
      contact_value: 'part@example.com',
      is_me: false,
      is_anonymous: false,
    });
    expect(ownerRows.find((row) => row['id'] === 'mem_anon')).toMatchObject({
      contact_value: null,
      is_anonymous: true,
    });

    const partToken = fakeServer.loginAs('part@share.local').token;
    const partResp = await fetch(`/api/plans/${PLAN_ID}/members`, {
      headers: { Authorization: `Bearer ${partToken}` },
    });
    expect(partResp.status).toBe(200);
    const partRows = (await partResp.json()) as Array<Record<string, unknown>>;
    expect(partRows.find((row) => row['id'] === 'mem_owner')).toMatchObject({
      contact_value: null,
      is_me: false,
    });
    expect(partRows.find((row) => row['id'] === 'mem_part')).toMatchObject({
      contact_value: null,
      is_me: true,
    });
  });

  it('行程版本摘要带共享归档字段与展示顺序', async () => {
    const ownerToken = fakeServer.loginAs('owner@share.local').token;
    const resp = await fetch(`/api/plans/${PLAN_ID}/itinerary`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { active: Record<string, unknown>; versions: Array<Record<string, unknown>> };
    expect(body.active).toMatchObject({
      id: 'ver_new',
      version_no: 1,
      display_order: 1,
      archive_kind: null,
      archive_name: null,
      archive_trigger: null,
      is_active: true,
      kind: 'version',
    });
    expect(body.versions.every((row) => 'display_order' in row && 'archive_kind' in row)).toBe(true);
  });
});
