import { describe, expect, it } from 'vitest';

import { placeNotes } from '../../src/live/index.js';
import { buildPlaceCard } from '../../src/renderer/content.js';
import { renderTripHtml } from '../../src/renderer/index.js';
import type { TripData } from '../../src/types/index.js';

/** 含地点详情、口碑全字段、交通段、预算、住宿、提醒与总览的最小行程。 */
function buildTrip(): TripData {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '可见字段测试',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: {
      kpis: [{ label: '预算', value: '¥1000', hint: '2 人' }],
      route: [{ name: '杭州', kind: 'origin' }, { name: '云岭', kind: 'city' }],
      decisions: ['住古村'],
    },
    stays: [{ city: '云岭', nights: 1, area: '古村', reason: '安静' }],
    reminders: [{ category: '订票时机', content: '提前订票' }],
    days: [
      {
        day_no: 1,
        date: '2031-05-01',
        title: '抵达云岭',
        place_keys: ['p1'],
        slots: { morning: '出发', afternoon: '古村', evening: '休息' },
        timeline: [
          { key: 'd1-slot-morning', kind: 'slot', slot: 'morning', ref: 'slot:morning' },
          { key: 'd1-slot-afternoon', kind: 'slot', slot: 'afternoon', ref: 'slot:afternoon' },
          { key: 'd1-seg-s1', kind: 'segment', slot: 'afternoon', ref: 'segment:s1' },
          { key: 'd1-spot-p1', kind: 'place', slot: 'afternoon', ref: 'place:p1' },
          { key: 'd1-slot-evening', kind: 'slot', slot: 'evening', ref: 'slot:evening' },
        ],
      },
      {
        day_no: 2,
        date: '2031-05-02',
        title: '返程',
        place_keys: [],
        slots: { morning: '返回', afternoon: '', evening: '' },
        timeline: [{ key: 'd2-slot-morning', kind: 'slot', slot: 'morning', ref: 'slot:morning' }],
      },
    ],
    places: [
      {
        key: 'p1',
        name: '古村',
        type: 'spot',
        address: '古村路 1 号',
        open_note: '全天开放',
      },
    ],
    place_infos: {
      p1: {
        desc: '老村子',
        food: '米线',
        guide_url: 'https://example.invalid/guide',
        ticket_note: '免票',
        dress_note: '穿轻便鞋',
      },
    },
    ratings: {
      p1: {
        place_key: 'p1',
        score: '4.5',
        platform: '大众点评',
        ticket: '¥40',
        duration: '2 小时',
        verdict: '必去',
        evidence: '口碑好',
        risk_flag: '周末人多',
      },
    },
    meals: {},
    segments: [
      {
        id: 's1',
        day_no: 1,
        mode: 'road',
        from_key: 'p1',
        to_key: 'p1',
        how: '坐班车',
        duration: '1h',
        cost_text: '¥30',
        alert: '早班车',
      },
    ],
    transit_details: {
      '1|p1>p1': { ref: '1|p1>p1', line: '1 路', first_last: '06:00–22:00', ticket_channel: '现场购票' },
    },
    budget_items: [
      { id: 'b1', day_no: 1, category: '住宿', item: '客栈', low: 200, high: 400, note: '含早' },
    ],
  };
}

describe('diff 字段与渲染模板对齐', () => {
  it('地点详情与口碑的每个可比较字段都在折叠详情或地图看板中展示', () => {
    const trip = buildTrip();
    const notes = placeNotes(trip, 'p1');
    expect(notes).toEqual([
      '地址 古村路 1 号',
      '老村子',
      '吃什么 米线',
      '开放 全天开放',
      '票务 免票',
      '着装 穿轻便鞋',
      '口碑来源 大众点评',
      '口碑好',
      '注意 周末人多',
    ]);
    const card = buildPlaceCard(trip, 'p1');
    expect(card.typeLabel).toBe('景点');
    expect(card.badges.map((badge) => `${badge.label}:${badge.value}`)).toEqual([
      '取舍:必去',
      '建议时长:2 小时',
      '门票:¥40',
    ]);
    expect(card.fields.map((field) => [field.label, field.value])).toEqual([
      ['地址', '古村路 1 号'],
      ['开放说明', '全天开放'],
      ['看点', '老村子'],
      ['吃什么', '米线'],
      ['着装', '穿轻便鞋'],
      ['票务说明', '免票'],
      ['注意事项', '周末人多'],
      ['口碑依据', '口碑好'],
    ]);
    expect(card.link).toEqual({ label: '详细攻略 ↗', href: 'https://example.invalid/guide' });
  });

  it('完整行程模板渲染全部可见字段与跳转锚点', () => {
    const html = renderTripHtml(buildTrip());
    const missing = [
      'data-jump-target="budget-total"',
      'data-overview-part="kpis"',
      'data-overview-part="route"',
      'data-overview-part="decisions"',
      'data-stay-index="0"',
      'data-reminder-index="0"',
      'data-day-head',
      'data-day-date',
      '5月1日',
      'data-place-key="p1"',
      'data-place-details',
      'data-place-type>景点</span>',
      'data-place-badge="duration"',
      '建议时长</b>2 小时',
      '<div class="livedetail-title">实用信息</div>',
      '<div class="livedetail-title">看点与贴士</div>',
      '<div class="livedetail-title">口碑依据</div>',
      '<li class="ld-row" data-field="address"><span class="ld-label">地址</span><span class="ld-value">古村路 1 号</span></li>',
      '<li class="ld-row" data-field="open_note"><span class="ld-label">开放说明</span><span class="ld-value">全天开放</span></li>',
      '<li class="ld-row" data-field="tips_note"><span class="ld-label">看点</span><span class="ld-value">老村子</span></li>',
      '<li class="ld-row" data-field="food"><span class="ld-label">吃什么</span><span class="ld-value">米线</span></li>',
      '<li class="ld-row" data-field="ticket_note"><span class="ld-label">票务说明</span><span class="ld-value">免票</span></li>',
      '<li class="ld-row" data-field="dress"><span class="ld-label">着装</span><span class="ld-value">穿轻便鞋</span></li>',
      '<li class="ld-row" data-field="risk"><span class="ld-label">注意事项</span><span class="ld-value">周末人多</span></li>',
      '<li class="ld-row" data-field="evidence"><span class="ld-label">口碑依据</span><span class="ld-value">口碑好</span></li>',
      'class="livedetail-link" href="https://example.invalid/guide"',
      'data-segment-details',
      '坐班车',
      'data-budget-id="b1"',
    ].filter((needle) => !html.includes(needle));
    expect(missing).toEqual([]);
    // 页面级副标题已收口为 meta 摘要，不再输出重复的副标题与原始 ISO 日期
    expect(html).toContain('杭州 出发 · 去往 云岭 · 2 天 1 晚');
    expect(html).not.toContain('出发地 · 天数 · 日期范围');
  });
});
