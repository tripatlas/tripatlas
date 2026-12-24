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
});
