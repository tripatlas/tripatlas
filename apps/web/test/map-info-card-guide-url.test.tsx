/**
 * Web / 移动端共用的地图地点卡片：`guide_url` 链接只允许 http/https。
 * - MapView 对上游传入的非法 `placeCard.link` 兜底不渲染；
 * - TripSurface 从行程数据构建看板时对恶意 scheme 同样不生成链接，合法链接正常可用。
 */
import '../src/mapProvider';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MapPayload } from '@tripatlas/core/renderer';
import { MapView, TripSurface } from '@tripatlas/ui/online';
import { buildReferenceTrip } from './support/data/referenceTrip';

const PAYLOAD: MapPayload = {
  coordinate_system: 'GCJ-02',
  places: [{ key: 'a', name: '甲地', type: 'spot', lat: 25, lng: 102.7 }],
  segments: [],
  mode_colors: {
    air: '#2563eb',
    road: '#0f766e',
    city: '#b45309',
    walk: '#64748b',
    within: '#7c3aed',
  },
};

const BAD_LINKS = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  '//evil.example/guide',
  '/guide',
  'java\nscript:alert(1)',
];

describe('MapView 地点卡片链接白名单', () => {
  it.each(BAD_LINKS)('非法链接不渲染为可点击 anchor：%s', (href) => {
    render(
      <MapView
        payload={PAYLOAD}
        enableMap={false}
        spotKey="a"
        placeCard={{
          title: '甲地',
          typeLabel: '景点',
          badges: [],
          fields: [{ key: 'address', group: 'info', label: '地址', value: '第一行' }],
          link: { label: '详细攻略 ↗', href },
        }}
      />,
    );
    const card = screen.getByTestId('map-info-card');
    expect(card.textContent).toContain('第一行');
    expect(card.querySelector('a')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('合法 https 链接正常渲染并去掉首尾空白', () => {
    render(
      <MapView
        payload={PAYLOAD}
        enableMap={false}
        spotKey="a"
        placeCard={{
          title: '甲地',
          typeLabel: '景点',
          badges: [],
          fields: [{ key: 'address', group: 'info', label: '地址', value: '第一行' }],
          link: { label: '详细攻略 ↗', href: '  https://example.test/guide  ' },
        }}
      />,
    );
    const link = screen.getByRole('link', { name: '详细攻略 ↗' });
    expect(link.getAttribute('href')).toBe('https://example.test/guide');
    expect(link.getAttribute('target')).toBe('_blank');
  });
});

describe('TripSurface 地点卡片攻略链接', () => {
  function linkedPlaceKey(): string {
    const trip = buildReferenceTrip();
    const key = trip.days
      .flatMap((day) => day.timeline ?? [])
      .map((item) => (item.ref.startsWith('place:') ? item.ref.slice('place:'.length) : ''))
      .find((placeKey) => placeKey && Boolean(trip.place_infos[placeKey]?.desc));
    if (!key) throw new Error('参考行程里没有带说明的地点节点');
    return key;
  }

  it('恶意 javascript: 攻略链接不会出现在看板中', async () => {
    const trip = buildReferenceTrip();
    const key = linkedPlaceKey();
    trip.place_infos[key] = { ...trip.place_infos[key], desc: '地点说明', guide_url: 'javascript:alert(1)' };
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    const spot = host.querySelector<HTMLElement>(`.spot[data-key="${key}"]`);
    expect(spot).not.toBeNull();
    fireEvent.click(spot!);
    const card = await screen.findByTestId('map-info-card');
    expect(card.textContent).toContain('地点说明');
    expect(card.querySelector('a')).toBeNull();
    expect(screen.queryByRole('link', { name: '详细攻略 ↗' })).toBeNull();
  });

  it('合法 https 攻略链接在看板中正常渲染', async () => {
    const trip = buildReferenceTrip();
    const key = linkedPlaceKey();
    trip.place_infos[key] = {
      ...trip.place_infos[key],
      desc: '地点说明',
      guide_url: 'https://example.test/guide',
    };
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;
    const spot = host.querySelector<HTMLElement>(`.spot[data-key="${key}"]`);
    expect(spot).not.toBeNull();
    fireEvent.click(spot!);
    const card = await screen.findByTestId('map-info-card');
    const link = card.querySelector('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('https://example.test/guide');
  });
});
