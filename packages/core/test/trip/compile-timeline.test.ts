import { describe, expect, it } from 'vitest';
import {
  compileTrip,
  normalizeTrip,
  validateTrip,
  TRIP_JSON_SCHEMA,
  type Trip,
} from '../../src/trip/index.js';
import type { TripPlanContext } from '../../src/trip/validate.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../../src/trip/golden/zhangjiajie.js';

const TEST_PLAN: TripPlanContext = {
  title: '时间轴测试',
  origin: '长沙',
  destinations: ['张家界'],
  date_from: '2026-01-01',
  date_to: '2026-01-01',
  days: 1,
};

function compileOneDay(trip: Trip, plan: TripPlanContext = TEST_PLAN) {
  return compileTrip(normalizeTrip(trip, plan), plan);
}

describe('编译期时间轴与地点语义', () => {
  it('不再生成 __stay_* 合成住地；末步已在当晚住地时不补自环段', () => {
    const result = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    expect(result.view.places.some((place) => place.key.startsWith('__stay_'))).toBe(false);
    expect(result.provenance.segments['__stay-1']?.step_id).toBeNull();
    expect(result.view.segments.some((segment) => segment.id === '__stay-3')).toBe(false);
    for (const segment of result.view.segments) {
      expect(segment.from_key).not.toBe(segment.to_key);
    }
  });

  it('输出真实地点类型与定位状态（station / area 兜底近似 / 未解析）', () => {
    const golden = compileTrip(normalizeTrip(ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN), ZHANGJIAJIE_PLAN);
    const station = golden.view.places.find((place) => place.key === 'zjj-west');
    expect(station?.place_type).toBe('station');
    expect(station?.type).toBe('city');
    expect(station?.geo_status).toBe('unresolved');

    const trip: Trip = {
      v: 1,
      title: '定位状态',
      places: {
        'lodging-area': {
          name: '甲住宿区',
          type: 'area',
          city: '张家界',
          coords: { lat: 29.117, lng: 110.479, crs: 'gcj02', precision: 'approximate' },
        },
        unknown: { name: '不存在地点甲', type: 'spot' },
      },
      days: [
        {
          title: '第一天',
          steps: [
            { id: 's1', place: 'lodging-area', slot: 'morning', do: '入住' },
            { id: 's2', place: 'unknown', slot: 'afternoon', do: '游览' },
          ],
        },
      ],
    };
    const result = compileOneDay(trip);
    const approximate = result.view.places.find((place) => place.key === 'lodging-area');
    expect(approximate?.place_type).toBe('area');
    expect(approximate?.type).toBe('city');
    expect(approximate?.geo_status).toBe('approximate');
    expect(typeof approximate?.lat).toBe('number');
    const unresolved = result.view.places.find((place) => place.key === 'unknown');
    expect(unresolved?.geo_status).toBe('unresolved');
    expect(unresolved?.lat).toBeUndefined();
    expect(result.issues.some((issue) => issue.code === 'TRIP_PLACE_UNRESOLVED' && issue.path.includes('unknown'))).toBe(true);
  });

  it('timeline 按显式 start_time 排序并保留时段 lead，跨时段时刻可提前', () => {
    const trip: Trip = {
      v: 1,
      title: '显式时间',
      places: {
        a: { name: '景区甲', type: 'spot' },
        b: { name: '景区乙', type: 'spot' },
      },
      days: [
        {
          title: '第一天',
          steps: [
            {
              id: 's1',
              place: 'a',
              slot: 'morning',
              start_time: '09:10',
              do: '游览甲',
              move: { mode: 'taxi', how: '打车' },
            },
            {
              id: 's2',
              place: 'b',
              slot: 'afternoon',
              start_time: '17:30',
              do: '游览乙',
              move: { mode: 'taxi', how: '打车' },
            },
          ],
          meals: {
            breakfast: { text: '早餐', start_time: '08:00' },
            lunch: { text: '午餐', start_time: '12:00' },
            dinner: { text: '晚餐', start_time: '18:30' },
          },
        },
      ],
    };
    const day = compileOneDay(trip).view.days[0];
    expect(day?.timeline?.map((item) => item.key)).toEqual([
      'd1-meal-breakfast',
      'd1-slot-morning',
      'd1-seg-s1',
      'd1-spot-a',
      'd1-meal-lunch',
      'd1-slot-afternoon',
      'd1-seg-s2',
      'd1-spot-b',
      'd1-meal-dinner',
    ]);
    const timeline = day?.timeline ?? [];
    expect(timeline.find((item) => item.key === 'd1-spot-a')?.time).toBe('09:10');
    expect(timeline.find((item) => item.key === 'd1-spot-b')?.time).toBe('17:30');
    expect(timeline.find((item) => item.key === 'd1-meal-dinner')?.time).toBe('18:30');
    expect(timeline.find((item) => item.key === 'd1-meal-breakfast')?.time).toBe('08:00');
  });

  it('同一天重复到访同一地点生成独立 timeline 节点，place_keys 仍去重', () => {
    const trip: Trip = {
      v: 1,
      title: '重复地点',
      places: {
        a: { name: '景区甲', type: 'spot' },
        b: { name: '景区乙', type: 'spot' },
      },
      days: [
        {
          title: '第一天',
          steps: [
            { id: 's1', place: 'a', slot: 'morning', do: '上午游甲' },
            { id: 's2', place: 'b', slot: 'afternoon', do: '下午游乙' },
            { id: 's3', place: 'a', slot: 'evening', do: '晚上再看甲' },
          ],
        },
      ],
    };
    const day = compileOneDay(trip).view.days[0];
    expect(day?.place_keys).toEqual(['a', 'b']);
    const placeNodes = (day?.timeline ?? []).filter((item) => item.kind === 'place');
    expect(placeNodes.map((item) => item.key)).toEqual(['d1-spot-a', 'd1-spot-b', 'd1-spot-a-s3']);
    expect(placeNodes.map((item) => item.ref)).toEqual(['place:a', 'place:b', 'place:a']);
  });

  it('空时段不填「自由安排」，也不产生 slot lead 节点', () => {
    const trip: Trip = {
      v: 1,
      title: '空时段',
      places: { a: { name: '景区甲', type: 'spot' } },
      days: [
        {
          title: '第一天',
          steps: [{ id: 's1', place: 'a', slot: 'morning', do: '游览甲' }],
        },
      ],
    };
    const day = compileOneDay(trip).view.days[0];
    expect(day?.slots.morning).toContain('游览甲');
    expect(day?.slots.afternoon).toBe('');
    expect(day?.slots.evening).toBe('');
    expect(JSON.stringify(day?.slots)).not.toContain('自由安排');
    expect(day?.timeline?.map((item) => item.key)).toEqual(['d1-slot-morning', 'd1-spot-a']);
  });

  it('start_time 合法时保留并进入 Schema，非法格式阻断校验', () => {
    const schema = TRIP_JSON_SCHEMA as any;
    expect(schema.properties.days.items.properties.steps.items.properties.start_time?.pattern).toBe(
      '^([01]\\d|2[0-3]):[0-5]\\d$',
    );
    expect(schema.properties.days.items.properties.meals.properties.breakfast.properties.start_time?.type).toBe('string');

    const valid: any = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
    valid.days[0].steps[0].start_time = '09:30';
    valid.days[0].meals = { ...(valid.days[0].meals ?? {}), breakfast: { text: '早餐', start_time: '08:15' } };
    expect(validateTrip(valid, ZHANGJIAJIE_PLAN).filter((issue) => issue.severity === 'blocking')).toEqual([]);
    const normalized = normalizeTrip(valid, ZHANGJIAJIE_PLAN);
    expect(normalized.days[0]?.steps[0]?.start_time).toBe('09:30');
    expect(normalized.days[0]?.meals?.breakfast?.start_time).toBe('08:15');

    const invalid: any = JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN));
    invalid.days[0].steps[0].start_time = '9:30';
    invalid.days[0].meals = { ...(invalid.days[0].meals ?? {}), breakfast: { text: '早餐', start_time: '24:00' } };
    const codes = validateTrip(invalid, ZHANGJIAJIE_PLAN)
      .filter((issue) => issue.severity === 'blocking')
      .map((issue) => issue.code);
    expect(codes).toContain('TRIP_STEP_TIME');
    expect(codes).toContain('TRIP_MEAL_TIME');
  });
});
