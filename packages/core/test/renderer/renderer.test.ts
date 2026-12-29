/**
 * G. 同源渲染器：确定性、受保护配色、三 Tab 结构、地图解耦。
 */
import { describe, expect, it } from 'vitest';

import { PROTECTED_TOKENS } from '../../src/styles/index.js';
import {
  buildMapPayload,
  renderDayCards,
  renderTripFragment,
  renderTripHtml,
  renderSkeletonCss,
  buildRuntimeScript,
  buildRenderContext,
} from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();

describe('G · 渲染确定性', () => {
  it('同一 TripData 渲染两次，字符串完全相同', () => {
    const first = renderTripHtml(trip);
    const second = renderTripHtml(trip);
    expect(first).toBe(second);
  });

  it('片段渲染同样确定', () => {
    expect(renderTripFragment(trip)).toBe(renderTripFragment(trip));
  });

  it('不同数据 → 不同产物（不是常量模板）', () => {
    const other = loadReferenceTrip();
    other.title = '另一个标题';
    expect(renderTripHtml(other)).not.toBe(renderTripHtml(trip));
  });
});

describe('G · 受保护配色契约（App 与分享页 必须一致）', () => {
  const expected: Record<string, string> = {
    '--air': '#2563eb',
    '--road': '#0f766e',
    '--city': '#b45309',
    '--walk': '#64748b',
    '--within': '#7c3aed',
    '--accent': '#0f766e',
    '--soft': '#e8f3f1',
    '--warn': '#fff7ed',
  };

  it('令牌表常量与 一致', () => {
    for (const [name, value] of Object.entries(expected)) {
      expect(PROTECTED_TOKENS[name as keyof typeof PROTECTED_TOKENS]).toBe(value);
    }
  });

  it('渲染产物里 8 项受保护配色全部出现且取值正确', () => {
    const html = renderTripHtml(trip);
    for (const [name, value] of Object.entries(expected)) {
      expect(html).toContain(`${name}:${value}`);
    }
    // 背景 / 文字 / 描边等中性令牌同样来自唯一令牌表
    expect(html).toContain('--bg:#f1f5f9');
    expect(html).toContain('--ink:#1f2933');
    expect(html).toContain('--line:#e2e8f0');
  });

  it('样式令牌层与渲染器 CSS 物理分离（L3 可改 / L2 受保护）', () => {
    const html = renderTripHtml(trip);
    expect(html).toContain('<style id="trip-tokens">');
    expect(html).toContain('<style id="trip-css">');
    // L2 CSS 里不含 :root 令牌块
    const cssBlock = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    expect(cssBlock).not.toContain(':root{');
  });
});

describe('G · 三个 Tab 与骨架结构', () => {
  const html = renderTripHtml(trip);

  it('三个 Tab：每日行程 / 预算 / 总览与提醒', () => {
    expect(html).toContain('>每日行程<');
    expect(html).toContain('>预算<');
    expect(html).toContain('>总览与提醒<');
    expect(html).toContain('data-panel="trip"');
    expect(html).toContain('data-panel="cost"');
    expect(html).toContain('data-panel="stay"');
  });

  it('费用 / 总览与提醒 Tab 仍保留右侧地图（桌面端地图常驻）', () => {
    const css = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    expect(css).not.toContain('#app:has(#tab-cost:checked) #map');
    expect(css).not.toContain('#app:has(#tab-stay:checked) #map');
    expect(css).not.toContain('#app:has(#tab-cost:checked) #side');
    expect(css).not.toContain('#app:has(#tab-stay:checked) #side');
  });

  it('窄屏行程 Tab 地图作为顶部卡片常驻；头部吸顶、筛选 chip 单行横滑', () => {
    expect(html).not.toContain('id="maptoggle"');
    expect(html).not.toContain('data-sk="maptoggle"');
    const css = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    const mobile = css.slice(css.indexOf('@media (max-width:768px)'));
    expect(mobile).toMatch(/#map\{order:-1;flex:none/);
    expect(mobile).not.toMatch(/#map\{display:none/);
    expect(mobile).not.toMatch(/\.sidehead,#app\[data-layout="embedded"\] \.sidehead\{position:static/);
    expect(mobile).toContain('.chips{flex-wrap:nowrap;overflow-x:auto');
  });

  it('任意 Tab 组合都不输出地图开关', () => {
    expect(renderTripHtml(trip, { tabs: ['trip'] })).not.toContain('data-sk="maptoggle"');
    const css = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(renderTripHtml(trip, { tabs: ['cost', 'stay'] }))?.[1] ?? '';
    expect(css).not.toContain('#tab-trip:checked');
    expect(renderTripHtml(trip, { tabs: ['cost', 'stay'] })).not.toContain('data-sk="maptoggle"');
  });

  it('左侧栏 + 右侧地图容器', () => {
    expect(html).toContain('<aside id="side"');
    expect(html).toContain('<div id="map"');
  });

  it('折叠态使用 body.collapsed（并提供无 JS 兜底）', () => {
    expect(html).toContain('body.collapsed #side');
    expect(html).toContain(':has(#collapse-toggle:checked)');
  });

  it('≤900px 竖向堆叠', () => {
    expect(html).toContain('@media (max-width:768px)');
  });

  it('React 可用的片段是文档 body 的逐字子串（同一份产物）', () => {
    const fragment = renderTripFragment(trip);
    expect(html).toContain(fragment);
  });

  /**
   * 期望值来源：同源渲染器的 viewState 语义「viewState 的 tab 过滤必须真的生效」——
   * 被排除的 Tab **不留任何痕迹**（面板元素、Tab 标签、CSS 规则都要消失）。
   */
  it('可以只渲染部分 Tab：被排除的 Tab 在结构与 CSS 中都不留痕迹', () => {
    const onlyTrip = renderTripHtml(trip, { tabs: ['trip'] });
    expect(onlyTrip).toContain('data-sk="panel-trip"');
    expect(onlyTrip).not.toContain('data-sk="panel-cost"');
    expect(onlyTrip).not.toContain('data-sk="panel-stay"');
    // CSS 里也不应残留被排除 Tab 的选择器
    expect(onlyTrip).not.toContain('data-panel="cost"');
    expect(onlyTrip).not.toContain('data-panel="stay"');
    expect(onlyTrip).toContain('data-panel="trip"');
    // 三个 Tab 的标题也只出现被保留的那个
    expect(onlyTrip).not.toContain('>总览与提醒<');
  });

  it('编辑入口槽位在吸顶头部的日期筛选下方，不占行程面板正文；别的 Tab 隐藏且不显示任何筛选行', () => {
    const headStart = html.indexOf('data-sk="sidehead"');
    const panelStart = html.indexOf('data-sk="panel-trip"');
    expect(headStart).toBeGreaterThan(-1);
    expect(panelStart).toBeGreaterThan(headStart);
    const sidehead = html.slice(headStart, panelStart);
    expect(sidehead).toContain('id="trip-actions"');
    expect(sidehead.indexOf('id="dayfrow"')).toBeLessThan(sidehead.indexOf('id="trip-actions"'));
    expect(html.slice(panelStart)).not.toContain('id="trip-actions"');

    const css = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    // 总览与提醒 Tab 只隐藏筛选行，绝不显示费用日期 / 类型行。
    expect(css).not.toMatch(/#tab-stay:checked~\.sidehead #cost(?:day|type)frow/);
    expect(css).toContain('#tab-cost:checked~.sidehead #costdayfrow');
    expect(css).toContain('#tab-cost:checked~.sidehead #costtypefrow');
    expect(css).toContain('#tab-stay:checked~.sidehead #trip-actions');
    expect(css).toContain('#tab-cost:checked~.sidehead #trip-actions');
  });
});

describe('G · 行程筛选联动（只按日期）', () => {
  const ctx = buildRenderContext();

  it('日期筛选只保留当天', () => {
    const html = renderDayCards(ctx, trip, { day_no: 2 });
    const days = [...html.matchAll(/data-d="(\d+)"/g)].map((match) => Number(match[1]));
    expect(days).toEqual([2]);
  });

  it('不带筛选时所有日都在', () => {
    const html = renderDayCards(ctx, trip);
    const days = [...html.matchAll(/data-d="(\d+)"/g)].map((match) => Number(match[1]));
    expect(days).toEqual(trip.days.map((day) => day.day_no));
  });

  it('看点带地点 key，宿主可以据此联动地图', () => {
    const html = renderDayCards(ctx, trip);
    const keys = [...html.matchAll(/class="spot[^"]*" data-key="([^"]+)"/g)].map((match) => match[1]);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => trip.places.some((place) => place.key === key))).toBe(true);
  });

  it('筛选栏只有「日期」：不再有方式 chip 与图例', () => {
    const html = renderTripHtml(trip);
    expect(html).toContain('data-day="0"');
    expect(html).not.toContain('全部方式');
    expect(html).not.toContain('id="typebar"');
    expect(html).not.toContain('id="legend"');
  });
});

describe('G · 地图解耦（只输出容器，数据由运行时从数据区派生，不含 SDK）', () => {
  const html = renderTripHtml(trip);

  it('地图载荷由共享纯函数派生，且产物不重复内嵌地图 JSON 脚本', () => {
    expect(html).not.toContain('id="trip-map-data"');
    const payload = buildMapPayload(trip);
    expect(payload.coordinate_system).toBe('GCJ-02');
    // 只保留被行程引用到的地点，参考样例未引用的 sx_6 不进入地图载荷。
    expect(payload.places).toHaveLength(31);
    expect(payload.places.some((place) => place.key === 'sx_6')).toBe(false);
    expect(payload.segments).toHaveLength(trip.segments.length);
    // 被按坐标去重时，交通段端点仍能从全量地点索引取到坐标。
    for (const segment of payload.segments) {
      expect(segment.from.lat).not.toBeUndefined();
      expect(segment.to.lat).not.toBeUndefined();
    }
    expect(payload.mode_colors.air).toBe('#2563eb');
    expect(payload.mode_colors.within).toBe('#7c3aed');
  });

  it('地图载荷过滤未引用地点，并按坐标合并重复落点', () => {
    const data = loadReferenceTrip();
    const anchorKey = data.days[0]!.place_keys[0]!;
    const anchor = data.places.find((place) => place.key === anchorKey)!;
    data.places.push(
      { key: 'unused-place', name: '未引用地点', lat: 1, lng: 2, type: 'spot' },
      {
        key: 'duplicate-point',
        name: '同坐标重复地点',
        lat: anchor.lat,
        lng: anchor.lng,
        type: 'spot',
      },
    );
    data.days[0]!.place_keys.push('duplicate-point');
    const payload = buildMapPayload(data);
    expect(payload.places.some((place) => place.key === 'unused-place')).toBe(false);
    expect(payload.places.filter((place) => place.lat === anchor.lat && place.lng === anchor.lng)).toHaveLength(2);
    expect(payload.places.some((place) => place.key === 'duplicate-point')).toBe(true);
  });

  it('渲染产物默认精简：无附录、无重复地图脚本，数据区可解析', () => {
    expect(html).not.toContain('trip-contract-doc');
    expect(html).not.toContain('trip-token-table');
    expect(html).not.toContain('id="trip-map-data"');
    expect(html).not.toContain('TRIP-CONTRACT');
    const match = /<script type="application\/json" id="trip-data">([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    expect(JSON.parse(match![1]!) as unknown).toMatchObject({ trip: { title: trip.title } });
  });

  it('长行程只输出一条行程日期栏，横滚时从全部到末日都保留可选按钮', () => {
    const data = loadReferenceTrip();
    data.days = Array.from({ length: 30 }, (_, i) => ({ ...data.days[0]!, day_no: i + 1 }));
    const output = renderTripHtml(data);
    const bars = [...output.matchAll(/<div class="chips" id="daybar">([\s\S]*?)<\/div>/g)];
    expect(bars).toHaveLength(1);
    expect([...bars[0]![1]!.matchAll(/<button[^>]*data-day="(\d+)"/g)].map((item) => Number(item[1])))
      .toEqual(Array.from({ length: 31 }, (_, i) => i));
    expect(output).toMatch(/\.chips\{[^}]*overflow-x:auto/);
    expect(output).not.toMatch(/(?:\.chips|#daybar)\{[^}]*flex-wrap:wrap/);
  });

  it('产物里不含任何地图 SDK 脚本或密钥', () => {
    expect(html).not.toContain('AMap');
    expect(html).not.toContain('map.qq.com');
    expect(html).not.toContain('webapi.amap.com');
    expect(html).not.toMatch(/[?&]key=/);
  });
});

describe('G · 运行时脚本（与渲染函数同源）', () => {
  it('运行时脚本确定，且内联了渲染函数源码', () => {
    const first = buildRuntimeScript(buildRenderContext());
    const second = buildRuntimeScript(buildRenderContext());
    expect(first).toBe(second);
    expect(first).toContain('function renderDayCards');
    expect(first).toContain('function renderCostSummary');
    expect(first).toContain('function renderCostDetail');
  });

  it('运行时脚本不执行 eval / new Function', () => {
    const script = buildRuntimeScript(buildRenderContext());
    expect(script).not.toContain('eval(');
    expect(script).not.toContain('new Function');
  });

  it('运行时脚本转发看点聚焦与费用类型筛选', () => {
    const script = buildRuntimeScript(buildRenderContext());
    expect(script).toContain("'trip:focus'");
    expect(script).toContain('place_key');
    expect(script).toContain('category');
  });
});

describe('G · Tab 滑动效果', () => {
  it('渲染 tab 滑块伪元素与面板滑入动画，并保持选中态颜色', () => {
    const css = renderSkeletonCss(['trip', 'cost', 'stay']);
    expect(css).toContain('.tabs::before');
    expect(css).toContain('translateX(calc(1 * (100% + 2px)))');
    expect(css).toContain('@keyframes tripatlas-tabpanel-in');
    expect(css).toContain('#tab-cost:checked~.panel[data-panel="cost"]{display:block;animation:tripatlas-tabpanel-in');
    expect(css).toContain('#tab-stay:checked~.sidehead .tab[for="tab-stay"]{color:var(--accent)}');
    expect(css).toContain('prefers-reduced-motion:reduce');
  });

  it('单个 Tab 的滑块宽度按数量计算，被排除的 Tab 不生成规则', () => {
    const css = renderSkeletonCss(['trip']);
    expect(css).toContain('width:calc((100% - 6px) / 1)');
    expect(css).not.toContain('#tab-cost:checked~.sidehead .tabs::before');
    expect(css).not.toContain('#tab-stay:checked~.sidehead .tabs::before');
  });
});

describe('H · 多实例渲染实例作用域', () => {
  it('不传 instanceScope 时产物保持原有 DOM id / radio name（导出与分享逐字不变）', () => {
    const plain = renderTripFragment(trip);
    expect(plain).toContain('id="tab-trip"');
    expect(plain).toContain('for="tab-trip"');
    expect(plain).toContain('name="trip-tab"');
    expect(plain).not.toContain('data-tab-key="tab-trip"');
    expect(plain).toContain('#tab-cost:checked~.panel[data-panel="cost"]');
  });

  it('传入 instanceScope 时 tab radio / label / CSS 选择器整体按实例隔离', () => {
    const scoped = renderTripFragment(trip, { instanceScope: 'inst42' });
    expect(scoped).toContain('id="tab-trip-inst42"');
    expect(scoped).toContain('for="tab-trip-inst42"');
    expect(scoped).toContain('name="trip-tab-inst42"');
    expect(scoped).toContain('data-tab-key="tab-trip"');
    expect(scoped).toContain('id="tab-cost-inst42"');
    expect(scoped).toContain('id="tab-stay-inst42"');
    expect(scoped).toContain('id="collapse-toggle-inst42"');
    expect(scoped).toMatch(/<style id="trip-css">[^]*#tab-cost-inst42:checked~\.panel\[data-panel="cost"\]/);
    // 同一个片段内不能再出现未加后缀的 tab 控件，否则会和其他实例抢 radio 组。
    expect(scoped).not.toMatch(/\bid="tab-(?:trip|cost|stay)"/);
    expect(scoped).not.toMatch(/\bfor="tab-(?:trip|cost|stay)"/);
    expect(scoped).not.toMatch(/\bname="trip-tab"/);
  });
});
