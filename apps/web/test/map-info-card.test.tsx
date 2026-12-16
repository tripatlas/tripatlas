/**
 * 地图点击看板：点地图落点或行程里的「看点」，都要能看到地点信息卡。
 * 内容取自同源 TripData（place_infos / ratings），不是地图里另写的一套。
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { TripSurface } from '../src/components/TripSurface';
import { buildReferenceTrip } from '../src/data/referenceTrip';

describe('地图点击看板', () => {
  it('点看点 chip 后显示地点描述与口碑，并可关闭', async () => {
    const trip = buildReferenceTrip();
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector<HTMLElement>('.trip-render-host')!;

    const spot = [...host.querySelectorAll<HTMLElement>('.spot[data-key]')].find(
      (node) => trip.place_infos[node.getAttribute('data-key') ?? '']?.desc,
    );
    expect(spot).not.toBeNull();
    const key = spot!.getAttribute('data-key')!;
    const info = trip.place_infos[key]!;

    fireEvent.click(spot!);
    const card = await screen.findByTestId('map-info-card');
    expect(card.textContent).toContain(info.desc!.slice(0, 12));

    fireEvent.click(screen.getByLabelText('关闭看板'));
    await waitFor(() => expect(screen.queryByTestId('map-info-card')).toBeNull());
  });
});
