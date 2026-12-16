/**
 * 地图用户可见文案（导出产物）：只有「地图 / 示意图」，不出现技术词。
 */
import { describe, expect, it } from 'vitest';

import { renderTripHtml } from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const BANNED = [
  'key',
  '凭证',
  '密钥',
  '瓦片',
  '底图',
  '公开瓦片',
  '免 key',
  'GCJ-02',
  '坐标系',
  '高德',
  '腾讯',
  'AMap',
  'SDK',
  '初始化',
];

/** 取 `<div id="map">…</div>` 片段（到下一个顶层 `</div>` 之前足够覆盖头部/图例/无坐标提示）。 */
function mapSection(html: string): string {
  const start = html.indexOf('<div id="map"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, start + 4000);
}

describe('导出地图文案去技术化', () => {
  it('有坐标：头部是「地图 · N 个地点」，不再出现底图 / 瓦片 / 坐标系 / 密钥说明', () => {
    const html = renderTripHtml(loadReferenceTrip());
    const section = mapSection(html);
    expect(section).toContain('地图 ·');
    expect(section).toContain('个地点');
    expect(section).not.toContain('不含任何密钥');
    expect(section).not.toContain('mpsvg__foot');
    // 去掉属性后的文本类检查：标签/属性里会有 data-key 等标识，不算文案。
    const visibleText = section
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');
    for (const word of BANNED) {
      expect(visibleText, `导出地图可见文案不应包含「${word}」`).not.toContain(word);
    }
  });

  it('无坐标兜底文案统一为「这条行程还没有可显示的地点。」', () => {
    const trip = structuredClone(loadReferenceTrip());
    for (const place of trip.places) {
      delete place.lat;
      delete place.lng;
    }
    const html = renderTripHtml(trip);
    const section = mapSection(html);
    expect(section).toContain('这条行程还没有可显示的地点。');
    expect(section).not.toContain('画不出地图');
  });
});
