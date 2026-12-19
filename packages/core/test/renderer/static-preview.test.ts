import { describe, expect, it } from 'vitest';

import {
  buildTripPreviewView,
  buildTripRenderArtifacts,
  extractBodyContent,
  renderTripHtml,
  TRIP_RENDER_SCOPE,
} from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();

describe('共享静态行程预览', () => {
  it('只读产物不内联运行时脚本与数据区，正文来自同一份渲染器', () => {
    const view = buildTripPreviewView({
      data: trip,
      phases: [
        { id: 'phase-1', name: '成都', start_day_no: 1, end_day_no: 3, source: 'manual' },
        { id: 'phase-2', name: '乐山', start_day_no: 4, end_day_no: 5, source: 'manual' },
      ],
    });

    expect(view.title).toBe(trip.title);
    expect(view.dayCount).toBe(trip.days.length);
    expect(view.placeCount).toBe(trip.places.length);
    expect(view.artifacts.fragment).not.toContain('id="trip-renderer"');
    expect(view.artifacts.fragment).not.toContain('id="trip-data"');
    expect(view.artifacts.fragment).toContain('class="daycard"');
    expect(view.artifacts.fragment).toContain('id="costpanel"');
    expect(view.artifacts.fragment).toContain('id="staypanel"');
    expect(view.artifacts.tokensCss).toContain('--accent:');
    expect(view.artifacts.scopedCss).toContain(`${TRIP_RENDER_SCOPE} `);
    expect(view.artifacts.scopedCss).not.toContain('html,body{');
    expect(view.phases).toEqual([
      { id: 'phase-1', name: '成都', rangeLabel: '第 1–3 天', label: '成都（第 1–3 天）' },
      { id: 'phase-2', name: '乐山', rangeLabel: '第 4–5 天', label: '乐山（第 4–5 天）' },
    ]);
  });

  it('共享渲染产物构造与完整文档逐字一致（仅剥离渲染器 CSS 并加作用域）', () => {
    const documentHtml = renderTripHtml(trip, {
      layout: 'embedded',
      includeRuntime: false,
      includeData: false,
      tabs: ['trip', 'cost', 'stay'],
    });
    const artifacts = buildTripRenderArtifacts(documentHtml, '.custom-scope');
    const body = extractBodyContent(documentHtml).replace(/<style[^>]*id="trip-css"[^>]*>[\s\S]*?<\/style>/g, '');
    expect(artifacts.fragment).toBe(body);
    expect(artifacts.scopedCss).toContain('.custom-scope ');
    expect(artifacts.tokensCss).toContain('--accent:');
    expect(buildTripRenderArtifacts('<body><div id="app"></div></body>').fragment).toBe('<div id="app"></div>');
  });

  it('没有阶段时仍返回空阶段列表', () => {
    const view = buildTripPreviewView({ data: trip });
    expect(view.phases).toEqual([]);
  });
});
