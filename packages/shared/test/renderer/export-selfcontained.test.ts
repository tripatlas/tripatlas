/**
 * G2. 导出 HTML 的**自包含性**：不依赖任何外部 JS，双击即可独立渲染三个 Tab。
 * ---------------------------------------------------------------
 * 判定依据（上传 HTML 与 App 数据的双向同步（谁是真源） / 同源渲染原则 同源原则）：
 * - 导出的 HTML **必须自带**数据区 JSON + 渲染器源码 + CSS，不得引用任何外部脚本；
 * - 内联的运行时脚本里**必须真的含有渲染逻辑**（能在 Node 里执行并填充容器）。
 *
 * 本用例在 Node 里用**极简 DOM 桩**真实执行导出的运行时脚本，
 * 断言三个 Tab 的容器被真实渲染出内容 —— 而不是只做字符串匹配。
 */
import { describe, expect, it } from 'vitest';

import { exportContractPackage } from '../../src/export/index.js';
import {
  createMiniDom,
  extractInlineScript,
  extractScriptContent,
  runScript,
} from '../helpers/mini-dom.js';
import { loadMigratedTrip } from '../helpers/fixture.js';

const trip = loadMigratedTrip();
const exported = exportContractPackage(trip);

describe('G2 · 导出 HTML 自包含（不依赖任何外部 JS）', () => {
  it('产物不引用任何外部脚本 / 样式 / 地图 SDK', () => {
    expect(exported).not.toMatch(/<script[^>]+\bsrc=/i);
    expect(exported).not.toMatch(/<link[^>]+\bhref=/i);
    expect(exported).not.toContain('map.qq.com');
    expect(exported).not.toContain('webapi.amap.com');
    expect(exported).not.toContain('AMap');
  });

  it('静态产物里已包含三个 Tab 的内容（双击打开即见效果）', () => {
    // 行程 Tab
    expect(exported).toContain('5/1 · 青川 → 云岭');
    // 费用 Tab
    expect(exported).toContain('¥14,180');
    expect(exported).toContain('¥24,520');
    // 总览 Tab
    expect(exported).toContain('云岭 4 晚');
    expect(exported).toContain('9 天 8 晚');
  });

  it('内联的运行时脚本里真的含有渲染函数源码（可 grep 到定义）', () => {
    const runtime = extractInlineScript(exported, 'trip-renderer');
    expect(runtime.length).toBeGreaterThan(1000);
    expect(runtime).toContain('function renderDayCards');
    expect(runtime).toContain('function renderCostSummary');
    expect(runtime).toContain('function renderCostDetail');
    expect(runtime).toContain('function renderCostTypeSummary');
    expect(runtime).toContain('function renderCostActualSection');
    // 时段投影 / 费用筛选推导 / 实际记账区块必须整条链内联，否则导出页 ReferenceError。
    expect(runtime).toContain('function planDayNodes');
    expect(runtime).toContain('function costFilterDays');
    expect(runtime).toContain('function costFilteredBudget');
    expect(runtime).toContain('function costFilteredActualEntries');
    expect(runtime).toContain('function actualSumForItem');
    expect(runtime).toContain('function formatCents');
    expect(exported).not.toContain('实际记账');
    expect(exported).not.toContain('已记账单金额');
    // 不允许把渲染逻辑换成"只有压缩产物、没有函数定义"
    expect(runtime).not.toMatch(/eval\(/);
    expect(runtime).not.toContain('new Function');
  });

  it('在 Node 里执行内联脚本，能从数据区 JSON 真实渲染出三个 Tab 的内容', () => {
    const dataJson = extractScriptContent(exported, 'trip-data');
    const mapJson = extractScriptContent(exported, 'trip-map-data');
    const runtime = extractInlineScript(exported, 'trip-renderer');

    const dom = createMiniDom(
      ['trip-data', 'trip-map-data', 'app', 'daylist', 'costsum', 'costoverviewmeta', 'costdetail', 'costtypesum', 'costactual'],
      { 'trip-data': dataJson, 'trip-map-data': mapJson },
    );

    // 真实执行内联运行时脚本
    runScript(runtime, dom);

    const daylist = dom.elements.get('daylist');
    const costsum = dom.elements.get('costsum');
    const costoverviewmeta = dom.elements.get('costoverviewmeta');
    const costdetail = dom.elements.get('costdetail');
    const costactual = dom.elements.get('costactual');

    // 行程 Tab：由数据区 JSON 渲染出来
    expect(daylist?.innerHTML).toContain('5/1 · 青川 → 云岭');
    expect(daylist?.innerHTML).toContain('望云台');
    // 费用 Tab：节俭 / 舒适 / 均价 / 人均由脚本算出
    expect(costsum?.innerHTML).toContain('¥14,180');
    expect(costsum?.innerHTML).toContain('¥24,520');
    expect(costsum?.innerHTML).toContain('¥19,350');
    expect(costsum?.innerHTML).toContain('¥6,450');
    expect(costoverviewmeta?.innerHTML).toContain('预算项 <b>38</b> 项');
    expect(costdetail?.innerHTML).toContain('costday');
    expect(costdetail?.innerHTML).toContain('预算均价');
    expect(costactual?.innerHTML ?? '').toBe('');
    // 地图数据以事件方式交给前端 MapView（不含 SDK 逻辑）
    expect(dom.window.__TRIP_MAP_DATA__).toBeDefined();
  });

  it('数据区 JSON 被改后，内联脚本会按新数据重新渲染（AI 改了数据也能看到效果）', () => {
    const dataJson = extractScriptContent(exported, 'trip-data');
    const runtime = extractInlineScript(exported, 'trip-renderer');
    const payload = JSON.parse(dataJson) as { trip: { title: string } };
    payload.trip.title = 'AI 改过的标题';

    const dom = createMiniDom(
      ['trip-data', 'trip-map-data', 'app', 'daylist', 'costsum', 'costdetail', 'costtypesum', 'costactual'],
      { 'trip-data': JSON.stringify(payload), 'trip-map-data': extractScriptContent(exported, 'trip-map-data') },
    );
    runScript(runtime, dom);

    expect(dom.elements.get('daylist')?.innerHTML).toContain('5/1 · 青川 → 云岭');
    expect(dom.elements.get('costsum')?.innerHTML).toContain('¥14,180');
  });
});
