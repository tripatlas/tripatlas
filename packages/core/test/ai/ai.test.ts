import { describe, expect, it } from 'vitest';

import {
  buildPlatformEditPrompt,
  buildPlatformGenerationPrompt,
  parseGenerationOutput,
  type PlatformPromptPlan,
} from '../../src/ai/index.js';
import { createEmptyTrip } from '../../src/contract/empty-trip.js';

const PLAN: PlatformPromptPlan = {
  title: '云岭两日',
  origin: '杭州',
  destinations: ['云岭'],
  date_from: '2031-05-01',
  date_to: '2031-05-02',
  days: 2,
  travelers: 2,
  budget_min_yuan: 2000,
  budget_max_yuan: 4000,
  preferences: ['慢节奏'],
  member_roles: ['成人'],
  accommodation_standard: '舒适',
  must_visit: ['古村'],
  avoid: ['夜爬'],
  special_needs: '',
  notes: '想看日出',
};

function trip(days = 2): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '模型给的标题',
    meta: { travelers: 9, origin: '错误出发地', destinations: ['错误'], date_from: '', date_to: '', days: 9, nights: 9 },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: Array.from({ length: days }, (_, i) => ({
      day_no: i + 1,
      title: `D${i + 1}`,
      place_keys: ['p1'],
      slots: { morning: '出发', afternoon: '游览', evening: '休息' },
    })),
    places: [
      { key: 'p1', name: '古村', type: 'spot', lat: 30.1, lng: 120.2, crs: 'gcj02' },
      { key: 'p2', name: '无坐标标记', type: 'spot', lat: 30.2, lng: 120.3 },
    ],
    place_infos: {},
    ratings: { p1: { place_key: 'p1', verdict: '必去' } },
    meals: { m1: { id: 'm1', day_no: 1, slot: 'breakfast', text: '早餐' } },
    segments: [],
    transit_details: {},
    budget_items: [{ id: 'b1', day_no: 1, category: '餐饮', item: '餐费', low: 100, high: 200, count_basis: 'per_person', node_key: 'd1-spot-p1' }],
  };
}

describe('平台内 AI 提示词与输出校验', () => {
  it('提示词包含计划资料与天数硬约束，但不包含账目字段要求', () => {
    const prompt = buildPlatformGenerationPrompt({ plan: PLAN, extra_requirements: '少走路' });
    expect(prompt).toContain('云岭两日');
    expect(prompt).toContain('必须正好输出 2 个行程日');
    expect(prompt).toContain('少走路');
    expect(prompt).toContain('不要编造');
    expect(prompt).not.toContain('expenses');
    expect(prompt).toContain('只输出一个 JSON 对象');
  });

  it('整份改写提示词包含基准版本、当前行程与完整天数约束', () => {
    const current = trip();
    current['title'] = '当前版本标题';
    const prompt = buildPlatformEditPrompt({
      plan: PLAN,
      version_no: 3,
      current_trip: current,
      extra_requirements: '第二天下午改去古村骑行',
    });
    expect(prompt).toContain('【当前行程（基准版本 v3）】');
    expect(prompt).toContain('当前版本标题');
    expect(prompt).toContain('第二天下午改去古村骑行');
    expect(prompt).toContain('全部 2 个行程日');
    expect(prompt).toContain('未要求修改');
    expect(prompt).toContain('【输出格式】');
    expect(prompt).not.toContain('expenses');
  });

  it('接受纯 JSON、代码围栏与前后说明；包装里的 trip 会被取出', () => {
    for (const raw of [
      JSON.stringify({ trip: trip() }),
      '```json\n' + JSON.stringify({ trip: trip() }) + '\n```',
      '好的，结果如下：\n' + JSON.stringify({ trip: trip() }) + '\n请查收。',
    ]) {
      const result = parseGenerationOutput(raw, { plan: PLAN });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.payload.days).toHaveLength(2);
        // 计划资料是权威输入，模型写错的 meta 会被覆盖。
        expect(result.payload.meta.travelers).toBe(2);
        expect(result.payload.meta.origin).toBe('杭州');
        expect(result.payload.meta.days).toBe(2);
        expect(result.payload.contract_version).toBe('2.0');
      }
    }
  });

  it('缺 crs 的坐标被移除并提示，不被默认当作 GCJ-02 接收', () => {
    const result = parseGenerationOutput(JSON.stringify({ trip: trip() }), { plan: PLAN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const places = result.payload.places;
    const marked = places.find((p) => p.key === 'p1');
    const unmarked = places.find((p) => p.key === 'p2');
    expect(marked?.lat).toBe(30.1);
    expect(marked?.crs).toBe('gcj02');
    expect(unmarked?.lat).toBeUndefined();
    expect(unmarked?.lng).toBeUndefined();
    expect(result.issues.some((issue) => issue.code === 'COORDINATES_DROPPED')).toBe(true);
  });

  it('显式 wgs84 坐标保留给入口统一纠偏', () => {
    const raw = trip();
    (raw['places'] as Array<Record<string, unknown>>)[0]!['crs'] = 'WGS-84';
    const result = parseGenerationOutput(JSON.stringify({ trip: raw }), { plan: PLAN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload.places.find((p) => p.key === 'p1')?.crs).toBe('wgs84');
  });

  it('契约外字段被丢弃并记提示', () => {
    const raw = trip();
    raw['tips'] = ['不该进入'];
    const result = parseGenerationOutput(JSON.stringify({ trip: raw }), { plan: PLAN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect('tips' in result.payload).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'UNKNOWN_FIELDS_DROPPED')).toBe(true);
  });

  it('天数不符、缺少时段、非法预算、非法枚举均被拒绝', () => {
    expect(parseGenerationOutput(JSON.stringify({ trip: trip(3) }), { plan: PLAN }).ok).toBe(false);
    expect(parseGenerationOutput('这不是 JSON', { plan: PLAN }).ok).toBe(false);

    const missingSlot = trip();
    (missingSlot['days'] as Array<Record<string, unknown>>)[0]!['slots'] = { morning: '出发', afternoon: ' ', evening: '休息' };
    expect(parseGenerationOutput(JSON.stringify({ trip: missingSlot }), { plan: PLAN }).ok).toBe(false);

    const badBudget = trip();
    (badBudget['budget_items'] as Array<Record<string, unknown>>)[0]!['high'] = 50;
    expect(parseGenerationOutput(JSON.stringify({ trip: badBudget }), { plan: PLAN }).ok).toBe(false);

    const badRating = trip();
    (badRating['ratings'] as Record<string, Record<string, unknown>>)['p1']!['verdict'] = '随便';
    expect(parseGenerationOutput(JSON.stringify({ trip: badRating }), { plan: PLAN }).ok).toBe(false);
  });

  it('未定义的地点引用、孤立口碑与无效预算节点会被自动修复并记提示', () => {
    const raw = trip();
    const days = raw['days'] as Array<Record<string, unknown>>;
    days[0]!['place_keys'] = ['p1', 'ghost-place'];
    (raw['ratings'] as Record<string, unknown>)['ghost-place'] = { place_key: 'ghost-place', verdict: '必去' };
    raw['segments'] = [
      { id: 'seg-ok', day_no: 1, mode: 'city', from_key: 'p1', to_key: 'p1' },
      { id: 'seg-bad', day_no: 1, mode: 'city', from_key: 'p1', to_key: 'ghost-place' },
    ];
    const budget = raw['budget_items'] as Array<Record<string, unknown>>;
    budget[0]!['node_key'] = 'bad-node';
    budget.push({
      id: 'b-invalid-day',
      day_no: 9,
      category: '餐饮',
      item: '夜宵',
      low: 10,
      high: 20,
      count_basis: 'per_person',
      node_key: 'd9-spot-p1',
    });

    const result = parseGenerationOutput(JSON.stringify({ trip: raw }), { plan: PLAN });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const payload = result.payload as unknown as Record<string, unknown>;
    expect((payload['days'] as Array<Record<string, unknown>>)[0]!['place_keys']).toEqual(['p1']);
    expect('ghost-place' in (payload['ratings'] as Record<string, unknown>)).toBe(false);
    expect((payload['segments'] as Array<Record<string, unknown>>).map((segment) => segment['id'])).toEqual(['seg-ok']);
    expect((payload['budget_items'] as Array<Record<string, unknown>>).map((item) => item['id'])).toEqual(['b1']);
    expect((payload['budget_items'] as Array<Record<string, unknown>>)[0]!['node_key']).toBe('');
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'XREF_UNKNOWN_PLACE_REMOVED',
        'XREF_UNKNOWN_SEGMENT_REMOVED',
        'XREF_ORPHAN_RATING_REMOVED',
        'XREF_INVALID_BUDGET_DAY_REMOVED',
        'XREF_UNKNOWN_BUDGET_NODE_CLEARED',
      ]),
    );
  });
});

describe('空行程骨架', () => {
  it('空行程无任何天 / 地点 / 预算，首版草稿以它为基线', () => {
    const empty = createEmptyTrip('x');
    expect(empty.days).toEqual([]);
    expect(empty.places).toEqual([]);
    expect(empty.budget_items).toEqual([]);
    expect(empty.meta.days).toBe(0);
  });
});
