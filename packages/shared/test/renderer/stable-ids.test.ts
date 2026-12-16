/**
 * M2 · 稳定锚点（`data-eid`，**DOM 侧打标**）用例。
 * ---------------------------------------------------------------
 * 【设计要点（B+）】锚点**不进渲染产物字符串**（否则改 `renderDayCards` 会改导出字节），
 * 而是挂载后由 `annotateEditableAnchors` 打到真实 DOM 上，并用 `MutationObserver`
 * 在渲染器重渲染（点日期 / 方式 chip）后自动重打 —— 这就是「筛完不丢锚点」。
 *
 * 证明：
 * 1. 注解后 7 类 `data-eid` 全在，且数量与数据一致；
 * 2. **筛完不丢锚点**：用 `daylist.innerHTML = renderDayCards(...)` 模拟内联运行时重画，
 *    观察器在下一拍把锚点补回来；
 * 3. 幂等、不自触发死循环；
 * 4. 反向门禁：`renderTripFragment` 产物里**不出现** `data-eid`（id 没漏进字符串/指纹）。
 *
 * 不使用 vitest 自带的 jsdom 测试环境：它会在 setup 之前加载根目录 jsdom 31，
 * 而它依赖的 undici 8 在 Node 22.14 上初始化失败；这里在 Node 环境下手动起一个
 * JSDOM（先经由 zlib shim）并把必要全局对象挂到 globalThis。
 */
import '../helpers/zlib-zstd-shim.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import { describe, expect, it } from 'vitest';

import { computeSkeletonFingerprint } from '../../src/contract/fingerprint.js';
import { migrateLegacyToTripData } from '../../src/migrate/index.js';
import {
  annotateEditableAnchors,
  buildRenderContext,
  parseEid,
  renderDayCards,
  renderTripFragment,
} from '../../src/renderer/index.js';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const globals = globalThis as unknown as Record<string, unknown>;
globals['window'] = dom.window;
globals['document'] = dom.window.document;
globals['HTMLElement'] = dom.window.HTMLElement;
globals['Element'] = dom.window.Element;
globals['Node'] = dom.window.Node;
globals['MutationObserver'] = dom.window.MutationObserver;

// 手动 JSDOM 下用 cwd 定位 fixture（与 vitest 的 jsdom 环境无关）。
const FIXTURE_PATH = path.resolve(process.cwd(), 'src/__fixtures__/reference-sample.json');
const trip = migrateLegacyToTripData(
  JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')),
  { travelers: 3 },
).data;
const ctx = buildRenderContext();

/** 七类锚点的键。 */
type EidKind = 'day' | 'day-title' | 'slot' | 'meal' | 'note' | 'spot' | 'segment';

/** 七类锚点的空计数表。 */
function zeroCounts(): Record<EidKind, number> {
  return { day: 0, 'day-title': 0, slot: 0, meal: 0, note: 0, spot: 0, segment: 0 };
}

/** 从已注解的 DOM 里统计每类锚点数量。 */
function actualCounts(root: Element): Record<EidKind, number> {
  const counts = zeroCounts();
  for (const element of root.querySelectorAll('[data-eid]')) {
    const descriptor = parseEid(element.getAttribute('data-eid') ?? '');
    if (descriptor) counts[descriptor.kind] += 1;
  }
  return counts;
}

/** 按渲染器发射顺序推算的期望数量。 */
function expectedCounts(): Record<EidKind, number> {
  const slotToMeal: Record<string, string> = {
    morning: 'breakfast',
    afternoon: 'lunch',
    evening: 'dinner',
  };
  const counts = zeroCounts();
  for (const day of trip.days) {
    counts.day += 1;
    counts['day-title'] += 1;
    const mealBySlot: Record<string, string> = {};
    for (const mealId of day.meal_ids ?? []) {
      const meal = trip.meals[mealId];
      if (meal) mealBySlot[meal.slot] = meal.text;
    }
    for (const slotKey of ['morning', 'afternoon', 'evening'] as const) {
      const mealSlot = slotToMeal[slotKey];
      if (mealSlot && mealBySlot[mealSlot]) counts.meal += 1;
      if (day.slots[slotKey]) counts.slot += 1;
    }
    if (day.note) counts.note += 1;
    counts.spot += day.place_keys.length;
    counts.segment += trip.segments.filter((segment) => segment.day_no === day.day_no).length;
  }
  return counts;
}

/** 把 fragment 挂到一个容器里（script 不会执行，静态内容已在）。 */
function mountFragment(): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = renderTripFragment(trip);
  document.body.appendChild(host);
  return host;
}

/** 等一拍，让 MutationObserver 回调执行。 */
function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('M2 · DOM 侧打标（annotateEditableAnchors）', () => {
  it('注解后 7 类 data-eid 全在，数量与数据一致', () => {
    const host = mountFragment();
    // 注解前：产物里没有任何锚点（id 只来自 DOM 侧）。
    expect(host.querySelectorAll('[data-eid]').length).toBe(0);

    const cleanup = annotateEditableAnchors(host, trip);
    const counts = actualCounts(host);
    const expected = expectedCounts();
    const kinds: EidKind[] = ['day', 'day-title', 'slot', 'meal', 'note', 'spot', 'segment'];
    for (const kind of kinds) {
      expect(counts[kind], `${kind} 应出现`).toBeGreaterThan(0);
    }
    expect(counts).toEqual(expected);
    cleanup();
  });

  it('筛完不丢锚点：渲染器重渲染后观察器自动重打', async () => {
    const host = mountFragment();
    const cleanup = annotateEditableAnchors(host, trip);
    const daylist = host.querySelector('#daylist');
    expect(daylist).not.toBeNull();

    // 模拟内联运行时「点日期/方式 chip → 用原始 renderDayCards 重画 daylist」。
    daylist!.innerHTML = renderDayCards(ctx, trip);
    // 重画后立即（同一同步块）还没打标 —— 证明 id 来自观察器，不是 renderDayCards。
    expect(daylist!.querySelectorAll('[data-eid]').length).toBe(0);

    await nextTick(); // 等 MutationObserver 回调
    expect(actualCounts(host)).toEqual(expectedCounts());
    cleanup();
  });

  it('幂等且不自触发死循环（打标稳定、再注解不改变结果）', async () => {
    const host = mountFragment();
    const cleanup = annotateEditableAnchors(host, trip);
    const daylist = host.querySelector('#daylist')!;
    const snapshot = daylist.innerHTML;

    // 多个事件拍后内容稳定（打标只改属性、观察器不看属性 → 无 churn）。
    await nextTick();
    await nextTick();
    expect(daylist.innerHTML).toBe(snapshot);

    // 再次注解：结果一致。
    const cleanup2 = annotateEditableAnchors(host, trip);
    expect(daylist.innerHTML).toBe(snapshot);
    cleanup2();
    cleanup();
  });
});

describe('M2 · 反向门禁：id 没漏进产物字符串 / 指纹', () => {
  it('renderTripFragment 产物不含任何 data-eid', () => {
    expect(renderTripFragment(trip)).not.toContain('data-eid');
  });

  it('即便字符串里出现 data-eid，骨架指纹也不变（daylist 子树跳过 + 非结构属性）', () => {
    const fragment = renderTripFragment(trip);
    const fake = fragment.replace(
      '<article class="daycard"',
      '<article data-eid="day:1" class="daycard"',
    );
    expect(computeSkeletonFingerprint(fake)).toBe(computeSkeletonFingerprint(fragment));
  });
});
