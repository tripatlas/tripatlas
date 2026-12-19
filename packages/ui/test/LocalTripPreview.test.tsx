// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyTrip } from '@tripatlas/core/contract';
import type { ItineraryVersionDetail, Phase, TripData } from '@tripatlas/core';

import { TripPreview } from '../src/local/TripPreview.js';

afterEach(() => cleanup());

function buildTrip(): TripData {
  const trip = createEmptyTrip('成都四日');
  trip.meta = {
    travelers: 2,
    origin: '上海',
    destinations: ['成都'],
    date_from: '2026-05-01',
    date_to: '2026-05-02',
    days: 2,
    nights: 1,
  };
  trip.days = [
    {
      day_no: 1,
      date: '2026-05-01',
      title: '宽窄巷子',
      place_keys: ['p1'],
      slots: { morning: '抵达成都', afternoon: '宽窄巷子', evening: '火锅' },
    },
    {
      day_no: 2,
      date: '2026-05-02',
      title: '熊猫基地',
      place_keys: ['p2'],
      slots: { morning: '熊猫基地', afternoon: '返程', evening: '' },
    },
  ];
  trip.places = [
    { key: 'p1', name: '宽窄巷子', type: 'spot', lat: 30.6696, lng: 104.0557 },
    { key: 'p2', name: '熊猫基地', type: 'spot', lat: 30.73, lng: 104.14 },
  ];
  trip.budget_items = [
    { id: 'b1', day_no: 1, category: '餐饮', item: '火锅', low: 100, high: 200 },
  ];
  return trip;
}

function detail(phases: Phase[]): Pick<ItineraryVersionDetail, 'data' | 'phases'> {
  return { data: buildTrip(), phases };
}

describe('本地只读行程预览', () => {
  it('挂载共享渲染器的静态产物，不包含运行时脚本与数据区，并保留阶段展示', () => {
    const { container } = render(
      <TripPreview
        {...detail([
          { id: 'phase-1', name: '成都', start_day_no: 1, end_day_no: 2, source: 'manual' },
        ])}
      />,
    );
    const preview = screen.getByTestId('local-trip-preview');
    expect(preview).toBeTruthy();
    const host = preview.querySelector('.trip-render-host--static') as HTMLElement;
    expect(host).toBeTruthy();
    expect(host.querySelectorAll('.daycard')).toHaveLength(2);
    expect(host.textContent).toContain('宽窄巷子');
    expect(host.textContent).toContain('熊猫基地');
    expect(host.querySelector('#costpanel')).toBeTruthy();
    expect(host.querySelector('#staypanel')).toBeTruthy();
    expect(host.querySelector('#map')).toBeTruthy();
    expect(host.querySelector('script#trip-renderer')).toBeNull();
    expect(host.querySelector('script#trip-data')).toBeNull();
    expect(preview.querySelector('script')).toBeNull();
    expect(screen.getByTestId('local-trip-phases').textContent).toContain('成都（第 1–2 天）');

    const scopedCss = container.querySelector('[data-testid="local-trip-preview-css"]')?.textContent ?? '';
    expect(scopedCss).toContain('.trip-render-host ');
    expect(scopedCss).not.toContain('html,body{');
  });

  it('无阶段时不渲染阶段区；行程数据异常时给出错误提示且不抛错', () => {
    const ok = render(<TripPreview {...detail([])} />);
    expect(ok.queryByTestId('local-trip-phases')).toBeNull();
    cleanup();

    const broken = render(
      <TripPreview data={{} as TripData} phases={[]} />,
    );
    expect(broken.getByRole('alert').textContent).toContain('行程预览生成失败');
  });
});
