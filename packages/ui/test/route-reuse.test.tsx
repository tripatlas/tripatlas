// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Trip } from '@tripatlas/core/trip';
import dayjs from 'dayjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RouteReuseDialog } from '../src/online/components/RouteReuseDialog.js';

afterEach(cleanup);

const source: Trip = {
  v: 1, title: '私人家庭旅行',
  places: {
    west: { type: 'spot', name: '西湖', tips: { note: '私人提示' } },
    tower: { type: 'spot', name: '雷峰塔', ticket: { low: 40, high: 40, note: '私人票据' } },
    station: { type: 'station', name: '杭州站' },
  },
  days: [
    {
      title: '私人日程', note: '私人备注', steps: [
        { id: 'first', place: 'west', do: '看日出' },
        { id: 'second', place: 'tower', do: '登塔', move: { mode: 'walk', how: '沿湖步道' } },
      ],
    },
    { title: '返程', steps: [{ id: 'third', place: 'station', do: '候车' }] },
  ],
};

async function selectDate(): Promise<string> {
  const month = dayjs().format('YYYY-MM');
  fireEvent.click(screen.getByRole('button', { name: /选择日期/ }));
  fireEvent.click(screen.getByRole('gridcell', { name: '15' }));
  await waitFor(() => expect(screen.queryByRole('gridcell', { name: '15' })).toBeNull());
  return month;
}

describe('复用路线', () => {
  it('须选择日期、填写独立名称，逐日预览后仅确认才提交默认路线，提交中不能重复创建或关闭', async () => {
    const onCreate = vi.fn((_input: { title: string; trip: Trip; dateFrom: string }) => new Promise<void>(() => {}));
    const onClose = vi.fn();
    render(<RouteReuseDialog trip={source} onClose={onClose} onCreate={onCreate} />);
    const create = screen.getByRole('button', { name: '确认创建新计划' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    const name = screen.getByLabelText(/新计划名称/);
    expect((name as HTMLInputElement).value).not.toBe(source.title);
    fireEvent.change(name, { target: { value: '  ' } });
    const month = await selectDate();
    expect(create.disabled).toBe(true);
    fireEvent.change(name, { target: { value: '  春游  ' } });
    const days = screen.getAllByRole('listitem');
    expect(days[0]?.textContent).toMatch(new RegExp(`${month}-15.*西湖.*步行.*雷峰塔`));
    expect(days[1]?.textContent).toMatch(new RegExp(`${month}-16.*杭州站`));
    expect(screen.getByRole('dialog').textContent).not.toMatch(/看日出|沿湖步道|私人家庭旅行/);
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.click(create);
    fireEvent.click(create);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledTimes(1);
    const input = onCreate.mock.calls[0]![0];
    expect(input).toMatchObject({ title: '春游', dateFrom: `${month}-15`, trip: { title: '春游' } });
    expect(JSON.stringify(input.trip)).not.toMatch(/私人|ticket|看日出|沿湖步道/);
    expect(input.trip.days[0]?.steps[1]?.move?.mode).toBe('walk');
  });

  it('可独立选择说明和预算；失败保留输入并复用请求标识，修改后须先确认未创建', async () => {
    const onCreate = vi.fn(async (_input: { clientMutationId?: string; trip: Trip }) => { throw new Error('网络中断'); });
    render(<RouteReuseDialog trip={source} onClose={vi.fn()} onCreate={onCreate} />);
    await selectDate();
    const create = screen.getByRole('button', { name: '确认创建新计划' });
    fireEvent.click(screen.getByRole('checkbox', { name: /公开说明/ }));
    expect(screen.getByRole('list').textContent).toContain('沿湖步道，登塔');
    fireEvent.click(create);
    await screen.findByText('网络中断');
    const first = onCreate.mock.calls[0]![0];
    expect(first.clientMutationId).toEqual(expect.stringMatching(/\S/));
    expect(first.trip.days[0]?.steps[1]?.do).toBe('登塔');
    expect(JSON.stringify(first.trip)).not.toMatch(/私人|ticket/);
    fireEvent.click(create);
    await screen.findByText('网络中断');
    expect(onCreate.mock.calls[1]![0]).toEqual(first);
    fireEvent.click(screen.getByRole('checkbox', { name: /带入预算/ }));
    fireEvent.click(create);
    expect(screen.getByText(/请先检查计划列表/)).toBeTruthy();
    expect(onCreate).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '确认未创建，继续' }));
    await screen.findByText('网络中断');
    const changed = onCreate.mock.calls[2]![0];
    expect(changed.clientMutationId).not.toBe(first.clientMutationId);
    expect(Object.values(changed.trip.places).find(place => place.name === '雷峰塔')?.ticket).toEqual({ low: 40, high: 40 });
    expect(JSON.stringify(changed.trip)).not.toContain('私人');
  });
});
