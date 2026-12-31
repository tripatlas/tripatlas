/**
 * 降级示意图的交互能力：瓦片平面 + 按钮缩放 / 复位。
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/core/renderer';
import { SketchMap } from '@tripatlas/ui/online';

const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [
    { key: 'a', name: '甲地', type: 'spot', lat: 25, lng: 102.7 },
    { key: 'b', name: '乙地', type: 'spot', lat: 25.2, lng: 102.9 },
  ],
  segments: [],
  mode_colors: {
    air: '#2563eb',
    road: '#0f766e',
    city: '#b45309',
    walk: '#64748b',
    within: '#7c3aed',
  },
};

function circleSpan(container: HTMLElement): number {
  const circles = [...container.querySelectorAll('circle[data-key]')];
  const xs = circles.map((circle) => Number(circle.getAttribute('cx')));
  return Math.max(...xs) - Math.min(...xs);
}

describe('示意图交互', () => {
  it('选中地点后，点另一落点只切换选择，点地图空白才取消', () => {
    const selected: string[] = [];
    const { container } = render(
      <SketchMap payload={PAYLOAD} spotKey="a" onSelectPlace={key => selected.push(key)}
        onClearSpot={() => selected.push('')} />,
    );
    fireEvent.click(container.querySelector('circle[data-key="b"]')!);
    expect(selected).toEqual(['b']);
    fireEvent.click(screen.getByTestId('map-sketch-view'));
    expect(selected).toEqual(['b', '']);
  });

  it('提供瓦片平面与缩放按钮，放大后落点间距变大、复位后恢复', () => {
    const { container } = render(<SketchMap payload={PAYLOAD} />);

    expect(screen.getByTestId('map-sketch')).toBeTruthy();
    expect(container.querySelectorAll('.ta-sketch__tiles img').length).toBeGreaterThan(0);
    const initial = circleSpan(container);

    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    expect(circleSpan(container)).toBeGreaterThan(initial);

    fireEvent.click(screen.getByRole('button', { name: '回到全程视野' }));
    expect(circleSpan(container)).toBeCloseTo(initial, 5);
  });

  it('底图瓦片加载失败时移除破图占位，只保留点线示意', () => {
    const { container } = render(<SketchMap payload={PAYLOAD} />);
    const images = [...container.querySelectorAll<HTMLImageElement>('.ta-sketch__tiles img')];
    expect(images.length).toBeGreaterThan(0);

    fireEvent.error(images[0]!);

    expect(container.querySelectorAll('.ta-sketch__tiles img').length).toBe(images.length - 1);
    expect(container.querySelectorAll('circle[data-key]').length).toBe(PAYLOAD.places.length);
  });

  it('同起终点多段按段 id 高亮，选中保留方式色并加粗淡化其余线段，点击线段/空白回调取消', () => {
    const segments: MapPayload['segments'] = [
      {
        id: 'seg-a',
        day_no: 1,
        mode: 'city',
        from_key: 'a',
        to_key: 'b',
        from: { lat: 25, lng: 102.7 },
        to: { lat: 25.2, lng: 102.9 },
      },
      {
        id: 'seg-b',
        day_no: 1,
        mode: 'walk',
        from_key: 'a',
        to_key: 'b',
        from: { lat: 25, lng: 102.7 },
        to: { lat: 25.2, lng: 102.9 },
      },
    ];
    const payload: MapPayload = { ...PAYLOAD, segments };
    const selected: string[] = [];
    const { container } = render(
      <SketchMap
        payload={payload}
        activeSegmentId="seg-b"
        onSelectSegment={(id) => selected.push(id)}
      />,
    );

    const active = [...container.querySelectorAll('g[data-line-active="true"]')];
    expect(active).toHaveLength(1);
    expect(active[0]!.getAttribute('data-line-id')).toBe('seg-b');
    const visible = active[0]!.querySelector('line[stroke-width="7"]');
    expect(visible?.getAttribute('stroke')).toBe(PAYLOAD.mode_colors.walk);
    expect(visible?.getAttribute('opacity')).toBe('1');
    const dimmed = [...container.querySelectorAll('g[data-line-id="seg-a"] line')].find(
      (line) => line.getAttribute('opacity') === '0.2',
    );
    expect(dimmed).toBeDefined();
    expect(container.querySelectorAll('g[data-line-mode] path[pointer-events="none"]')).toHaveLength(2);

    fireEvent.click(container.querySelector('line[data-segment-id="seg-a"]')!);
    expect(selected).toEqual(['seg-a']);
    fireEvent.click(screen.getByTestId('map-sketch-view'));
    expect(selected).toEqual(['seg-a', '']);
  });
});
