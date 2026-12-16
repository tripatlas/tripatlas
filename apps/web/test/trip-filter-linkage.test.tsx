/**
 * 行程 / 费用筛选 → 地图聚焦的联动测试。
 * ---------------------------------------------------------------
 * - 纯函数：日期 / 费用类型命中日期集合可各自单独生效，交集为空不兜底；
 * - 集成：TripSurface 消费 `trip:filter`，把命中地点 key 交给 MapView 聚焦；
 * 筛选生效时不再回落到默认 focusKeys。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/shared/renderer';

import { hasTripFilter, segmentsForFilter, TripSurface } from '../src/components/TripSurface';
import { buildReferenceTrip } from '../src/data/referenceTrip';

/** 抓取 TripSurface 传给 MapView 的 focusKeys / empty（不依赖真实地图实现）。 */
const captured = vi.hoisted(() => ({
  focusKeys: undefined as string[] | undefined,
  empty: undefined as boolean | undefined,
}));
vi.mock('../../../packages/ui/src/online/components/MapView', () => ({
  MapView: (props: { focusKeys?: string[]; empty?: boolean }) => {
    captured.focusKeys = props.focusKeys;
    captured.empty = props.empty;
    return <div data-testid="mock-map" />;
  },
}));

/** 最小地图载荷：4 段、2 天。 */
function makePayload(): MapPayload {
  return {
    coordinate_system: 'GCJ-02',
    places: [
      { key: 'a', name: 'A', type: 'city', lat: 1, lng: 2 },
      { key: 'b', name: 'B', type: 'air', lat: 3, lng: 4 },
      { key: 'c', name: 'C', type: 'spot', lat: 5, lng: 6 },
      { key: 'd', name: 'D', type: 'spot', lat: 7, lng: 8 },
      { key: 'e', name: 'E', type: 'spot', lat: 9, lng: 10 },
    ],
    segments: [
      { id: 's1', day_no: 1, mode: 'air', from_key: 'a', to_key: 'b', from: {}, to: {} },
      { id: 's2', day_no: 2, mode: 'air', from_key: 'c', to_key: 'd', from: {}, to: {} },
      { id: 's3', day_no: 1, mode: 'within', from_key: 'b', to_key: 'e', from: {}, to: {} },
      { id: 's4', day_no: 2, mode: 'road', from_key: 'd', to_key: 'e', from: {}, to: {} },
    ],
    mode_colors: { air: '#f00', road: '#0f0', city: '#00f', walk: '#ff0', within: '#0ff' },
  };
}

describe('segmentsForFilter（Web）', () => {
  const payload = makePayload();

  it('仅选日期：筛出该天的所有段', () => {
    expect(segmentsForFilter(payload, { day_no: 1 }).map((s) => s.id)).toEqual(['s1', 's3']);
  });

  it('仅选费用命中日期集合：筛出这些天的段', () => {
    expect(segmentsForFilter(payload, { days: [2] }).map((s) => s.id)).toEqual(['s2', 's4']);
  });

  it('日期 + 费用日期集合：取交集', () => {
    expect(segmentsForFilter(payload, { day_no: 2, days: [2] }).map((s) => s.id)).toEqual([
      's2',
      's4',
    ]);
    expect(segmentsForFilter(payload, { day_no: 2, days: [1] })).toEqual([]);
  });

  it('空交集 / 空条件语义清晰：空 days 是筛选生效但为空，不是无筛选', () => {
    expect(segmentsForFilter(payload, {})).toBe(payload.segments);
    expect(hasTripFilter({})).toBe(false);
    expect(hasTripFilter({ category: '餐饮' })).toBe(true);
    expect(hasTripFilter({ cost_day_no: 2 })).toBe(true);
    expect(hasTripFilter({ days: [] })).toBe(true);
    expect(hasTripFilter({ day_no: 2 })).toBe(true);
    expect(segmentsForFilter(payload, { days: [] })).toEqual([]);
  });
});

describe('TripSurface.onFilter', () => {
  it('派发 trip:filter 日期事件后，把该天段端点 + 当天地点交给地图聚焦', () => {
    const trip = buildReferenceTrip();
    render(<TripSurface data={trip} focusKeys={['fallback']} />);

    act(() => {
      document.dispatchEvent(new CustomEvent('trip:filter', { detail: { day_no: 1 } }));
    });

    const day1 = trip.days.find((d) => d.day_no === 1);
    const expected = [
      ...new Set([
        ...trip.segments
          .filter((s) => s.day_no === 1)
          .flatMap((s) => [s.from_key, s.to_key]),
        ...(day1?.place_keys ?? []),
      ]),
    ];
    expect(expected.length).toBeGreaterThan(0);
    expect(captured.focusKeys).toEqual(expected);
    expect(captured.empty).toBe(false);
  });

  it('费用类型事件只按命中日期集合收敛；无筛选时回退到默认 focusKeys', () => {
    const trip = buildReferenceTrip();
    render(<TripSurface data={trip} focusKeys={['fallback']} />);

    const category = trip.budget_items[0]!.category;
    const expectedDays = [
      ...new Set(trip.budget_items.filter((b) => b.category === category).map((b) => b.day_no)),
    ].sort();
    act(() => {
      document.dispatchEvent(
        new CustomEvent('trip:filter', { detail: { category, days: expectedDays } }),
      );
    });
    const expected = [
      ...new Set([
        ...trip.segments
          .filter((s) => expectedDays.includes(s.day_no))
          .flatMap((s) => [s.from_key, s.to_key]),
        ...trip.days
          .filter((d) => expectedDays.includes(d.day_no))
          .flatMap((d) => d.place_keys),
      ]),
    ];
    expect(expected.length).toBeGreaterThan(0);
    expect(captured.focusKeys).toEqual(expected);

    act(() => {
      document.dispatchEvent(new CustomEvent('trip:filter', { detail: {} }));
    });
    expect(captured.focusKeys).toEqual(['fallback']);
    expect(captured.empty).toBe(false);
  });

  it('筛选生效但交集为空：focusKeys 为空并标记地图空态，不回落默认 focusKeys', () => {
    const trip = buildReferenceTrip();
    render(<TripSurface data={trip} focusKeys={['fallback']} />);
    act(() => {
      document.dispatchEvent(new CustomEvent('trip:filter', { detail: { days: [] } }));
    });
    expect(captured.focusKeys).toEqual([]);
    expect(captured.empty).toBe(true);
  });
});
