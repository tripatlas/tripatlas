/**
 * 攻略链接渲染安全：静态日卡、地图看板模型与内联运行时都只生成 http/https 链接，
 * `javascript:` 等非法 scheme 在 HTML 与运行时看板中都不产生可点击链接。
 */
import '../helpers/zlib-zstd-shim.js';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { buildPlaceCard, renderTripHtml } from '../../src/renderer/index.js';
import type { TripData } from '../../src/types/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const BAD_URLS = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  '//evil.example/guide',
  '/guide',
  'java\nscript:alert(1)',
];

/** 找一个同时出现在日时间轴（会渲染景点节点）且有坐标（会出现在地图上）的地点 key。 */
function linkedKey(trip: TripData): string {
  for (const day of trip.days) {
    for (const item of day.timeline ?? []) {
      if (!item.ref.startsWith('place:')) continue;
      const key = item.ref.slice('place:'.length);
      const place = trip.places.find((place) => place.key === key);
      if (place && place.lat !== undefined && place.lng !== undefined) return key;
    }
  }
  throw new Error('参考行程里没有可联动地图与时间轴的地点');
}

/** 从完整 HTML 文档取出运行时脚本。 */
function splitRuntime(html: string): { dom: string; script: string } {
  const match = /<script id="trip-renderer"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error('产物里没有运行时脚本');
  return { script: match[1] as string, dom: html.replace(match[0], '') };
}

/** 在 jsdom 里执行渲染器运行时脚本。 */
function boot(html: string): JSDOM {
  const { dom, script } = splitRuntime(html);
  const page = new JSDOM(dom, { runScripts: 'outside-only' });
  page.window.eval(script);
  return page;
}

describe('攻略链接渲染白名单', () => {
  it.each(BAD_URLS)('静态日卡与地图看板丢弃非法 scheme：%s', (badUrl) => {
    const trip = loadReferenceTrip();
    const key = linkedKey(trip);
    trip.place_infos[key] = { ...(trip.place_infos[key] ?? {}), desc: '地点说明', guide_url: badUrl };

    // 关闭运行时与数据区，只检查渲染出的静态正文，避免脚本文本干扰断言。
    const html = renderTripHtml(trip, { includeRuntime: false, includeData: false });
    expect(html).not.toContain('class="livedetail-link"');
    expect(html).not.toMatch(/href="(?:javascript|data|vbscript):/i);
    expect(buildPlaceCard(trip, key).link).toBeUndefined();
  });

  it.each(['https://example.test/guide?x=1', 'http://example.test/guide'])(
    '静态日卡与地图看板保留合法 http/https 链接：%s',
    (goodUrl) => {
      const trip = loadReferenceTrip();
      const key = linkedKey(trip);
      trip.place_infos[key] = { ...(trip.place_infos[key] ?? {}), desc: '地点说明', guide_url: `  ${goodUrl}  ` };

      const html = renderTripHtml(trip, { includeRuntime: false, includeData: false });
      expect(html).toContain(`class="livedetail-link" href="${goodUrl}"`);
      expect(buildPlaceCard(trip, key).link).toEqual({ label: '详细攻略 ↗', href: goodUrl });
    },
  );

  it('内联运行时生成的导出地图看板同样丢弃 javascript: 并保留合法攻略链接', () => {
    const badTrip = loadReferenceTrip();
    const key = linkedKey(badTrip);
    badTrip.place_infos[key] = { ...(badTrip.place_infos[key] ?? {}), desc: '地点说明', guide_url: 'javascript:alert(1)' };
    const badPage = boot(renderTripHtml(badTrip));
    try {
      const doc = badPage.window.document;
      const dot = doc.querySelector(`.mpsvg__overlay circle[data-key="${key}"]`);
      expect(dot).not.toBeNull();
      dot!.dispatchEvent(new badPage.window.MouseEvent('click', { bubbles: true }));
      const popup = doc.querySelector<HTMLElement>('.mpsvg__popup');
      expect(popup).not.toBeNull();
      expect(popup!.hidden).toBe(false);
      expect(popup!.textContent).toContain('地点说明');
      expect(popup!.querySelector('a')).toBeNull();
      expect(popup!.innerHTML).not.toContain('javascript:');
    } finally {
      badPage.window.close();
    }

    const goodTrip = loadReferenceTrip();
    goodTrip.place_infos[key] = { ...(goodTrip.place_infos[key] ?? {}), desc: '地点说明', guide_url: 'https://example.test/guide' };
    const goodPage = boot(renderTripHtml(goodTrip));
    try {
      const doc = goodPage.window.document;
      const dot = doc.querySelector(`.mpsvg__overlay circle[data-key="${key}"]`);
      expect(dot).not.toBeNull();
      dot!.dispatchEvent(new goodPage.window.MouseEvent('click', { bubbles: true }));
      const popup = doc.querySelector<HTMLElement>('.mpsvg__popup');
      const link = popup?.querySelector<HTMLAnchorElement>('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('href')).toBe('https://example.test/guide');
      expect(link!.getAttribute('target')).toBe('_blank');
    } finally {
      goodPage.window.close();
    }
  });
});
