import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { renderTripHtml } from '@tripatlas/core/renderer';
import { TripSurface } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';

function fixture() {
  const trip = buildReferenceTrip();
  const [first, second] = trip.days;
  trip.days = [first!, second!, { ...trip.days[2]!, place_keys: [], timeline: [] }];
  trip.segments = trip.segments.filter(segment => segment.day_no < 3);
  trip.places = trip.places.map(place => {
    if (place.key !== 'yl_2') return place;
    const { lat: _lat, lng: _lng, ...unlocated } = place;
    return unlocated;
  });
  const seed = trip.budget_items[0]!;
  trip.budget_items = [
    { ...seed, id: 'fare', day_no: 1, category: '城际交通' },
    { ...seed, id: 'meal', day_no: 2, category: '餐饮' },
    { ...seed, id: 'sight', day_no: 3, category: '门票' },
  ];
  return trip;
}

describe('地图只响应当前页签的筛选', () => {
  it('示意图清理不匹配的选中并保留容器，清除预算筛选不动行程日', async () => {
    const { container, rerender } = render(<TripSurface data={fixture()} enableMap={false} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    const click = (selector: string) => fireEvent.click(host.querySelector(selector)!);
    const map = () => screen.getByTestId('map-sketch');
    const full = map().querySelectorAll('circle[data-key]').length;
    click('#daybar button[data-day="1"]');
    expect(map().querySelector('circle[data-key="yl_1"]')).not.toBeNull();
    expect(map().querySelector('circle[data-key="yl_3"]')).toBeNull();
    fireEvent.click(map().querySelector('circle[data-key="yl_1"]')!);
    expect(screen.getByTestId('map-info-card')).toBeTruthy();

    click('input[data-tab-key="tab-cost"]');
    expect(map().querySelectorAll('circle[data-key]').length).toBe(full);
    click('#costdaybar button[data-cday="2"]');
    click('#costtypebar button[data-ctype="餐饮"]');
    expect(map().querySelector('circle[data-key="yl_1"]')).toBeNull();
    expect(map().querySelector('circle[data-key="yl_3"]')).not.toBeNull();
    expect(map().querySelector('[data-line-id="d2-yl_3>yl_4"]')).not.toBeNull();
    expect(map().querySelector('[data-line-id="d1-qc_air>yl_air"]')).toBeNull();
    expect(screen.queryByTestId('map-info-card')).toBeNull();
    expect(map().textContent).toContain('另有 1 个地点暂无坐标');
    const stage = map().querySelector('.ta-sketch__stage');

    click('#costtypebar button[data-ctype="城际交通"]');
    expect(map().querySelectorAll('circle[data-key], [data-line-id]')).toHaveLength(0);
    expect(screen.getByTestId('map-fallback').textContent).toContain('当前筛选下没有预算条目');
    expect(map().querySelector('.ta-sketch__stage')).toBe(stage);
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(map().querySelectorAll('circle[data-key]').length).toBe(full);

    click('#costdaybar button[data-cday="3"]');
    expect(screen.getByTestId('map-fallback').textContent).toContain('当前范围未关联');
    click('input[data-tab-key="tab-trip"]');
    expect(host.querySelector('#daybar [aria-pressed="true"]')?.getAttribute('data-day')).toBe('1');
    expect(map().querySelector('circle[data-key="yl_1"]')).not.toBeNull();
    click('input[data-tab-key="tab-cost"]');
    expect(host.querySelector('#costdaybar [aria-pressed="true"]')?.getAttribute('data-cday')).toBe('3');

    rerender(<TripSurface data={fixture()} enableMap={false} mapOpen />);
    await waitFor(() => expect(screen.getByTestId('map-fallback').textContent).toContain('当前范围未关联'));
    expect(screen.queryByTestId('trip-map-days')).toBeNull();
  });

  it('导出 HTML 空结果不回退全程，不同页签的所选日期可以分别恢复', () => {
    const dom = new JSDOM(renderTripHtml(fixture()), { runScripts: 'dangerously' });
    const doc = dom.window.document;
    const click = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!.click();
    const hasDot = (key: string) => Boolean(doc.querySelector(`.mpsvg__overlay circle[data-key="${key}"]`));
    try {
      click('#daybar button[data-day="1"]');
      expect(hasDot('yl_1')).toBe(true);
      expect(hasDot('yl_3')).toBe(false);
      click('#tab-cost');
      click('#costdaybar button[data-cday="2"]');
      expect(hasDot('yl_1')).toBe(false);
      expect(hasDot('yl_3')).toBe(true);
      click('#costtypebar button[data-ctype="城际交通"]');
      expect(doc.querySelector('.mpsvg__overlay [data-key], .mpsvg__overlay [data-segment-line]')).toBeNull();
      expect(doc.querySelector('.mpsvg__empty')?.textContent).toContain('当前筛选下没有预算条目');
      click('#tab-trip');
      expect(hasDot('yl_1')).toBe(true);
      expect(hasDot('yl_3')).toBe(false);
      click('#tab-cost');
      expect(doc.querySelector<HTMLElement>('.mpsvg__empty')?.hidden).toBe(false);
      click('.mpsvg__empty button');
      expect(hasDot('yl_1')).toBe(true);
      expect(hasDot('yl_3')).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it('有行程地点但全无坐标时，不误报未关联或服务失败', () => {
    const trip = fixture();
    trip.days[2]!.place_keys = ['yl_2'];
    const { container } = render(<TripSurface data={trip} enableMap={false} />);
    fireEvent.click(container.querySelector('#daybar button[data-day="3"]')!);
    expect(screen.getByTestId('map-fallback').textContent).toContain('当前范围内的地点暂无坐标');
    expect(screen.getByTestId('map-sketch').querySelectorAll('circle[data-key], [data-line-id]')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.queryByTestId('map-fallback')).toBeNull();
  });
});
