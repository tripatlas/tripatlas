import { describe, expect, it } from 'vitest';
import { buildReusableRoute, compileTrip, routeEndDate, type Trip } from '../../src/trip/index.js';

const cost = { low: 45, high: 66, basis: 'per_person' as const, note: '私密价格备注' };
const source: Trip = {
  v: 1, title: '私密标题', summary: ['私密总结'],
  places: {
    home: { name: '上海', type: 'city' },
    old: { name: '杭州', type: 'city', tips: { note: '私密攻略' }, ticket: cost },
    unused: { name: '私密地点', type: 'hotel' },
  },
  days: [
    { title: '私密日标题', note: '私密笔记', steps: [{ id: 'old1', place: 'old', do: '湖边漫步',
      move: { from: 'home', how: '高铁出发', mode: 'rail', cost, alert: '私密提醒' } }],
      night: { area: 'old', cost, note: '私密住宿' }, meals: { lunch: { text: '私密餐食', cost } } },
    { title: '返程', steps: [{ id: 'old2', place: 'home', do: '回家', move: { mode: 'air', how: '航班' } }] },
  ],
  extras: [{ ...cost, label: '私密额外费用' }],
};

describe('独立路线投影', () => {
  it.each([[false, false], [true, false], [false, true], [true, true]])('预算 %s 和公开说明 %s 独立可选', (includeBudget, includeDescriptions) => {
    const original = structuredClone(source);
    const route = buildReusableRoute(original, { title: '新路线', includeBudget, includeDescriptions });
    const serialized = JSON.stringify(route);
    expect(serialized).not.toMatch(/私密|old|unused/);
    expect(serialized.includes('湖边漫步')).toBe(includeDescriptions);
    expect(serialized.includes('高铁出发')).toBe(includeDescriptions);
    expect(serialized.includes('66')).toBe(includeBudget);
    expect(buildReusableRoute(route, { title: route.title, includeBudget: true, includeDescriptions: true })).toEqual(route);
    const { view, issues } = compileTrip(route, { title: route.title, origin: '上海', destinations: ['杭州'], days: 2, date_from: '2032-02-29', travelers: 1 });
    expect(issues.filter(i => i.severity === 'blocking')).toEqual([]);
    expect(view.days[1]?.date).toBe('2032-03-01');
    expect(view.budget_items.length).toBe(includeBudget ? 5 : 0);
    expect(Boolean(view.stays[0]?.price_range)).toBe(includeBudget);
    route.days[0]!.steps[0]!.do = '新活动';
    route.places['p1']!.name = '新地点';
    route.days[0]!.night!.cost.low = 9;
    expect(original).toEqual(source);
  });

  it('日期含首尾，跨年、闰日，不接受自动滚动的非法日期', () => {
    expect(routeEndDate('2032-02-28', 2)).toBe('2032-02-29');
    expect(routeEndDate('2031-12-31', 3)).toBe('2032-01-02');
    expect(() => routeEndDate('2031-02-29', 1)).toThrow();
    expect(() => routeEndDate('2031-02-28', 0)).toThrow();
    expect(routeEndDate('2031-01-01', 365)).toBe('2031-12-31');
    expect(() => routeEndDate('2031-01-01', 366)).toThrow(/365/);
  });
});
