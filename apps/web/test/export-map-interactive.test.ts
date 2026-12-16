/**
 * 导出 HTML 的地图不能是一张固定静态图。
 * ---------------------------------------------------------------
 * 执行共享包内联的运行时脚本后，静态 SVG 应升级为可缩放 / 拖拽的瓦片平面；
 * 点击「＋」必须真的换到更高 zoom 的瓦片，而不是只放大位图。
 */
import { describe, expect, it } from 'vitest';
import { fireEvent } from '@testing-library/react';
import { JSDOM } from 'jsdom';
import { renderTripHtml } from '@tripatlas/shared/renderer';

import { buildReferenceTrip } from '../src/data/referenceTrip';

/** 把完整 HTML 文档挂进 jsdom，并执行渲染器内联脚本。 */
function mountExportedHtml(): void {
  const html = renderTripHtml(buildReferenceTrip());
  const doc = new DOMParser().parseFromString(html, 'text/html');
  document.head.innerHTML = doc.head.innerHTML;
  document.body.innerHTML = doc.body.innerHTML;

  const script = document.querySelector<HTMLScriptElement>('script#trip-renderer');
  expect(script).not.toBeNull();
  // 用 Function 执行与浏览器 `<script>` 相同的源码（jsdom 不执行 innerHTML 注入的脚本）。
  new Function(script!.textContent ?? '')();
}

describe('导出 HTML 交互地图', () => {
  it('运行时把静态示意图升级为瓦片平面，并提供缩放控件', () => {
    mountExportedHtml();

    expect(document.querySelector('.mpsvg__view')).not.toBeNull();
    expect(document.querySelectorAll('.mpsvg__tiles img').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.mpsvg__zoom button').length).toBe(3);
  });

  it('行程日期筛选会收敛导出地图上的线段，回全部日期恢复', () => {
    mountExportedHtml();

    const lineCount = (): number => document.querySelectorAll('.mpsvg__overlay line').length;
    const before = lineCount();
    expect(before).toBeGreaterThan(1);

    const dayChip = document.querySelector<HTMLButtonElement>('#daybar button[data-day="1"]');
    expect(dayChip).not.toBeNull();
    dayChip!.click();
    const after = lineCount();
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(before);

    document.querySelector<HTMLButtonElement>('#daybar button[data-day="0"]')!.click();
    expect(lineCount()).toBe(before);
  });

  it('点击落点弹出地图看板，点击路段高亮', () => {
    mountExportedHtml();

    const dot = document.querySelector<SVGCircleElement>('.mpsvg__overlay circle[data-key]');
    expect(dot).not.toBeNull();
    fireEvent.click(dot!);
    const popup = document.querySelector<HTMLElement>('.mpsvg__popup');
    expect(popup).not.toBeNull();
    expect(popup!.hidden).toBe(false);
    expect(popup!.textContent!.length).toBeGreaterThan(2);
    fireEvent.click(popup!.querySelector<HTMLButtonElement>('[data-close-info]')!);
    expect(popup!.hidden).toBe(true);

    const hit = document.querySelector<SVGLineElement>('line[data-segment-id]');
    expect(hit).not.toBeNull();
    fireEvent.click(hit!);
    expect(
      [...document.querySelectorAll('.mpsvg__overlay line')].some(
        (line) => line.getAttribute('stroke') === '#dc2626',
      ),
    ).toBe(true);
  });

  it('点击落点后的看板跟随落点锚定，并带指向箭头', () => {
    mountExportedHtml();

    const dots = [...document.querySelectorAll<SVGCircleElement>('.mpsvg__overlay circle[data-key]')];
    expect(dots.length).toBeGreaterThan(1);
    fireEvent.click(dots[0]!);
    const popup = document.querySelector<HTMLElement>('.mpsvg__popup')!;
    expect(popup.hidden).toBe(false);
    expect(popup.querySelector('span')).not.toBeNull();
    expect(popup.style.left).toMatch(/px$/);
    expect(popup.style.top).toMatch(/px$/);
    const first = `${popup.style.left}|${popup.style.top}`;

    // 点击后 SVG 重画会替换落点节点，重新查询后再点击第二个落点。
    const freshDots = [...document.querySelectorAll<SVGCircleElement>('.mpsvg__overlay circle[data-key]')];
    fireEvent.click(freshDots[1]!);
    const second = `${popup.style.left}|${popup.style.top}`;
    expect(second).not.toBe(first);
  });

  it('点击路段 / 当日交通卡只高亮并聚焦，不隐藏其他交通', () => {
    mountExportedHtml();

    const lineCount = (): number =>
      document.querySelectorAll('.mpsvg__overlay line[data-segment-id]').length;
    const before = lineCount();
    expect(before).toBeGreaterThan(1);

    fireEvent.click(document.querySelector<SVGLineElement>('line[data-segment-id]')!);
    expect(lineCount()).toBe(before);

    const mini = document.querySelector<HTMLElement>('.mini[data-segment-id]');
    expect(mini).not.toBeNull();
    fireEvent.click(mini!);
    expect(lineCount()).toBe(before);
    expect(
      [...document.querySelectorAll('.mpsvg__overlay line')].some(
        (line) => line.getAttribute('stroke') === '#dc2626',
      ),
    ).toBe(true);
  });

  it('点击放大后加载更高 zoom 的瓦片', () => {
    mountExportedHtml();

    const zoomOf = (): number => {
      const src = document.querySelector<HTMLImageElement>('.mpsvg__tiles img')?.getAttribute('src') ?? '';
      const match = /[&?]z=(\d+)/.exec(src);
      return Number(match?.[1] ?? '0');
    };
    const before = zoomOf();
    expect(before).toBeGreaterThan(0);

    const buttons = document.querySelectorAll<HTMLButtonElement>('.mpsvg__zoom button');
    buttons[0]!.click();
    expect(zoomOf()).toBe(before + 1);

    buttons[1]!.click();
    expect(zoomOf()).toBe(before);
  });
});

/**
 * 真实浏览器时序：JSDOM 直接解析整份导出 HTML 并执行其中的 <script>。
 * 脚本依赖的 DOM 必须在同一次解析里就位，不能先塞 DOM 再单独执行脚本。
 */
describe('导出 HTML 的真实加载顺序', () => {
  it('费用日期/类型、看点、交通段在单次解析后就能联动地图', () => {
    const dom = new JSDOM(renderTripHtml(buildReferenceTrip()), {
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    });
    const doc = dom.window.document;
    try {
      // 脚本在 body 末尾、数据区之后；解析完成时地图控件已经升级完成。
      expect(doc.querySelector('.mpsvg__view')).not.toBeNull();
      const lineCount = (): number =>
        doc.querySelectorAll('.mpsvg__overlay line[data-segment-id]').length;
      const before = lineCount();
      expect(before).toBeGreaterThan(1);

      // 费用类型：导出地图必须自己把 category 映射到相关日期（没有宿主可用）。
      const chip = doc.querySelector<HTMLButtonElement>(
        '#costtypebar button[data-ctype]:not([data-ctype=""])',
      );
      expect(chip).not.toBeNull();
      chip!.click();
      expect(lineCount()).toBeLessThan(before);
      expect(doc.querySelector('#costdetail')?.textContent).toContain(
        chip!.getAttribute('data-ctype'),
      );

      // 费用日期同样直接收敛线段。
      const dayChip = doc.querySelector<HTMLButtonElement>(
        '#costdaybar button[data-cday]:not([data-cday="0"])',
      );
      expect(dayChip).not.toBeNull();
      dayChip!.click();
      expect(lineCount()).toBeLessThanOrEqual(before);

      // 看点 → 看板与聚焦；当日交通 → 路段高亮。
      const spot = doc.querySelector<HTMLElement>('.spot[data-key]');
      expect(spot).not.toBeNull();
      spot!.click();
      expect(doc.querySelector<HTMLElement>('.mpsvg__popup')?.hidden).toBe(false);

      const mini = doc.querySelector<HTMLElement>('.mini[data-segment-id]');
      expect(mini).not.toBeNull();
      mini!.click();
      expect(
        [...doc.querySelectorAll('.mpsvg__overlay line')].some(
          (line) => line.getAttribute('stroke') === '#dc2626',
        ),
      ).toBe(true);
    } finally {
      dom.window.close();
    }
  });
});
