/**
 * 「看点」→ 地图联动。
 * ---------------------------------------------------------------
 * 行程卡片里的看点不是装饰：点它，地图必须聚焦到那个地点；再点一次回到当前筛选视野。
 * 费用页的「类型」也必须参与地图收敛（收敛到预算含该类型的那些天）。
 */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

import { TripSurface } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';
import type { MapPayload } from '@tripatlas/core/renderer';

const captured = vi.hoisted(() => ({
  spotKey: '',
  activeSegmentId: '',
  filter: undefined as { day_no?: number; mode?: string; category?: string } | undefined,
  payload: null as MapPayload | null,
}));

vi.mock('../../../packages/ui/src/online/components/MapView', () => ({
  MapView: (props: {
    spotKey?: string;
    activeSegmentId?: string;
    filter?: { day_no?: number; mode?: string; category?: string };
    payload: MapPayload | null;
  }) => {
    captured.spotKey = props.spotKey ?? '';
    captured.activeSegmentId = props.activeSegmentId ?? '';
    captured.filter = props.filter;
    captured.payload = props.payload;
    return <div data-testid="mock-map" />;
  },
}));

describe('看点 / 费用类型 → 地图', () => {
  it('点击看点后地图收到单点聚焦，再点一次清空', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    const spot = host.querySelector<HTMLElement>('.spot[data-key]');
    expect(spot).not.toBeNull();
    const key = spot!.getAttribute('data-key') ?? '';
    expect(key.length).toBeGreaterThan(0);

    fireEvent.click(spot!);
    expect(captured.spotKey).toBe(key);

    fireEvent.click(spot!);
    expect(captured.spotKey).toBe('');
  });

  it('点击当日交通卡后，地图按段 id 选中该段（不是单个景点）', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    const mini = host.querySelector<HTMLElement>('.mini[data-from][data-to][data-segment-id]');
    expect(mini).not.toBeNull();
    const segmentId = mini!.getAttribute('data-segment-id') ?? '';
    expect(mini!.getAttribute('data-from') ?? '').not.toBe('');
    expect(mini!.getAttribute('data-to') ?? '').not.toBe('');
    expect(segmentId.length).toBeGreaterThan(0);

    fireEvent.click(mini!);
    expect(captured.activeSegmentId).toBe(segmentId);
    expect(captured.spotKey).toBe('');
  });

  it('费用类型筛选会把类型传给地图（由宿主收敛到含该类型的日子）', () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    fireEvent.click(host.querySelector<HTMLInputElement>('input[data-tab-key="tab-cost"]')!);
    const chip = host.querySelector<HTMLElement>(
      '#costtypebar button[data-ctype]:not([data-ctype=""])',
    );
    expect(chip).not.toBeNull();
    const category = chip!.getAttribute('data-ctype') ?? '';
    expect(category.length).toBeGreaterThan(0);

    act(() => {
      fireEvent.click(chip!);
    });
    expect(captured.filter?.category).toBe(category);
  });
});
