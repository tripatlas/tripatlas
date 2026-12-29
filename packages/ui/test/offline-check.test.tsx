// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OnlineServices } from '@tripatlas/core/contracts/services';
import { OfflineCheckDialog } from '../src/online/components/OfflineCheckDialog.js';

afterEach(cleanup);

const data = { version: '版本 3', attachments: [{ name: '车票.pdf', readable: false }, { name: '收据.jpg', readable: true }] };
const actions = { onViewRoute: vi.fn(), onViewSync: vi.fn(), onClose: vi.fn() };

it('区分本机正文、附件内容与整个空间的待发送数，查看详情才离开', async () => {
  const sync = { readStatus: vi.fn().mockResolvedValue({ binding: 'bound', pendingCount: 3 }) } as unknown as OnlineServices['sync'];
  const check = { checkPlan: vi.fn().mockResolvedValue(data) };
  render(<OfflineCheckDialog planId="p1" check={check} sync={sync} {...actions} />);
  expect(await screen.findByText('本机可查看，版本 3')).toBeTruthy();
  expect(screen.getByText('车票.pdf')).toBeTruthy();
  expect(screen.getByText('清单 2 项，本机可读 1 项')).toBeTruthy();
  expect(screen.getByText('此空间有 3 项待发送，可能包含其他计划。')).toBeTruthy();
  expect(check.checkPlan).toHaveBeenCalledWith('p1');
  check.checkPlan.mockResolvedValueOnce({ ...data, attachments: data.attachments.map(file => ({ ...file, readable: true })) });
  fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
  expect(await screen.findByText('清单 2 项，本机可读 2 项')).toBeTruthy();
  expect(screen.queryByText('车票.pdf')).toBeNull();
  expect(actions.onViewSync).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('查看同步详情'));
  expect(actions.onViewSync).toHaveBeenCalledOnce();
});

it('本机未绑定时即使提供同步端口也不显示同步状态', async () => {
  const sync = { readStatus: vi.fn().mockResolvedValue({ binding: 'unbound', pendingCount: 0 }) } as unknown as OnlineServices['sync'];
  render(<OfflineCheckDialog planId="p1" check={{ checkPlan: async () => data }} sync={sync} {...actions} />);
  expect(await screen.findByText('车票.pdf')).toBeTruthy();
  expect(screen.queryByText('空间同步')).toBeNull();
});

it('关闭后丢弃慢检查结果，重新打开只显示新结果', async () => {
  let finish!: (value: typeof data) => void;
  const check = { checkPlan: vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ version: null, attachments: [] }) };
  const open = () => render(<OfflineCheckDialog planId="p1" check={check} sync={undefined} {...actions} />);
  open().unmount();
  open();
  expect(await screen.findByText('尚未确认本机可读')).toBeTruthy();
  await act(async () => finish(data));
  expect(screen.queryByText('车票.pdf')).toBeNull();
  expect(screen.queryByText('查看本机文字路线')).toBeNull();
});
