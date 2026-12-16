/**
 * 同源渲染回归测试。
 * ---------------------------------------------------------------
 * 【核心承诺】App 里看到的 = AI 侧预览的 = 导出的 HTML。
 *
 * 本测试断言：把 `TripSurface` 挂载到 DOM 后，其内容与共享包
 * `renderTripHtml` 产出的文档**逐字节一致**（侧栏、指纹声明、数据区）。
 * 一旦有人在 React 侧「重画」行程 HTML，本测试必然失败。
 */

import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { renderTripHtml } from '@tripatlas/shared/renderer';
import { TripSurface } from '../src/components/TripSurface';
import { buildEmptyTrip } from '../src/lib/emptyTrip';



/** 构造一份最小但非空的行程数据。 */
function buildSampleTrip(): ReturnType<typeof buildEmptyTrip> {
  const trip = buildEmptyTrip('测试行程');
  trip.subtitle = '杭州出发 · 2 天 1 晚';
  trip.meta = {
    travelers: 2,
    origin: '杭州',
    destinations: ['云岭'],
    date_from: '2031-05-01',
    date_to: '2031-05-02',
    days: 2,
    nights: 1,
  };
  trip.days = [
    {
      day_no: 1,
      date: '2031-05-01',
      title: '2/5 杭州 → 黄山',
      place_keys: ['csx', 'gz'],
      slots: { morning: '飞往黄山', afternoon: '入住', evening: '逛夜市' },
    },
    {
      day_no: 2,
      date: '2031-05-02',
      title: '2/6 黄山',
      place_keys: ['gz'],
      slots: { morning: '热带花卉园', afternoon: '自由活动', evening: '返程' },
    },
  ];
  trip.places = [
    { key: 'csx', name: '杭州黄花国际机场', lat: 28.18855, lng: 113.226041, crs: 'gcj02', type: 'air' },
    { key: 'gz', name: '云岭·听松客栈（住宿）', lat: 22.008005, lng: 100.822412, crs: 'gcj02', type: 'hotel' },
  ];
  trip.segments = [
    {
      id: 's1',
      day_no: 1,
      mode: 'air',
      from_key: 'csx',
      to_key: 'gz',
      name: '杭州 → 黄山',
      duration: '2h40',
      cost_text: '¥900–1760/人',
    },
  ];
  trip.budget_items = [
    { id: 'b1', day_no: 1, category: '城际交通', item: '杭州→黄山', low: 1800, high: 3520, count_basis: 'per_person', node_key: 'd1-seg-s1' },
    { id: 'b2', day_no: 1, category: '住宿', item: '云岭·听松客栈', low: 400, high: 800, count_basis: 'per_group', node_key: 'd1-spot-gz' },
  ];
  return trip;
}

describe('同源渲染', () => {
  it('挂载后的侧栏内容与共享包产物逐字节一致', () => {
    const data = buildSampleTrip();
    const sharedHtml = renderTripHtml(data);
    const sharedDoc = new DOMParser().parseFromString(sharedHtml, 'text/html');

    const { container } = render(<TripSurface data={data} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host');
    expect(host).not.toBeNull();

    // ★ 侧栏内容必须与共享包完全相同（不允许 React 重画）。
    // 挂载后 `annotateEditableAnchors` 会给 DOM 追加稳定锚点 `data-eid`
    // （DOM 侧投影层，不属于渲染产物、也不改变任何内容/可见性）。
    // 剥掉这一个属性后再比，其余仍逐字节一致 → 依然证明没有任何 React 重画。
    const mountedSideHtml = (host?.querySelector('#side')?.innerHTML ?? '').replace(
      / data-eid="[^"]*"/g,
      '',
    );
    expect(mountedSideHtml).toBe(sharedDoc.querySelector('#side')?.innerHTML);

    // 骨架声明（指纹 / 版本）必须一致。
    const mountedApp = host?.querySelector('#app');
    const sharedApp = sharedDoc.querySelector('#app');
    expect(mountedApp?.getAttribute('data-fingerprint')).toBe(
      sharedApp?.getAttribute('data-fingerprint'),
    );
    expect(mountedApp?.getAttribute('data-contract-version')).toBe(
      sharedApp?.getAttribute('data-contract-version'),
    );
    expect(mountedApp?.getAttribute('data-renderer-version')).toBe(
      sharedApp?.getAttribute('data-renderer-version'),
    );

    // 数据区 JSON 必须一致。
    expect(host?.querySelector('#trip-data')?.textContent).toBe(
      sharedDoc.querySelector('#trip-data')?.textContent,
    );
  });

  it('渲染器 CSS 被加上宿主作用域，不会污染 App 外壳', () => {
    const data = buildSampleTrip();
    const { container } = render(<TripSurface data={data} />);
    const style = container.querySelector('style[data-testid="trip-scoped-css"]');
    const css = style?.textContent ?? '';

    expect(css).toContain('.trip-render-host');
    // 通配与 body 规则必须被作用域化，不能出现裸的 `html,body{`。
    expect(css).not.toMatch(/(^|})\s*html\s*,\s*body\s*\{/);
    expect(css).not.toMatch(/(^|})\s*body\s*\{/);
  });

  it('地图数据由渲染器输出（前端不另算一份）', () => {
    const data = buildSampleTrip();
    const { container } = render(<TripSurface data={data} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host');
    const mapScript = host?.querySelector('#trip-map-data');
    expect(mapScript).not.toBeNull();

    const payload = JSON.parse(mapScript?.textContent ?? '{}') as {
      coordinate_system: string;
      places: Array<{ key: string }>;
      segments: Array<{ mode: string }>;
      mode_colors: Record<string, string>;
    };
    expect(payload.coordinate_system).toBe('GCJ-02');
    expect(payload.places.map((place) => place.key)).toEqual(['csx', 'gz']);
    expect(payload.mode_colors.air).toBe('#2563eb');
    expect(payload.mode_colors.road).toBe('#0f766e');
    expect(payload.mode_colors.city).toBe('#b45309');
    expect(payload.mode_colors.walk).toBe('#64748b');
    expect(payload.mode_colors.within).toBe('#7c3aed');
  });

  it('渲染器运行时被激活（日期 / 费用筛选 chip 可用，方式筛选已移除）', () => {
    const data = buildSampleTrip();
    const { container } = render(<TripSurface data={data} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host');
    expect(host?.querySelector('#daybar button[data-day="1"]')).not.toBeNull();
    expect(host?.querySelector('#costdaybar button[data-cday="1"]')).not.toBeNull();
    expect(host?.querySelector('#typebar')).toBeNull();
  });
});
