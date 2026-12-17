/**
 * G. 同源渲染器：确定性、受保护配色、三 Tab 结构、地图解耦。
 */
import { describe, expect, it } from 'vitest';

import { PROTECTED_TOKENS } from '../../src/styles/index.js';
import { exportContractPackage } from '../../src/export/index.js';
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

describe('G · 受保护配色契约（App 与导出 HTML 必须一致）', () => {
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

  it('费用 / 预算与总览 Tab 隐藏地图并让左栏占满整行', () => {
    const css = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    expect(css).toContain('#app:has(#tab-cost:checked) #map{display:none}');
    expect(css).toContain('#app:has(#tab-stay:checked) #map{display:none}');
    expect(css).toContain('#app:has(#tab-cost:checked) #side{width:100%;border-right:0}');
    expect(css).toContain('#app:has(#tab-stay:checked) #side{width:100%;border-right:0}');
  });

  it('窄屏行程 Tab 默认收起地图，点「地图」开关后在顶部展开；头部不吸顶、筛选 chip 单行横滑', () => {
    expect(html).toContain('id="maptoggle"');
    expect(html).toContain('class="maptoggle" for="maptoggle" data-sk="maptoggle"');
    const css = /<style id="trip-css">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
    const mobile = css.slice(css.indexOf('@media (max-width:768px)'));
    expect(mobile).toMatch(/#map\{display:none;order:-1/);
    expect(mobile).toContain('#app:has(#tab-trip:checked):has(#maptoggle:checked) #map{display:block}');
    expect(mobile).toContain('.maptoggle{display:inline-flex}');
    expect(mobile).toMatch(/\.sidehead,#app\[data-layout="embedded"\] \.sidehead\{position:static/);
    expect(mobile).toContain('.chips{flex-wrap:nowrap;overflow-x:auto');
  });

  it('不包含行程 Tab 时不输出地图开关', () => {
    const htmlOnlyCost = renderTripHtml(trip, { tabs: ['trip'] });
    expect(htmlOnlyCost).toContain('data-sk="maptoggle"');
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
    expect(payload.places).toHaveLength(trip.places.length);
    expect(payload.segments).toHaveLength(trip.segments.length);
    expect(payload.mode_colors.air).toBe('#2563eb');
    expect(payload.mode_colors.within).toBe('#7c3aed');
  });

  it('导出契约包默认精简：无附录、无重复地图脚本，数据区单行', () => {
    const exported = exportContractPackage(trip);
    expect(exported).not.toContain('trip-contract-doc');
    expect(exported).not.toContain('trip-token-table');
    expect(exported).not.toContain('id="trip-map-data"');
    expect(exported).not.toContain('TRIP-CONTRACT');
    const match = /<script type="application\/json" id="trip-data">([\s\S]*?)<\/script>/.exec(exported);
    expect(match).not.toBeNull();
    expect(match![1]).not.toContain('\n');
  });

  it('日期条在所有宽度换行展示，不隐藏横向溢出', () => {
    const css = renderSkeletonCss();
    expect(css).toContain('.chips{display:flex;flex-wrap:wrap;gap:6px;flex:1;min-width:0}');
    expect(css).not.toContain('#daybar{flex-wrap:nowrap');
    expect(css).not.toContain('#daybar::-webkit-scrollbar{display:none}');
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
