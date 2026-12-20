/**
 * 服务端测试共用的 Trip v1 作者态夹具。
 *
 * 生成一份最小但能通过 Trip v1 校验的行程：
 * - 1 天：去程城际交通 + 景点 + 返程；其它天数：前 N-1 天景点 + 住宿（第 1 天带去程交通），第 N 天返程；
 * - 默认参数与 `createPlan` 的默认计划（无日期、无预算）兼容；计划有明确天数时请传 `days` 对齐。
 */
import type { Trip, TripCost, TripDay, TripPlace, TripStep } from '@tripatlas/core';

export type { Trip, TripCost };

export interface TripV1Options {
  days?: number;
  origin?: string;
  destination?: string;
  spotName?: string;
  /** 每晚住宿费用（默认 100–200 元/组）。 */
  nightCost?: TripCost;
  /** 第 1 天晚餐费用（用于预算估算测试）。 */
  dinnerCost?: TripCost;
  /** 去程城际交通费用（默认 73–100 元/人）。 */
  outboundCost?: TripCost;
}

/** 生成一份可通过校验的 Trip v1（默认 1 天、上海→杭州）。 */
export function buildTripV1(title: string, options: TripV1Options = {}): Trip {
  const {
    days = 1,
    origin = '上海',
    destination = '杭州',
    spotName = '西湖',
    nightCost = { low: 100, high: 200 },
    dinnerCost,
    outboundCost = { low: 73, high: 100 },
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
          move: { mode: 'rail', how: `高铁 ${origin}→${destination}`, duration_min: 60, cost: outboundCost },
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
                    cost: outboundCost,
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

/** 深拷贝夹具，避免用例间互相污染。 */
export function cloneTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export type { TripDay, TripPlace, TripStep };
