/**
 * M3 · 就地编辑纯函数层（`@tripatlas/core/edit`）用例。
 * ---------------------------------------------------------------
 * 每个函数至少 1 条正常路径 + 1 条边界/异常路径；**所有用例都断言不可变**
 * ——操作前后对比入参的深拷贝，原对象必须逐字节不变（R-2：`TripData` 结构不变）。
 */
import { describe, expect, it } from 'vitest';

import { CONTRACT_VERSION, RENDERER_VERSION } from '../../src/contract/index.js';
import {
  addPlaceToDay,
  applyTextEdit,
  dayOf,
  diffTrips,
  movePlace,
  movePlaceToDay,
  nextPlaceKey,
  nextSegmentMode,
  removePlaceFromDay,
  setSegmentMode,
  updatePlaceAttrs,
  updateRating,
} from '../../src/edit/index.js';
import type { TripData } from '../../src/types/index.js';
import { deepClone } from '../helpers/fixture.js';

/** 构造一份最小但结构完整的行程（3 天 / 3 个地点 / 2 段交通 / 2 条餐食）。 */
function buildTrip(): TripData {
  return {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title: '测试行程',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['大理'],
      date_from: '2031-05-01',
      date_to: '2031-05-03',
      days: 3,
      nights: 2,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        title: 'D1 抵达',
        place_keys: ['p_a', 'p_b'],
        slots: { morning: '航班', afternoon: '入住', evening: '夜游' },
        meal_ids: ['m1_lunch'],
        note: '带外套',
      },
      {
        day_no: 2,
        title: 'D2 环湖',
        place_keys: ['p_c'],
        slots: { morning: '', afternoon: '环湖', evening: '' },
        meal_ids: ['m2_dinner'],
      },
      {
        day_no: 3,
        title: 'D3 返程',
        place_keys: [],
        slots: { morning: '返程', afternoon: '', evening: '' },
      },
    ],
    places: [
      { key: 'p_a', name: '机场', type: 'air', lat: 30.2, lng: 120.4 },
      { key: 'p_b', name: '客栈', type: 'hotel' },
      { key: 'p_c', name: '湖边', type: 'spot', lat: 25.6, lng: 100.2 },
    ],
    place_infos: {},
    ratings: { p_c: { place_key: 'p_c', score: '4.5', verdict: '值得去' } },
    meals: {
      m1_lunch: { id: 'm1_lunch', day_no: 1, slot: 'lunch', text: '米线' },
      m2_dinner: { id: 'm2_dinner', day_no: 2, slot: 'dinner', text: '烤鱼' },
    },
    segments: [
      { id: 's1', day_no: 1, mode: 'air', from_key: 'p_a', to_key: 'p_b' },
      { id: 's2', day_no: 2, mode: 'road', from_key: 'p_b', to_key: 'p_c' },
    ],
    transit_details: {},
    budget_items: [],
  };
}

/** 断言操作没有改动入参（不可变红线）。 */
function expectUnchanged(source: TripData, snapshot: TripData): void {
  expect(source).toEqual(snapshot);
  expect(JSON.stringify(source)).toBe(JSON.stringify(snapshot));
}

describe('M3 · applyTextEdit（转调投影层，不另写一套）', () => {
  it('改时段正文 → 只有该字段变，且原文案仍在', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = applyTextEdit(trip, 'day:1:slot:afternoon', '先睡一觉');

    expect(next.days[0]!.slots.afternoon).toBe('先睡一觉');
    expect(next.days[0]!.slots.morning).toBe('航班');
    expect(next.days[0]!.title).toBe('D1 抵达');
    expectUnchanged(trip, snapshot);
  });

  it('时段正文允许清空；当日标题不允许清空（抛中文错）', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    expect(applyTextEdit(trip, 'day:1:slot:morning', '').days[0]!.slots.morning).toBe('');
    expect(() => applyTextEdit(trip, 'day:1:title', '  ')).toThrow(/标题不能为空/);
    expect(() => applyTextEdit(trip, 'day:1:spot:p_a', '   ')).toThrow(/名称不能为空/);
    expect(() => applyTextEdit(trip, 'seg:s1', 'x')).toThrow(/不支持文字级编辑/);
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · movePlace（同一天内重排）', () => {
  it('把第 2 个地点挪到最前 → 顺序变化，集合不变', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = movePlace(trip, 1, 1, 0);

    expect(next.days[0]!.place_keys).toEqual(['p_b', 'p_a']);
    // 其它天与地点字典原样。
    expect(next.days[1]!.place_keys).toEqual(['p_c']);
    expect(next.places).toEqual(trip.places);
    expectUnchanged(trip, snapshot);
  });

  it('同位置返回等价副本；越界 / 不存在的天抛错', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const same = movePlace(trip, 1, 1, 1);
    expect(same).not.toBe(trip);
    expect(same.days[0]!.place_keys).toEqual(['p_a', 'p_b']);
    expect(same.days[0]).not.toBe(trip.days[0]);

    expect(() => movePlace(trip, 1, 0, 2)).toThrow(/越界/);
    expect(() => movePlace(trip, 1, -1, 0)).toThrow(/越界/);
    expect(() => movePlace(trip, 9, 0, 0)).toThrow(/找不到第 9 天/);
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · addPlaceToDay（行内「+」新增地点）', () => {
  it('新增到当天末尾，同时在地点字典建记录；同名可重复添加但 key 不同', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const added = addPlaceToDay(trip, 1, { name: '  喜洲古镇  ' });

    const key = added.days[0]!.place_keys.at(-1)!;
    expect(added.days[0]!.place_keys).toEqual(['p_a', 'p_b', key]);
    const place = added.places.find((item) => item.key === key)!;
    expect(place).toEqual({ key, name: '喜洲古镇', type: 'spot' });

    const twice = addPlaceToDay(added, 1, { name: '喜洲古镇', type: 'food' });
    const secondKey = twice.days[0]!.place_keys.at(-1)!;
    expect(secondKey).not.toBe(key);
    expect(twice.places.filter((item) => item.name === '喜洲古镇')).toHaveLength(2);
    expect(twice.places.find((item) => item.key === secondKey)!.type).toBe('food');
    expectUnchanged(trip, snapshot);
  });

  it('空名 / 纯空白 / 未知类型 / 不存在的天 → 抛中文错', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    expect(() => addPlaceToDay(trip, 1, { name: '' })).toThrow(/名称不能为空/);
    expect(() => addPlaceToDay(trip, 1, { name: '  ' })).toThrow(/名称不能为空/);
    expect(() =>
      addPlaceToDay(trip, 1, { name: 'x', type: 'volcano' as never }),
    ).toThrow(/未知的地点类型/);
    expect(() => addPlaceToDay(trip, 7, { name: 'x' })).toThrow(/找不到第 7 天/);
    expectUnchanged(trip, snapshot);
  });

  it('nextPlaceKey 跳过已被占用的 p_<n>', () => {
    const trip = buildTrip();
    expect(nextPlaceKey(trip)).toBe('p_1');
    const withClash: TripData = {
      ...trip,
      places: [...trip.places, { key: 'p_1', name: '占位', type: 'spot' }, { key: 'p_4', name: '占位2', type: 'spot' }],
    };
    expect(nextPlaceKey(withClash)).toBe('p_5');
  });
});

describe('M3 · removePlaceFromDay（只解除当天引用）', () => {
  it('移除后该天少一个 key，地点字典保留（其它天仍可能引用）', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = removePlaceFromDay(trip, 1, 'p_a');

    expect(next.days[0]!.place_keys).toEqual(['p_b']);
    expect(next.places.map((place) => place.key)).toContain('p_a');
    expectUnchanged(trip, snapshot);
  });

  it('允许移除当天最后一个地点；不存在的地点 / 天抛错', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    expect(removePlaceFromDay(trip, 2, 'p_c').days[1]!.place_keys).toEqual([]);
    expect(() => removePlaceFromDay(trip, 2, 'p_a')).toThrow(/第 2 天没有地点/);
    expect(() => removePlaceFromDay(trip, 42, 'p_a')).toThrow(/找不到第 42 天/);
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · movePlaceToDay（跨天移动）', () => {
  it('源天移除、目标天追加到末尾', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = movePlaceToDay(trip, 1, 'p_a', 3);

    expect(next.days[0]!.place_keys).toEqual(['p_b']);
    expect(next.days[2]!.place_keys).toEqual(['p_a']);
    expect(next.places).toEqual(trip.places);
    expectUnchanged(trip, snapshot);
  });

  it('同天移动是 no-op；源天没有该地点 / 目标天不存在抛错', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const same = movePlaceToDay(trip, 1, 'p_a', 1);
    expect(same.days[0]!.place_keys).toEqual(['p_a', 'p_b']);
    expect(same).not.toBe(trip);

    expect(() => movePlaceToDay(trip, 1, 'p_c', 2)).toThrow(/第 1 天没有地点/);
    expect(() => movePlaceToDay(trip, 1, 'p_a', 99)).toThrow(/找不到第 99 天/);
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · setSegmentMode（点方式标签循环切换）', () => {
  it('切换成功，其它交通段原样', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = setSegmentMode(trip, 's2', 'walk');

    expect(next.segments.find((segment) => segment.id === 's2')!.mode).toBe('walk');
    expect(next.segments.find((segment) => segment.id === 's1')).toEqual(
      trip.segments.find((segment) => segment.id === 's1'),
    );
    expectUnchanged(trip, snapshot);
  });

  it('未知方式 / 不存在的段抛错；nextSegmentMode 循环 air→road→city→walk→within→air', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    expect(() => setSegmentMode(trip, 's1', 'boat' as never)).toThrow(/未知的交通方式/);
    expect(() => setSegmentMode(trip, 'nope', 'air')).toThrow(/找不到交通段/);

    expect(nextSegmentMode('air')).toBe('road');
    expect(nextSegmentMode('road')).toBe('city');
    expect(nextSegmentMode('city')).toBe('walk');
    expect(nextSegmentMode('walk')).toBe('within');
    expect(nextSegmentMode('within')).toBe('air');
    expect(nextSegmentMode(undefined)).toBe('air');
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · updatePlaceAttrs（属性级）', () => {
  it('改名称 / 类型 / 经纬度 / 地址 / 开放说明', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = updatePlaceAttrs(trip, 'p_b', {
      name: ' 听松客栈 ',
      type: 'hotel',
      lat: 25.7,
      lng: 100.1,
      address: '大理古城',
      open_note: '8:00–22:00',
    });

    const place = next.places.find((item) => item.key === 'p_b')!;
    expect(place).toEqual({
      key: 'p_b',
      name: '听松客栈',
      type: 'hotel',
      lat: 25.7,
      lng: 100.1,
      address: '大理古城',
      open_note: '8:00–22:00',
    });
    // 其它地点原样（引用也未变）。
    expect(next.places.find((item) => item.key === 'p_a')).toBe(
      trip.places.find((item) => item.key === 'p_a'),
    );
    expectUnchanged(trip, snapshot);
  });

  it('undefined 删除可选字段；名称清空 / 经纬度越界 / 删除必填字段抛错', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);

    const cleared = updatePlaceAttrs(trip, 'p_a', { lat: undefined, lng: undefined });
    const place = cleared.places.find((item) => item.key === 'p_a')!;
    expect('lat' in place).toBe(false);
    expect('lng' in place).toBe(false);

    expect(() => updatePlaceAttrs(trip, 'p_a', { name: '   ' })).toThrow(/名称不能为空/);
    expect(() => updatePlaceAttrs(trip, 'p_a', { name: undefined })).toThrow(/名称不能为空/);
    expect(() => updatePlaceAttrs(trip, 'p_a', { type: undefined })).toThrow(/类型不能为空/);
    expect(() => updatePlaceAttrs(trip, 'p_a', { lat: 91 })).toThrow(/纬度/);
    expect(() => updatePlaceAttrs(trip, 'p_a', { lat: -90.5 })).toThrow(/纬度/);
    expect(() => updatePlaceAttrs(trip, 'p_a', { lng: 180.1 })).toThrow(/经度/);
    expect(() => updatePlaceAttrs(trip, 'p_zzz', { name: 'x' })).toThrow(/找不到地点/);
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · updateRating（口碑条目）', () => {
  it('改已有口碑的评分与取舍', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const next = updateRating(trip, 'p_c', {
      score: '4.8',
      verdict: '必去',
      duration: '3 小时',
      platform: '大众点评 2.1 万条',
      ticket: '¥40',
      evidence: '日落最好',
    });

    expect(next.ratings['p_c']).toEqual({
      place_key: 'p_c',
      score: '4.8',
      verdict: '必去',
      duration: '3 小时',
      platform: '大众点评 2.1 万条',
      ticket: '¥40',
      evidence: '日落最好',
    });
    // 其它天和其它口碑原样。
    expect(next.days).toEqual(trip.days);
    expectUnchanged(trip, snapshot);
  });

  it('口碑不存在时按 patch 新建；非法 verdict / 空 placeKey 抛错；undefined 删字段', () => {
    const trip = buildTrip();
    const snapshot = deepClone(trip);
    const created = updateRating(trip, 'p_a', { score: '4.0' });
    expect(created.ratings['p_a']).toEqual({ place_key: 'p_a', score: '4.0' });

    const removed = updateRating(created, 'p_c', { score: undefined, verdict: undefined });
    expect(removed.ratings['p_c']).toEqual({ place_key: 'p_c' });

    expect(() => updateRating(trip, 'p_c', { verdict: '一般' as never })).toThrow(/必去/);
    expect(() => updateRating(trip, '', { score: '1' })).toThrow(/地点 key/);
    expectUnchanged(trip, snapshot);
  });
});

describe('M3 · diffTrips（撤销 / 改动清单）', () => {
  it('只改一处正文 → 只有那一天有时段变化，其余天不变', () => {
    const before = buildTrip();
    const after = applyTextEdit(before, 'day:1:slot:afternoon', '先睡一觉');
    const diff = diffTrips(before, after);

    expect(diff.has_changes).toBe(true);
    expect(diff.changed_day_nos).toEqual([1]);
    const day1 = diff.days.find((day) => day.day_no === 1)!;
    expect(day1.changed).toBe(true);
    expect(day1.lines).toEqual([
      expect.objectContaining({ kind: 'value', label: '下午', before: '入住', after: '先睡一觉' }),
    ]);
    expect(day1.lines[0]?.targets?.after).toEqual({ kind: 'day', day_no: 1, part: 'slot', slot: 'afternoon' });
    expect(diff.days.find((day) => day.day_no === 2)!.changed).toBe(false);
    expect(diff.days.find((day) => day.day_no === 3)!.changed).toBe(false);
  });

  it('跨天移动 → 两天各报地点变化', () => {
    const before = buildTrip();
    const after = movePlaceToDay(before, 1, 'p_a', 3);
    const diff = diffTrips(before, after);

    expect(diff.changed_day_nos).toEqual([1, 3]);
    expect(diff.days.find((day) => day.day_no === 1)!.lines[0]).toMatchObject({ kind: 'removed', label: '移除地点' });
    expect(diff.days.find((day) => day.day_no === 3)!.lines[0]).toMatchObject({ kind: 'added', label: '新增地点' });
    expect(diff.days.find((day) => day.day_no === 2)!.changed).toBe(false);
  });

  it('只改交通方式 → 只报交通方式；未改数据 → 无变化；新增天 → 新增一天', () => {
    const before = buildTrip();

    const modeOnly = diffTrips(before, setSegmentMode(before, 's1', 'road'));
    expect(modeOnly.changed_day_nos).toEqual([1]);
    expect(modeOnly.days.find((day) => day.day_no === 1)!.lines).toEqual([
      expect.objectContaining({
        kind: 'value',
        label: '交通 · 机场 → 客栈 · 方式',
        before: '航班',
        after: '城际公路',
      }),
    ]);
    expect(modeOnly.days.find((day) => day.day_no === 1)!.lines[0]?.targets).toEqual({
      before: { kind: 'segment', day_no: 1, segment_id: 's1' },
      after: { kind: 'segment', day_no: 1, segment_id: 's1' },
    });

    const same = diffTrips(before, buildTrip());
    expect(same.has_changes).toBe(false);
    expect(same.changed_day_nos).toEqual([]);

    const extraDay: TripData = {
      ...before,
      days: [
        ...before.days,
        { day_no: 4, title: 'D4 加一天', place_keys: [], slots: { morning: '', afternoon: '', evening: '' } },
      ],
    };
    const added = diffTrips(before, extraDay);
    const addedDay = added.days.find((day) => day.day_no === 4)!;
    expect(addedDay.added).toBe(true);
    expect(addedDay.lines[0]).toMatchObject({ kind: 'added', label: '新增一天', after: 'D4 加一天' });
    expect(addedDay.lines[0]?.targets?.after).toEqual({ kind: 'day', day_no: 4, part: 'day' });
  });

  it('餐食 / 备注 / 标题各自单独成行', () => {
    const before = buildTrip();
    const meals = applyTextEdit(before, 'day:2:meal:dinner', '火锅');
    expect(diffTrips(before, meals).days.find((day) => day.day_no === 2)!.lines).toEqual([
      expect.objectContaining({ kind: 'value', label: '晚餐', before: '烤鱼', after: '火锅' }),
    ]);

    const note = applyTextEdit(before, 'day:1:note', '');
    expect(diffTrips(before, note).days.find((day) => day.day_no === 1)!.lines[0]?.label).toBe('备注');

    const title = applyTextEdit(before, 'day:2:title', 'D2 环洱海');
    expect(diffTrips(before, title).days.find((day) => day.day_no === 2)!.lines).toEqual([
      expect.objectContaining({ kind: 'value', label: '标题', before: 'D2 环湖', after: 'D2 环洱海' }),
    ]);
  });
});

describe('M3 · dayOf（只读取某天）', () => {
  it('取到原对象；不存在的天抛中文错', () => {
    const trip = buildTrip();
    expect(dayOf(trip, 1)).toBe(trip.days[0]);
    expect(() => dayOf(trip, 0)).toThrow(/大于 0 的整数/);
    expect(() => dayOf(trip, 5)).toThrow(/找不到第 5 天/);
  });
});
