import { describe, expect, it } from 'vitest';
import {
  applyTripOps,
  compileTrip,
  normalizeTrip,
  tripPlanContextFromPlan,
  type Plan,
  type Trip,
  type TripPlace,
} from '@tripatlas/core';
import { buildPlaceCard } from '@tripatlas/core/renderer';
import type { Place } from '@tripatlas/core/types';
import {
  PLACE_GEO_STATUS_LABELS,
  opForAttrsPatch,
  opForRatingPatch,
  placeAttrTextFields,
  placeGeoStatus,
  placePanelSections,
  placeRatingTextFields,
  placeTipsTextFields,
  placeTypeField,
  toAttrsPatch,
  toRatingPatch,
  toTipsPatch,
} from '@tripatlas/ui/online';

const legacyPlace: Place = {
  key: 'p1',
  name: '天门山',
  type: 'spot',
  lat: 29.117,
  lng: 110.479,
  crs: 'gcj02',
};

function tripWith(place: TripPlace): Trip {
  return {
    v: 1,
    title: '编辑坐标测试',
    places: { p1: place },
    days: [{ title: '第一天', steps: [{ id: 's1', place: 'p1', slot: 'morning', do: '游览' }] }],
  };
}

describe('地点编辑栏 · 手动补点与清除', () => {
  it('属性字段描述包含纬度 / 经度输入', () => {
    const fields = placeAttrTextFields(legacyPlace);
    expect(fields.map((field) => field.key)).toContain('lat');
    expect(fields.map((field) => field.key)).toContain('lng');
    expect(fields.find((field) => field.key === 'lat')?.value).toBe('29.117');
    expect(fields.find((field) => field.key === 'lng')?.value).toBe('110.479');
  });

  it('修改单维坐标时带上另一维，空输入生成清除整组坐标的 patch', () => {
    expect(toAttrsPatch('lat', '30.5', legacyPlace)).toEqual({ lat: 30.5, lng: 110.479 });
    expect(toAttrsPatch('lng', '', legacyPlace)).toEqual({ lat: undefined, lng: undefined });
    expect(toAttrsPatch('lat', 'abc', legacyPlace)).toBeNull();
    expect(toAttrsPatch('lat', '29.117', legacyPlace)).toBeNull();
  });

  it('补点写入人工坐标，清空坐标生成 coords: null，非法输入拒绝', () => {
    const place: TripPlace = { name: '天门山', type: 'spot', city: '张家界' };
    const op = opForAttrsPatch(tripWith(place), 'p1', { lat: 29.12, lng: 110.48 });
    expect(op).toMatchObject({
      op: 'updatePlace',
      place_id: 'p1',
      patch: { coords: { lat: 29.12, lng: 110.48, crs: 'gcj02', precision: 'exact', source: 'manual' } },
    });
    const clear = opForAttrsPatch(tripWith(place), 'p1', { lat: undefined, lng: undefined });
    expect(clear).toMatchObject({ op: 'updatePlace', place_id: 'p1', patch: { coords: null } });
    expect(() => opForAttrsPatch(tripWith(place), 'p1', { lat: 29.12 })).toThrow(/需要同时提供纬度和经度/);
  });

  it('编辑面板的看点/怎么到/吃什么/着装/票务说明/注意事项名称与每日地点行、地图弹窗共用，并实时反映到卡片', () => {
    const plan: Plan = {
      id: 'plan_1',
      owner_user_id: 'u1',
      title: '卡片统一测试',
      origin: '杭州',
      destinations: ['云岭'],
      travelers: 1,
      preferences: {},
      revision: 1,
      created_at: '2031-05-01T00:00:00.000Z',
      updated_at: '2031-05-01T00:00:00.000Z',
    };
    const context = tripPlanContextFromPlan(plan);
    let trip = tripWith({
      name: '天门山',
      type: 'spot',
      address: '老地址',
      open_note: '8:00–18:00',
      tips: { note: '旧看点', getting_there: '旧路线', food: '旧小吃', dress: '旧着装' },
      ticket: { low: 80, high: 80, note: '旧票务' },
      rating: { verdict: '必去', duration: '半天', evidence: '旧依据', risk: '旧注意' },
    });
    const rawPlace = trip.places['p1']!;
    const compiledBefore = compileTrip(normalizeTrip(trip, context), context).view;
    const cardBefore = buildPlaceCard(compiledBefore, 'p1');
    // 卡片上的每个文字字段名都必须能在编辑面板找到同名字段。
    const editorLabels = new Set([
      placeTypeField(legacyPlace).label,
      ...placeAttrTextFields(legacyPlace).map((field) => field.label),
      ...placeTipsTextFields(rawPlace).map((field) => field.label),
      ...placeRatingTextFields(compiledBefore.ratings['p1']).map((field) => field.label),
    ]);
    for (const field of cardBefore.fields) {
      expect(editorLabels.has(field.label), `卡片字段「${field.label}」应在编辑面板同名可改`).toBe(true);
      expect(field.value).not.toBe('');
    }
    expect(cardBefore.typeLabel).toBe('景点');
    expect(editorLabels.has('类型')).toBe(true);

    const patches = [
      toAttrsPatch('address', '新地址', legacyPlace),
      toAttrsPatch('open_note', '全天', legacyPlace),
      toTipsPatch('tips_note', '新看点', rawPlace),
      toTipsPatch('getting_there', '新路线', rawPlace),
      toTipsPatch('food', '新小吃', rawPlace),
      toTipsPatch('dress', '新着装', rawPlace),
      toTipsPatch('ticket_note', '新票务', rawPlace),
      toRatingPatch('duration', '一天', compiledBefore.ratings['p1']),
      toRatingPatch('evidence', '新依据', compiledBefore.ratings['p1']),
      toRatingPatch('risk', '新注意', compiledBefore.ratings['p1']),
    ].filter((patch) => patch !== null);
    for (const patch of patches) {
      const isRating = 'risk' in patch || 'evidence' in patch || 'duration' in patch || 'verdict' in patch;
      trip = applyTripOps(trip, [
        isRating
          ? opForRatingPatch(trip, 'p1', patch as Parameters<typeof opForRatingPatch>[2])
          : opForAttrsPatch(trip, 'p1', patch as Parameters<typeof opForAttrsPatch>[2]),
      ]);
    }
    const compiledAfter = compileTrip(normalizeTrip(trip, context), context).view;
    const cardAfter = buildPlaceCard(compiledAfter, 'p1');
    const valuesByLabel = Object.fromEntries(cardAfter.fields.map((field) => [field.label, field.value]));
    expect(valuesByLabel).toMatchObject({
      地址: '新地址',
      开放说明: '全天',
      看点: '新看点',
      怎么到: '新路线',
      吃什么: '新小吃',
      着装: '新着装',
      票务说明: '新票务',
      注意事项: '新注意',
      口碑依据: '新依据',
    });
    expect(cardAfter.badges).toEqual(
      expect.arrayContaining([
        { key: 'verdict', label: '取舍', value: '必去' },
        { key: 'duration', label: '建议时长', value: '一天' },
        { key: 'ticket', label: '门票', value: '¥80/人' },
      ]),
    );
  });

  it('编辑面板的分组与字段顺序和地点卡片的阅读顺序一致', () => {
    const plan: Plan = {
      id: 'plan_1',
      owner_user_id: 'u1',
      title: '顺序统一测试',
      origin: '杭州',
      destinations: ['云岭'],
      travelers: 1,
      preferences: {},
      revision: 1,
      created_at: '2031-05-01T00:00:00.000Z',
      updated_at: '2031-05-01T00:00:00.000Z',
    };
    const context = tripPlanContextFromPlan(plan);
    const rawPlace: TripPlace = {
      name: '天门山',
      type: 'spot',
      address: '老地址',
      open_note: '8:00–18:00',
      tips: { note: '看点', getting_there: '路线', food: '小吃', dress: '着装' },
      ticket: { low: 80, high: 80, note: '票务' },
      rating: { verdict: '必去', duration: '半天', evidence: '依据', risk: '注意' },
    };
    const compiled = compileTrip(normalizeTrip(tripWith(rawPlace), context), context).view;
    const place: Place = {
      key: 'p1',
      name: '天门山',
      type: 'spot',
      address: '老地址',
      open_note: '8:00–18:00',
    };
    const sections = placePanelSections(place, compiled.ratings['p1'], rawPlace);

    // 分组顺序 = 地点卡片：概览（标题行）→ 实用信息 → 看点与贴士 → 口碑依据。
    expect(sections.map((section) => [section.key, section.title])).toEqual([
      ['overview', '概览'],
      ['info', '实用信息'],
      ['tips', '看点与贴士'],
      ['rating', '口碑依据'],
    ]);
    expect(sections.flatMap((section) => section.fields.map((item) => item.field.label))).toEqual([
      '名称',
      '取舍',
      '类型',
      '建议时长',
      '地址',
      '开放说明',
      '看点',
      '怎么到',
      '吃什么',
      '着装',
      '票务说明',
      '注意事项',
      '口碑依据',
    ]);

    // 概览对应地点卡片标题行的可编辑项：名称 → 取舍 → 类型 → 建议时长。
    const overview = sections.find((section) => section.key === 'overview')!;
    expect(overview.fields.map((item) => [item.kind, item.field.key, item.field.label])).toEqual([
      ['text', 'name', '名称'],
      ['select', 'verdict', '取舍'],
      ['select', 'type', '类型'],
      ['text', 'duration', '建议时长'],
    ]);

    // 折叠分组里的字段顺序与 buildPlaceCard 按 info → tips → rating 输出的字段完全一致。
    const card = buildPlaceCard(compiled, 'p1');
    const cardLabels = ['info', 'tips', 'rating'].flatMap((group) =>
      card.fields.filter((field) => field.group === group).map((field) => field.label),
    );
    expect(
      sections
        .filter((section) => section.key !== 'overview')
        .flatMap((section) => section.fields.map((item) => item.field.label)),
    ).toEqual(cardLabels);

    // 注意事项归到「看点与贴士」末尾（票务说明之后），并沿用提醒配色。
    const tips = sections.find((section) => section.key === 'tips')!;
    expect(tips.fields[tips.fields.length - 1]).toMatchObject({
      kind: 'text',
      target: 'rating',
      tone: 'warn',
      field: { key: 'risk', label: '注意事项' },
    });
  });

  it('详情栏按地点类型精简空字段，已有内容的字段始终保留', () => {
    const labelsOf = (sections: ReturnType<typeof placePanelSections>): string[] =>
      sections.flatMap((section) => section.fields.map((item) => item.field.label));

    // 住宿：核心字段 + 开放说明；空白的看点 / 吃什么 / 着装 / 票务说明收起。
    const hotelLabels = labelsOf(
      placePanelSections({ key: 'p2', name: '听松客栈', type: 'hotel' }),
    );
    expect(hotelLabels).toEqual([
      '名称',
      '取舍',
      '类型',
      '建议时长',
      '地址',
      '开放说明',
      '怎么到',
      '注意事项',
      '口碑依据',
    ]);

    // 餐厅：多出「吃什么」；空白的票务说明 / 看点 / 着装不出现。
    const food = { key: 'p3', name: '米线店', type: 'food' } as Place;
    expect(labelsOf(placePanelSections(food))).toEqual([
      '名称',
      '取舍',
      '类型',
      '建议时长',
      '地址',
      '开放说明',
      '怎么到',
      '吃什么',
      '注意事项',
      '口碑依据',
    ]);

    // 已有内容的字段即便不在该类型精简表里也保留，避免旧数据不可编辑。
    const rawFood: TripPlace = {
      name: '米线店',
      type: 'food',
      tips: { dress: '正装', food: '招牌米线' },
    };
    const withContent = labelsOf(placePanelSections(food, undefined, rawFood));
    expect(withContent).toContain('着装');
    expect(withContent).toContain('吃什么');
    expect(withContent).not.toContain('看点');

    // 机场 / 车站：保留开放说明、票务说明；空白的看点 / 吃什么 / 着装收起。
    const airportLabels = labelsOf(
      placePanelSections({ key: 'p1', name: '长水机场', type: 'air' }),
    );
    expect(airportLabels).toContain('开放说明');
    expect(airportLabels).toContain('票务说明');
    expect(airportLabels).not.toContain('看点');
    expect(airportLabels).not.toContain('吃什么');
    expect(airportLabels).not.toContain('着装');

    // 编译后的车站（place_type=station、旧 type=city）按车站口径精简。
    const stationLabels = labelsOf(
      placePanelSections({ key: 'p4', name: '昆明南站', type: 'city', place_type: 'station' }),
    );
    expect(stationLabels).toContain('票务说明');
    expect(stationLabels).not.toContain('看点');
    expect(stationLabels).not.toContain('吃什么');
  });

  it('地点定位状态优先取视图 geo_status，缺省按坐标推断并展示中文标签', () => {
    expect(placeGeoStatus({ ...legacyPlace, geo_status: 'approximate' })).toBe('approximate');
    expect(placeGeoStatus(legacyPlace)).toBe('exact');
    expect(placeGeoStatus({ ...legacyPlace, geo_status: undefined, lat: undefined, lng: undefined })).toBe(
      'unresolved',
    );
    expect(PLACE_GEO_STATUS_LABELS.exact).toContain('精确');
    expect(PLACE_GEO_STATUS_LABELS.approximate).toContain('近似');
    expect(PLACE_GEO_STATUS_LABELS.unresolved).toContain('未定位');
  });
});
