import type { Trip, TripCost, TripDay } from '@tripatlas/core';

export interface TripFixtureOptions {
  days?: number;
  origin?: string;
  destination?: string;
  spotName?: string;
  nightCost?: TripCost;
  /** 第 1 天晚餐费用（用于预算估算测试）。 */
  dinnerCost?: TripCost;
}

/** 生成一份最小但可通过 Trip v1 校验的行程（含去程/返程城际交通与住宿）。 */
export function minimalTrip(title: string, options: TripFixtureOptions = {}): Trip {
  const {
    days = 1,
    origin = '上海',
    destination = '杭州',
    spotName = '西湖',
    nightCost = { low: 100, high: 200 },
    dinnerCost,
  } = options;
  const places: Trip['places'] = {
    sight: { name: spotName, type: 'spot', city: destination },
    stay: { name: `${destination}${spotName}片区`, type: 'area', city: destination },
    home: { name: origin, type: 'city', city: origin },
  };
  const fixtureDays: TripDay[] = [];
  if (days <= 1) {
    fixtureDays.push({
      title: '第一天',
      steps: [
        {
          id: 'd1-1',
          place: 'sight',
          do: `游览${spotName}`,
          move: { mode: 'rail', how: `高铁 ${origin}→${destination}`, duration_min: 60, cost: { low: 73, high: 100 } },
        },
        {
          id: 'd1-2',
          place: 'home',
          do: '返程',
          move: { mode: 'rail', how: `高铁 ${destination}→${origin}`, duration_min: 60 },
        },
      ],
      ...(dinnerCost ? { meals: { dinner: { text: '当地晚餐', cost: dinnerCost } } } : {}),
    });
  } else {
    for (let d = 1; d < days; d += 1) {
      fixtureDays.push({
        title: `第 ${d} 天`,
        steps: [
          {
            id: `d${d}-1`,
            place: 'sight',
            do: `游览${spotName}`,
            ...(d === 1
              ? {
                  move: {
                    mode: 'rail' as const,
                    how: `高铁 ${origin}→${destination}`,
                    duration_min: 60,
                    cost: { low: 73, high: 100 },
                  },
                }
              : {}),
          },
        ],
        ...(d === 1 && dinnerCost ? { meals: { dinner: { text: '当地晚餐', cost: dinnerCost } } } : {}),
        night: { area: 'stay', cost: nightCost },
      });
    }
    fixtureDays.push({
      title: `第 ${days} 天`,
      steps: [
        {
          id: `d${days}-1`,
          place: 'home',
          do: '返程',
          move: { mode: 'rail', how: `高铁 ${destination}→${origin}`, duration_min: 60 },
        },
      ],
    });
  }
  return { v: 1, title, places, days: fixtureDays };
}
