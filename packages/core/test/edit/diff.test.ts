import { describe, expect, it } from 'vitest';

import { diffTrips } from '../../src/edit/diff.js';
import type { TripData } from '../../src/types/index.js';

function buildTrip(): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '云岭两日',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2031-05-01',
        title: '抵达云岭',
        place_keys: ['p1'],
        slots: { morning: '出发', afternoon: '古村', evening: '休息' },
        meal_ids: ['m1'],
      },
      {
        day_no: 2,
        date: '2031-05-02',
        title: '山谷徒步',
        place_keys: ['p2'],
        slots: { morning: '山谷', afternoon: '返回', evening: '休息' },
        meal_ids: ['m2'],
      },
    ],
    places: [
      { key: 'p1', name: '古村', type: 'spot' },
      { key: 'p2', name: '山谷', type: 'spot' },
      { key: 'p3', name: '湖泊', type: 'spot' },
    ],
    place_infos: { p1: { desc: '老村子' } },
    ratings: { p1: { place_key: 'p1', verdict: '必去' } },
    meals: {
      m1: { id: 'm1', day_no: 1, slot: 'breakfast', text: '面馆早餐' },
      m2: { id: 'm2', day_no: 2, slot: 'lunch', text: '路餐' },
    },
    segments: [
      { id: 's1', day_no: 1, mode: 'road', from_key: 'p1', to_key: 'p2' },
    ],
    transit_details: {},
    budget_items: [
      { id: 'b1', day_no: 1, category: '住宿', item: '客栈', low: 300, high: 500 },
      { id: 'b2', day_no: 2, category: '餐饮', item: '餐费', low: 100, high: 150 },
    ],
  };
}

describe('diffTrips 行程差异引擎', () => {
  it('完全相同的行程没有变化', () => {
    const diff = diffTrips(buildTrip(), buildTrip());
    expect(diff.has_changes).toBe(false);
    expect(diff.changed_day_nos).toEqual([]);
    expect(diff.sections).toEqual([]);
    expect(diff.days.every((day) => !day.changed)).toBe(true);
  });

  it('按天给出原值 → 新值：时段、餐食、地点、交通', () => {
    const after = buildTrip();
    after.days[0]!.slots.afternoon = '古村 + 湖泊';
    after.days[0]!.place_keys = ['p1', 'p3'];
    after.meals['m1']!.text = '客栈早餐';
    after.segments[0]!.mode = 'city';

    const diff = diffTrips(buildTrip(), after);
    expect(diff.has_changes).toBe(true);
    expect(diff.changed_day_nos).toEqual([1]);
    const day1 = diff.days.find((day) => day.day_no === 1)!;
    expect(day1.changed).toBe(true);
    expect(day1.lines).toContainEqual(expect.objectContaining({ kind: 'value', label: '下午', before: '古村', after: '古村 + 湖泊' }));
    expect(day1.lines).toContainEqual(expect.objectContaining({ kind: 'value', label: '早餐', before: '面馆早餐', after: '客栈早餐' }));
    expect(day1.lines).toContainEqual(expect.objectContaining({ kind: 'added', label: '新增地点', after: '湖泊' }));
    expect(day1.lines).toContainEqual(
      expect.objectContaining({ kind: 'value', label: '交通 · 古村 → 山谷 · 方式', before: '城际公路', after: '市内接驳' }),
    );
    expect(day1.lines.find((line) => line.label === '下午')?.targets).toEqual({
      before: { kind: 'day', day_no: 1, part: 'slot', slot: 'afternoon' },
      after: { kind: 'day', day_no: 1, part: 'slot', slot: 'afternoon' },
    });
    expect(day1.lines.find((line) => line.label.includes('交通'))?.targets?.after).toEqual({
      kind: 'segment',
      day_no: 1,
      segment_id: 's1',
    });
    expect(diff.days.find((day) => day.day_no === 2)!.changed).toBe(false);
  });

  it.each([
    { caseName: '新增', before: undefined, after: '携带雨具', sides: ['after'] },
    { caseName: '修改', before: '携带外套', after: '携带雨具', sides: ['before', 'after'] },
    { caseName: '清空', before: '携带外套', after: '', sides: ['before'] },
  ])('$caseName 当天备注只定位有原文的查看侧', ({ before, after, sides }) => {
    const base = buildTrip();
    if (before !== undefined) base.days[0]!.note = before;
    const draft = buildTrip();
    draft.days[0]!.note = after;

    expect(diffTrips(base, draft).days[0]?.lines).toEqual([{
      kind: 'value',
      label: '备注',
      before: before ?? '',
      after,
      targets: Object.fromEntries(sides.map((side) => [side, { kind: 'day', day_no: 1, part: 'note' }])),
    }]);
  });

  it('预算逐项与合计给出金额区间', () => {
    const after = buildTrip();
    after.budget_items[0]!.high = 650;
    after.budget_items.push({ id: 'b3', day_no: 2, category: '门票', item: '景区票', low: 80, high: 120 });

    const diff = diffTrips(buildTrip(), after);
    const budget = diff.sections.find((section) => section.key === 'budget')!;
    expect(budget.lines).toContainEqual(expect.objectContaining({
      kind: 'value',
      label: '预算 · 第 1 天 · 住宿 · 客栈',
      before: '300–500 元',
      after: '300–650 元',
      targets: {
        before: { kind: 'budget', part: 'item', id: 'b1' },
        after: { kind: 'budget', part: 'item', id: 'b1' },
      },
    }));
    expect(budget.lines).toContainEqual(expect.objectContaining({
      kind: 'added',
      label: '预算 · 第 2 天 · 门票 · 景区票',
      after: '80–120 元',
      targets: { after: { kind: 'budget', part: 'item', id: 'b3' } },
    }));
    expect(budget.lines).toContainEqual(expect.objectContaining({
      kind: 'value',
      label: '预算合计',
      before: '400–650 元',
      after: '480–920 元',
      targets: {
        before: { kind: 'budget', part: 'total' },
        after: { kind: 'budget', part: 'total' },
      },
    }));
  });

  it('预算项归属变化与内部字段：可见变化成行，node_key / count_basis 不入文案差异', () => {
    const after = buildTrip();
    after.budget_items[0]!.item = '江景客栈';
    after.budget_items[0]!.count_basis = 'per_group';
    const diff = diffTrips(buildTrip(), after);
    const budget = diff.sections.find((section) => section.key === 'budget')!;
    expect(budget.lines).toContainEqual(expect.objectContaining({
      kind: 'value',
      label: '预算项归属',
      before: '第 1 天 · 住宿 · 客栈',
      after: '第 1 天 · 住宿 · 江景客栈',
    }));

    const structuralOnly = buildTrip();
    structuralOnly.budget_items[0]!.count_basis = 'per_group';
    expect(diffTrips(buildTrip(), structuralOnly).has_changes).toBe(false);
  });

  it('预算项按语义键对齐：前面插入新项导致 id 顺延，不把后面的项误报成变更', () => {
    const before = buildTrip();
    const after = buildTrip();
    const first = after.budget_items[0]!;
    const inserted = {
      ...first,
      id: 'b1',
      day_no: 1,
      category: '当地交通' as const,
      item: '新增打车',
      low: 30,
      high: 30,
      node_key: 'd1-seg-new',
    };
    after.budget_items = [
      inserted,
      ...after.budget_items.map((item, index) => ({ ...item, id: `b${index + 2}` })),
    ];
    const diff = diffTrips(before, after);
    const budget = diff.sections.find((section) => section.key === 'budget')!;
    expect(budget.lines.some((line) => line.kind === 'added' && line.label.includes('新增打车'))).toBe(true);
    // 原有预算项只改 id，不应出现“移除 + 新增”的错位。
    expect(budget.lines.filter((line) => line.kind === 'removed')).toHaveLength(0);
    expect(
      budget.lines.some(
        (line) => line.kind === 'added' && !line.label.includes('新增打车'),
      ),
    ).toBe(false);
  });

  it('交通不再比较已移除的路段名，改前信息由路线与字段定位', () => {
    const after = buildTrip();
    after.segments[0]!.how = '坐班车';
    const diff = diffTrips(buildTrip(), after);
    const day1 = diff.days.find((day) => day.day_no === 1)!;
    expect(day1.lines).toContainEqual(expect.objectContaining({
      kind: 'value',
      label: '交通 · 古村 → 山谷 · 怎么坐',
      before: '',
      after: '坐班车',
      targets: {
        before: { kind: 'segment', day_no: 1, segment_id: 's1', openDetails: true },
        after: { kind: 'segment', day_no: 1, segment_id: 's1', openDetails: true },
      },
    }));
  });

  it('覆盖住宿、提醒、口碑、地点详情等非按天变化', () => {
    const after = buildTrip();
    after.stays = [{ city: '云岭', nights: 1, area: '古村口', price_range: '300–600' }];
    after.reminders = [{ category: '订票时机', content: '提前三天' }];
    after.ratings['p1']!.verdict = '可跳过';
    after.place_infos['p1']!.food = '米线';
    after.place_infos['p2'] = { desc: '徒步起点' };

    const diff = diffTrips(buildTrip(), after);
    const keys = diff.sections.map((section) => section.key);
    expect(keys).toEqual(expect.arrayContaining(['stays', 'reminders', 'ratings', 'place_infos']));
    expect(diff.sections.find((section) => section.key === 'ratings')!.lines).toContainEqual(expect.objectContaining({
      kind: 'value',
      label: '口碑 · 古村 · 取舍',
      before: '必去',
      after: '可跳过',
      targets: {
        before: { kind: 'place', key: 'p1', openDetails: true },
        after: { kind: 'place', key: 'p1', openDetails: true },
      },
    }));
    expect(diff.sections.find((section) => section.key === 'place_infos')!.lines).toContainEqual(expect.objectContaining({
      kind: 'added',
      label: '地点详情 · 古村 · 吃什么',
      after: '米线',
      targets: { after: { kind: 'place', key: 'p1', openDetails: true } },
    }));
    expect(diff.sections.find((section) => section.key === 'reminders')!.lines).toContainEqual(expect.objectContaining({
      kind: 'added',
      label: '提醒 · 订票时机',
      after: '提前三天',
      targets: { after: { kind: 'reminder', index: 0 } },
    }));
  });

  it('新增与删除整天分别成行', () => {
    const after = buildTrip();
    after.days = [after.days[0]!, { ...after.days[1]!, day_no: 3, title: '返程' }];
    const diff = diffTrips(buildTrip(), after);
    const added = diff.days.find((day) => day.day_no === 3)!;
    expect(added.added).toBe(true);
    expect(added.lines[0]).toEqual({
      kind: 'added',
      label: '新增一天',
      after: '返程',
      targets: { after: { kind: 'day', day_no: 3, part: 'day' } },
    });
    const removed = diff.days.find((day) => day.day_no === 2)!;
    expect(removed.removed).toBe(true);
  });
});
