/**
 * 公开分享 DTO 与服务端预渲染的攻略链接白名单回归：
 * 只保留 http/https，`javascript:` / `data:` / `vbscript:` / 相对地址在 DTO
 * 构造时即被丢弃；预渲染路径即使拿到未净化 DTO 也由共享渲染器兜底剔除。
 */
import { describe, expect, it } from 'vitest';
import { renderTripFragment } from '@tripatlas/core/renderer';

import { buildPublicPlanDTO, type BuildPublicPlanDTOInput } from '../src/modules/share/publicDto.js';
import { shareDtoToTripData } from '../src/modules/share/prerender.js';

const GOOD_URLS = {
  'good-https': '  https://example.test/guide  ',
  'good-http': 'http://example.test/guide',
};

const BAD_URLS: Record<string, string> = {
  'bad-javascript': 'javascript:alert(1)',
  'bad-mixed-case': 'JaVaScRiPt:alert(1)',
  'bad-data': 'data:text/html,<script>alert(1)</script>',
  'bad-vbscript': 'vbscript:msgbox(1)',
  'bad-relative': '/guide',
  'bad-control': 'java\nscript:alert(1)',
};

function buildInput(): BuildPublicPlanDTOInput {
  const placeKeys = [...Object.keys(GOOD_URLS), ...Object.keys(BAD_URLS)];
  const place_infos: Record<string, { desc: string; guide_url: string }> = {};
  for (const [key, url] of [...Object.entries(GOOD_URLS), ...Object.entries(BAD_URLS)]) {
    place_infos[key] = { desc: `说明-${key}`, guide_url: url };
  }
  return {
    shareId: 'share-guide-url',
    includeBudget: true,
    showMembers: false,
    includeNotes: true,
    showMap: true,
    generatedAt: '2031-05-01T00:00:00.000Z',
    plan: {
      name: '链接白名单',
      subtitle: null,
      origin: null,
      destinations: [],
      headcount: 1,
      start_date: null,
      end_date: null,
      days: 1,
      publicRoster: [],
    },
    itinerary: {
      data: {
        contract_version: '2.0',
        renderer_version: '1.5',
        title: '链接白名单',
        meta: {
          travelers: 1,
          origin: '',
          destinations: [],
          date_from: '2031-05-01',
          date_to: '2031-05-01',
          days: 1,
          nights: 0,
        },
        overview: { kpis: [], route: [], decisions: [] },
        stays: [],
        reminders: [],
        days: [
          {
            day_no: 1,
            title: '第 1 天',
            place_keys: placeKeys,
            slots: { morning: '游览', afternoon: '', evening: '' },
            timeline: placeKeys.map((key) => ({
              key: `d1-spot-${key}`,
              kind: 'place',
              slot: 'morning',
              ref: `place:${key}`,
            })),
          },
        ],
        places: placeKeys.map((key) => ({ key, name: `地点-${key}`, type: 'spot' })),
        place_infos,
        ratings: {},
        meals: {},
        segments: [],
        transit_details: {},
        budget_items: [],
      },
      phases: [],
      contractVersion: '2.0',
      rendererVersion: '1.5',
    },
  };
}

describe('公开 DTO 攻略链接白名单', () => {
  it('http/https 保留并去空白，其余非法 scheme 与相对地址被丢弃', () => {
    const dto = buildPublicPlanDTO(buildInput());
    expect(dto.itinerary.place_infos['good-https']?.guide_url).toBe('https://example.test/guide');
    expect(dto.itinerary.place_infos['good-http']?.guide_url).toBe('http://example.test/guide');
    for (const key of Object.keys(BAD_URLS)) {
      expect(dto.itinerary.place_infos[key]).toEqual({ desc: `说明-${key}` });
      expect(dto.itinerary.place_infos[key]).not.toHaveProperty('guide_url');
    }
    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain('javascript:');
    expect(serialized).not.toContain('data:text/html');
    expect(serialized).not.toContain('vbscript:');
  });
});

describe('服务端分享预渲染攻略链接', () => {
  it('从公开 DTO 还原的预渲染正文只生成 http/https 链接', () => {
    const trip = shareDtoToTripData(buildPublicPlanDTO(buildInput()));
    const html = renderTripFragment(trip, { includeRuntime: false, includeData: false });
    expect(html).toContain('href="https://example.test/guide"');
    expect(html).toContain('href="http://example.test/guide"');
    expect(html).not.toMatch(/href="(?:javascript|data|vbscript):/i);
    expect((html.match(/class="livedetail-link"/g) ?? []).length).toBe(2);
  });

  it('即便 DTO 绕过净化携带 javascript:，共享渲染器兜底也不生成链接', () => {
    const dto = buildPublicPlanDTO(buildInput());
    dto.itinerary.place_infos['bad-javascript']!.guide_url = 'javascript:alert(1)';
    const html = renderTripFragment(shareDtoToTripData(dto), { includeRuntime: false, includeData: false });
    expect(html).not.toMatch(/href="javascript:/i);
    expect((html.match(/class="livedetail-link"/g) ?? []).length).toBe(2);
  });
});
