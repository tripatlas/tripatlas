/**
 * QA · 地图用户可见文案去技术化（全站 + 导出 + 分享同源渲染）。
 * 用户只看到「地图 / 示意图」；不出现凭证 / 密钥 / 瓦片 / 底图 / 坐标系 / 供应商 / SDK 等词。
 */
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '@testing-library/react';
import { buildMapPayload, renderTripHtml } from '@tripatlas/shared/renderer';

import { TripSurface } from '../../src/components/TripSurface';
import { MapView } from '../../src/components/MapView';
import { buildReferenceTrip } from '../../src/data/referenceTrip';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', '..', 'src');
const ONLINE_UI = path.join(HERE, '..', '..', '..', '..', 'packages', 'ui', 'src', 'online');

const BANNED = [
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

/** 去掉注释后再查源码里的用户可见字面量（注释允许写技术说明）。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 用户可见文字：去掉 style / script 与所有标签属性。 */
function visibleText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('QA · 地图文案去技术化', () => {
  it('导出 HTML 的可见文字不含禁用技术词，地图只写「地图 · N 个地点」', () => {
    const html = renderTripHtml(buildReferenceTrip());
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const mapText = parsed.querySelector('#map')?.textContent ?? '';
    expect(mapText).toContain('地图 ·');
    expect(mapText).toContain('个地点');
    const text = visibleText(html);
    for (const word of BANNED) {
      expect(mapText, `导出地图可见文案不应包含「${word}」`).not.toContain(word);
      expect(text, `导出页可见文案不应包含「${word}」`).not.toContain(word);
    }
    expect(text).not.toContain('不含任何密钥');
    expect(text).not.toContain('实际记账');
  });

  it('Web 行程页（无在线地图）用户可见文案只有「示意图」', () => {
    const { container } = render(
      createElement(TripSurface, { data: buildReferenceTrip(), enableMap: false }),
    );
    // textContent 会连 `<style>` 里的 CSS 注释一起读到；去掉 style/script 再看可见文字。
    const clone = container.cloneNode(true) as HTMLElement;
    for (const node of clone.querySelectorAll('style, script')) node.remove();
    const text = clone.textContent ?? '';
    expect(text).toContain('示意图');
    for (const word of BANNED) {
      expect(text, `行程页可见文案不应包含「${word}」`).not.toContain(word);
    }
  });

  it('MapView 降级文案只说「示意图」，不解释原因与来源', () => {
    const payload = buildMapPayload(buildReferenceTrip());
    const { container } = render(
      createElement(MapView, { payload, enableMap: false }),
    );
    const clone = container.cloneNode(true) as HTMLElement;
    for (const node of clone.querySelectorAll('style, script')) node.remove();
    const text = clone.textContent ?? '';
    expect(text).toContain('示意图');
    expect(text).not.toContain('凭证');
    expect(text).not.toContain('示意图 +');
    for (const word of BANNED) {
      expect(text, `MapView 降级可见文案不应包含「${word}」`).not.toContain(word);
    }
  });

  it('关键源码（去掉注释后）不再把技术词写进 UI 文案', () => {
    const files = [
      { base: ONLINE_UI, path: 'components/MapView.tsx' },
      { base: ONLINE_UI, path: 'components/SketchMap.tsx' },
      { base: SRC, path: 'pages/PlanDetailPage.tsx' },
    ];
    for (const { base, path: file } of files) {
      const source = stripComments(readFileSync(path.join(base, file), 'utf8'));
      for (const word of BANNED) {
        expect(source, `${file} 源码不应出现用户可见技术词「${word}」`).not.toContain(word);
      }
    }
  });
});
