import { describe, expect, it } from 'vitest';

import {
  buildItineraryVersionSummary,
  buildMemberDirectoryView,
  buildPublicPlanDTO,
  canViewMemberContact,
  type BuildPublicPlanDTOInput,
} from '../src/index.js';
import { segmentHtml } from '../src/renderer/content.js';
import { buildRenderContext } from '../src/renderer/context.js';
import { compileTrip, normalizeTrip } from '../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from './fixtures/zhangjiajie.js';

function baseInput(overrides: Partial<BuildPublicPlanDTOInput> = {}): BuildPublicPlanDTOInput {
  return {
    shareId: 'share-1',
    includeBudget: true,
    showMembers: false,
    includeNotes: true,
    generatedAt: '2031-05-01T00:00:00.000Z',
    plan: {
      name: '计划名',
      subtitle: '副标题',
      origin: '杭州',
      destinations: ['大理'],
      headcount: 3,
      start_date: '2031-05-01',
      end_date: '2031-05-03',
      days: 3,
      publicRoster: ['张三', '李四'],
    },
    itinerary: {
      contractVersion: '2.0',
      rendererVersion: '1.5',
      phases: [{ id: 'ph1', name: '阶段一', start_day_no: 1, end_day_no: 3, source: 'manual', budget_total_low: 100, budget_total_high: 200 }],
      data: {
        contract_version: '2.0',
        renderer_version: '1.5',
        title: '白名单标题',
        meta: {
          travelers: 2,
          origin: '杭州',
          destinations: ['大理'],
          date_from: '2031-05-01',
          date_to: '2031-05-03',
          days: 3,
          nights: 2,
        },
        overview: {
          kpis: [
            { label: '预算估算', value: '¥100' },
            { label: '行程天数', value: '3 天' },
          ],
          route: [{ name: '杭州', kind: 'origin' }],
          decisions: ['慢节奏'],
        },
        stays: [
          {
            city: '大理',
            nights: 2,
            area: '古城',
            price_range: '¥200',
            reason: '交通方便',
            hotels: ['客栈A'],
          },
        ],
        reminders: [{ category: '证件', content: '带身份证' }],
        days: [
          {
            day_no: 1,
            title: '第 1 天',
            date: '2031-05-01',
            place_keys: ['p1'],
            slots: { morning: '逛古城', afternoon: '', evening: '' },
            note: '日备注',
            meal_ids: [],
            timeline: [],
          },
        ],
        places: [{ key: 'p1', name: '苍山', type: 'spot' }],
        place_infos: {
          p1: {
            desc: '索道说明',
            ticket_note: '门票约 ¥40；开放 08:00-17:00',
            guide_url: '  https://example.test/guide  ',
          },
          p2: { desc: '非法链接', guide_url: 'javascript:alert(1)' },
        },
        ratings: { p1: { score: '4.8', verdict: '必去', ticket: '¥40' } },
        meals: {},
        segments: [
          {
            id: 'seg1',
            day_no: 1,
            from_key: 'p1',
            to_key: 'p1',
            mode: 'road',
            cost_text: '约 ¥50',
          },
        ],
        transit_details: {},
        phases: [{ id: 'ph1', name: '阶段一', start_day_no: 1, end_day_no: 3, source: 'manual', budget_total_low: 100, budget_total_high: 200 }],
        budget_items: [{ category: '餐饮', low: 100, high: 200, note: '账单备注' }],
      },
    },
    ...overrides,
  };
}

const TOP_LEVEL_WHITELIST = ['budget_items', 'itinerary', 'plan_public', 'public_meta'];

describe('共享公开分享 DTO 白名单构造器', () => {
  it.each([false, true])('公开页与工作区均显示高铁而非公路分类（含预算：%s）', (includeBudget) => {
    const { view } = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    const input = baseInput({ includeBudget });
    if (!input.itinerary) throw new Error('分享样例缺少行程');
    const { itinerary } = buildPublicPlanDTO({
      ...input,
      itinerary: { ...input.itinerary, data: { ...view } },
    });
    const ctx = buildRenderContext();
    const rail = view.segments.find((s) => s.from_key === 'zjj-west' && s.to_key === 'changsha-city');
    const shared = itinerary.segments.find((s) => s.id === rail?.id);
    if (!rail || !shared) throw new Error('缺少张家界西至长沙的交通段');
    expect(shared.mode).toBe('road');
    const label = '<span class="mini-mode">高铁</span>';
    expect(segmentHtml(ctx, view, rail)).toContain(label);
    expect(segmentHtml(ctx, { ...view, ...itinerary }, shared)).toContain(label);
  });

  it('仅输出固定顶层键，展示开关与地图开关透传', () => {
    const withBudget = buildPublicPlanDTO(baseInput());
    expect(Object.keys(withBudget).sort()).toEqual(TOP_LEVEL_WHITELIST);
    expect(withBudget.public_meta).toMatchObject({
      share_id: 'share-1',
      generated_at: '2031-05-01T00:00:00.000Z',
      includes_budget: true,
      show_members: false,
      include_notes: true,
      show_map: true,
      read_only: true,
      contract_version: '2.0',
      renderer_version: '1.5',
    });
    expect(withBudget.plan_public).toEqual({
      title: '白名单标题',
      subtitle: '副标题',
      meta: {
        headcount: 3,
        origin: '杭州',
        destinations: ['大理'],
        days: 3,
        nights: 2,
        start_date: '2031-05-01',
        end_date: '2031-05-03',
      },
    });

    const withoutBudget = buildPublicPlanDTO(baseInput({ includeBudget: false, showMap: false }));
    expect(Object.keys(withoutBudget).sort()).toEqual(['itinerary', 'plan_public', 'public_meta']);
    expect(withoutBudget.public_meta.show_map).toBe(false);
  });

  it('关闭成员展示时不输出成员昵称，开启时只输出昵称', () => {
    const hidden = buildPublicPlanDTO(baseInput({ showMembers: false }));
    expect(hidden.plan_public.members).toBeUndefined();
    expect(JSON.stringify(hidden)).not.toContain('张三');
    expect(JSON.stringify(hidden)).not.toContain('李四');

    const shown = buildPublicPlanDTO(baseInput({ showMembers: true }));
    expect(shown.plan_public.members).toEqual([{ display_name: '张三' }, { display_name: '李四' }]);
    expect(JSON.stringify(shown)).not.toContain('user_id');
    expect(JSON.stringify(shown)).not.toContain('contact');
  });

  it('备注关闭时清空提醒并剥离日备注与账单备注', () => {
    const hidden = buildPublicPlanDTO(baseInput({ includeNotes: false }));
    expect(hidden.itinerary.reminders).toEqual([]);
    expect(hidden.itinerary.days[0]).not.toHaveProperty('note');
    expect(hidden.budget_items?.[0]).not.toHaveProperty('note');

    const shown = buildPublicPlanDTO(baseInput({ includeNotes: true }));
    expect(shown.itinerary.reminders).toEqual([{ category: '证件', content: '带身份证' }]);
    expect(shown.itinerary.days[0]?.note).toBe('日备注');
    expect(shown.budget_items?.[0]?.note).toBe('账单备注');
  });

  it('关闭预算时剔除预算派生字段，开启时保留', () => {
    const hidden = buildPublicPlanDTO(baseInput({ includeBudget: false }));
    expect(hidden.itinerary.overview.kpis.map((kpi) => kpi.label)).toEqual(['行程天数']);
    expect(hidden.itinerary.stays[0]).not.toHaveProperty('price_range');
    expect(hidden.itinerary.ratings['p1']).not.toHaveProperty('ticket');
    expect(hidden.itinerary.segments[0]).not.toHaveProperty('cost_text');
    expect(hidden.itinerary.phases[0]).not.toHaveProperty('budget_total_low');
    expect(hidden.itinerary.phases[0]).not.toHaveProperty('budget_total_high');
    expect(hidden.itinerary.place_infos['p1']?.ticket_note).toBe('开放 08:00-17:00');
    expect(hidden).not.toHaveProperty('budget_items');

    const shown = buildPublicPlanDTO(baseInput({ includeBudget: true }));
    expect(shown.itinerary.overview.kpis.map((kpi) => kpi.label)).toEqual(['预算估算', '行程天数']);
    expect(shown.itinerary.stays[0]?.price_range).toBe('¥200');
    expect(shown.itinerary.ratings['p1']?.ticket).toBe('¥40');
    expect(shown.itinerary.segments[0]?.cost_text).toBe('约 ¥50');
    expect(shown.itinerary.phases[0]?.budget_total_low).toBe(100);
    expect(shown.itinerary.place_infos['p1']?.ticket_note).toBe('门票约 ¥40；开放 08:00-17:00');
    expect(shown.budget_items).toMatchObject([
      { category: '餐饮', low: 100, high: 200, note: '账单备注' },
    ]);
  });

  it('攻略链接只保留净化后的 http/https 地址', () => {
    const dto = buildPublicPlanDTO(baseInput());
    expect(dto.itinerary.place_infos['p1']?.guide_url).toBe('https://example.test/guide');
    expect(dto.itinerary.place_infos['p2']).toEqual({ desc: '非法链接' });
    expect(JSON.stringify(dto)).not.toContain('javascript:');
  });
});

describe('共享成员目录与版本摘要视图规则', () => {
  it('成员联系方式仅 owner 可见，匿名与本人标记由共享规则决定', () => {
    expect(canViewMemberContact('owner')).toBe(true);
    expect(canViewMemberContact('admin')).toBe(false);
    expect(canViewMemberContact('participant')).toBe(false);
    expect(canViewMemberContact('')).toBe(false);

    const input = {
      id: 'mem_1',
      planId: 'plan_1',
      displayName: '张三',
      role: 'owner' as const,
      avatar: 'https://example.test/avatar.png',
      contact: 'phone' as const,
      contactValue: '13800000000',
      joinedAt: '2031-05-01T00:00:00.000Z',
      status: 'active',
      seq: 1,
      userId: 'user_1',
    };
    expect(buildMemberDirectoryView(input, 'mem_1', true)).toEqual({
      id: 'mem_1',
      plan_id: 'plan_1',
      display_name: '张三',
      role: 'owner',
      avatar: 'https://example.test/avatar.png',
      contact: 'phone',
      contact_value: '13800000000',
      joined_at: '2031-05-01T00:00:00.000Z',
      status: 'active',
      seq: 1,
      is_me: true,
      is_anonymous: false,
    });
    expect(buildMemberDirectoryView(input, null, false)).toEqual({
      id: 'mem_1',
      plan_id: 'plan_1',
      display_name: '张三',
      role: 'owner',
      avatar: 'https://example.test/avatar.png',
      contact: 'phone',
      contact_value: null,
      joined_at: '2031-05-01T00:00:00.000Z',
      status: 'active',
      seq: 1,
      is_me: false,
      is_anonymous: false,
    });
    const anonymous = buildMemberDirectoryView({ ...input, userId: null }, null, false);
    expect(anonymous.is_anonymous).toBe(true);
    expect(anonymous.contact_value).toBeNull();
  });

  it('版本摘要共享归档字段校验、默认值与展示顺序推导', () => {
    const minimal = buildItineraryVersionSummary({
      id: 'ver_1',
      source: 'manual',
      importLevel: 'L0',
      fingerprint: 'fp',
      contractVersion: '2.0',
      rendererVersion: '1.5',
      isActive: true,
      createdAt: '2031-05-01T00:00:00.000Z',
    });
    expect(minimal).toEqual({
      id: 'ver_1',
      kind: 'version',
      archive_kind: null,
      archive_name: null,
      archive_trigger: null,
      version_no: 0,
      display_order: 0,
      source: 'manual',
      import_level: 'L0',
      derived_from_version_id: null,
      note: null,
      fingerprint: 'fp',
      contract_version: '2.0',
      renderer_version: '1.5',
      is_active: true,
      created_by: null,
      created_at: '2031-05-01T00:00:00.000Z',
    });

    const archive = buildItineraryVersionSummary({
      id: 'ver_2',
      kind: 'snapshot',
      archiveKind: 'named',
      archiveName: '出发前',
      archiveTrigger: 'draft_apply',
      versionNo: 0,
      displayOrder: 12,
      source: 'manual',
      importLevel: 'L1',
      derivedFromVersionId: 'ver_1',
      note: '存档',
      fingerprint: 'fp2',
      contractVersion: '2.0',
      rendererVersion: '1.5',
      isActive: false,
      createdBy: 'user_1',
      createdAt: '2031-05-02T00:00:00.000Z',
    });
    expect(archive).toMatchObject({
      kind: 'snapshot',
      archive_kind: 'named',
      archive_name: '出发前',
      archive_trigger: 'draft_apply',
      version_no: 0,
      display_order: 12,
      derived_from_version_id: 'ver_1',
      created_by: 'user_1',
      is_active: false,
    });

    const invalid = buildItineraryVersionSummary({
      id: 'ver_3',
      kind: 'version',
      archiveKind: 'invalid' as never,
      archiveTrigger: 'invalid' as never,
      versionNo: 3,
      source: 'import',
      importLevel: 'L2',
      fingerprint: 'fp3',
      contractVersion: '2.0',
      rendererVersion: '1.5',
      isActive: true,
      createdAt: '2031-05-03T00:00:00.000Z',
    });
    expect(invalid.archive_kind).toBeNull();
    expect(invalid.archive_trigger).toBeNull();
    expect(invalid.display_order).toBe(3);
  });
});
