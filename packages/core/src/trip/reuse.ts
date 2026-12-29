import { addDaysToIsoDate } from '../services/draftPlanSync.js';
import { TRIP_MOVE_MODE_LABELS } from './types.js';
import type { Trip, TripCost, TripDay, TripMealSlot, TripPlace, TripStep } from './types.js';

/** 复用预览只展示脱敏路线中保留的交通和活动说明。 */
export function reusableStepDescription(step: TripStep): string {
  return [step.move?.how, step.do].filter(Boolean).join('，');
}

export function routeEndDate(dateFrom: string, days: number): string {
  if (days > 365) throw new Error('行程不能超过 365 天');
  const end = addDaysToIsoDate(dateFrom, days - 1);
  if (!Number.isInteger(days) || days < 1 || addDaysToIsoDate(dateFrom, 0) !== dateFrom || !end || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
    throw new Error('请选择有效的出发日期和行程天数');
  }
  return end;
}

function price({ low, high, basis }: TripCost): TripCost {
  return { low, high, ...(basis && { basis }) };
}

/** 重建作者态而非删除黑名单字段。原键可能含外部标识，按引用顺序重新分配。 */
export function buildReusableRoute(
  source: Trip,
  { title, includeBudget, includeDescriptions }: { title: string; includeBudget: boolean; includeDescriptions: boolean },
): Trip {
  const places: Record<string, TripPlace> = {};
  const keys = new Map<string, string>();
  function placeKey(old: string): string {
    const existing = keys.get(old);
    if (existing) return existing;
    const place = source.places[old];
    if (!place || !Object.hasOwn(source.places, old)) throw new Error('路线中有找不到的地点');
    const key = `p${keys.size + 1}`;
    keys.set(old, key);
    const { name, type, city, coords, ticket } = place;
    places[key] = {
      name, type, ...(city && { city }),
      ...(coords && { coords: { lat: coords.lat, lng: coords.lng, crs: coords.crs,
        ...(coords.precision && { precision: coords.precision }), ...(coords.source && { source: coords.source }) } }),
      ...(includeBudget && ticket && { ticket: { ...price(ticket), ...(ticket.optional && { optional: true }) } }),
    };
    return key;
  }
  const days = source.days.map(({ steps, night, meals }, i): TripDay => {
    const day: TripDay = {
      title: `第 ${i + 1} 天`,
      steps: steps.map(({ place, slot, start_time, move, do: action }, j) => ({
        id: `d${i + 1}-${j + 1}`, place: placeKey(place),
        ...(slot && { slot }), ...(start_time && { start_time }),
        do: includeDescriptions ? action : '到达',
        ...(move && { move: {
          mode: move.mode, how: includeDescriptions ? move.how : TRIP_MOVE_MODE_LABELS[move.mode],
          ...(move.from && { from: placeKey(move.from) }),
          ...(move.duration_min && { duration_min: move.duration_min }),
          ...(includeBudget && move.category && { category: move.category }),
          ...(includeBudget && move.cost && { cost: price(move.cost) }),
        } }),
      })),
    };
    // 非末日必须保留住宿节点；零区间不生成预算项。
    if (night) day.night = {
      area: placeKey(night.area), ...(night.hotel && { hotel: placeKey(night.hotel) }),
      cost: includeBudget ? price(night.cost) : { low: 0, high: 0 },
    };
    if (includeBudget && meals) {
      const labels: Record<TripMealSlot, string> = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' };
      for (const slot of ['breakfast', 'lunch', 'dinner'] as const) {
        const cost = meals[slot]?.cost;
        if (cost) (day.meals ??= {})[slot] = { text: labels[slot], cost: price(cost) };
      }
    }
    return day;
  });
  return {
    v: 1, title: title.trim(), places, days,
    ...(includeBudget && source.extras?.length && { extras: source.extras.map(({ day, category, low, high }, i) => ({
      label: `${category ?? '其他费用'} ${i + 1}`, low, high, ...(day && { day }), ...(category && { category }),
    })) }),
  };
}
