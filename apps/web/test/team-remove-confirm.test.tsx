import { withTestServices } from './support/webHarness';
/**
 * 团队 Tab · 移除成员二次确认（未结清余额强提示）。
 * ---------------------------------------------------------------
 * - 点「移除」不再直接删除，而是打开确认弹窗；
 * - 有未结清余额时显示 danger 强提示（应收/应付金额用 `money` 格式化）；
 * - 余额为 0 / 无余额信息时显示普通确认文案；
 * - 确认时调用 `removeMember(planId, memberId, true)`，失败在弹窗内展示错误。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TeamTab as SharedTeamTab } from '@tripatlas/ui/online';
const TeamTab = withTestServices(SharedTeamTab);
import { getSettlementBalances, listMembers, listShareLinks, removeMember } from '../src/services/http/onlineApi';
import type { Permissions } from '@tripatlas/ui/online';
import type { Member } from '@tripatlas/core/types';

vi.mock('../src/services/http/onlineApi', () => ({
  listExpenses: vi.fn(async () => []),
  listExpensesAll: vi.fn(async () => []),
  listDrafts: vi.fn(async () => []),
  computeShares: vi.fn(() => []),
  createExpense: vi.fn(async () => undefined),
  sharesToRecord: vi.fn(() => ({})),
  createShareLink: vi.fn(),
  getSettlementBalances: vi.fn(),
  inviteMember: vi.fn(),
  listMembers: vi.fn(),
  listShareLinks: vi.fn(async () => []),
  removeMember: vi.fn(),
  revokeShareLink: vi.fn(),
  transferPlanOwnership: vi.fn(),
  updateMemberRole: vi.fn(),
}));

const PLAN_ID = 'plan_team';
const NOW = '2031-01-01T00:00:00.000Z';

/** 拥有全部能力的权限桩。 */
function makePermissions(): Permissions {
  return {
    role: 'owner',
    isMember: true,
    isOwner: true,
    isAdmin: false,
    isParticipant: false,
    isSuperAdmin: false,
    capabilities: [],
    can: () => true,
    canEditExpense: () => true,
    canDeleteExpense: () => true,
    members: [],
    loading: false,
    error: null,
    ready: true,
    forbidden: false,
    refresh: async () => undefined,
  } as unknown as Permissions;
}

/** 成员列表（owner 在前，另一位参与者可被移除）。 */
const MEMBERS: Member[] = [
  {
    id: 'mem_owner',
    user_id: 'u_owner',
    plan_id: PLAN_ID,
    display_name: '拥有者',
    role: 'owner',
    contact: 'none',
    joined_at: NOW,
    status: 'active',
  },
  {
    id: 'mem_part',
    user_id: 'u_part',
    plan_id: PLAN_ID,
    display_name: '同行成员',
    role: 'participant',
    contact: 'none',
    joined_at: NOW,
    status: 'active',
  },
  {
    id: 'mem_part2',
    user_id: 'u_part2',
    plan_id: PLAN_ID,
    display_name: '同行成员二',
    role: 'participant',
    contact: 'none',
    joined_at: NOW,
    status: 'active',
  },
];

describe('TeamTab 移除成员确认', () => {
  beforeEach(() => {
    vi.mocked(listMembers).mockResolvedValue(MEMBERS);
    vi.mocked(listShareLinks).mockResolvedValue([]);
    vi.mocked(getSettlementBalances).mockResolvedValue([]);
    vi.mocked(removeMember).mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  /** 渲染 TeamTab 并等待成员行出现。 */
  async function renderTeam(): Promise<void> {
    render(
      <MemoryRouter>
        <TeamTab planId={PLAN_ID} permissions={makePermissions()} />
      </MemoryRouter>,
    );
    await screen.findByTestId('member-row-mem_part');
  }

  it('有未结清余额：显示强提示，确认时带 confirm=true', async () => {
    vi.mocked(getSettlementBalances).mockResolvedValue([
      { member_id: 'mem_part', due: 5000, paid: 0, net: -5000 },
    ]);
    await renderTeam();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    const warning = await screen.findByTestId('remove-balance-warning');
    expect(warning.textContent).toContain('应付 ¥50');
    expect(warning.textContent).toContain('账目仍保留');
    expect(removeMember).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('remove-confirm'));
    await waitFor(() => expect(removeMember).toHaveBeenCalledWith(PLAN_ID, 'mem_part', true));
  });

  it('成员垫付（应收方向）：强提示显示「应收」金额', async () => {
    vi.mocked(getSettlementBalances).mockResolvedValue([
      { member_id: 'mem_part', due: 0, paid: 5000, net: 5000 },
    ]);
    await renderTeam();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    const warning = await screen.findByTestId('remove-balance-warning');
    expect(warning.textContent).toContain('应收 ¥50');
    expect(warning.textContent).not.toContain('应付');
    expect(removeMember).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('remove-cancel'));
    await waitFor(() => expect(screen.queryByTestId('remove-member-dialog')).toBeNull());
    expect(removeMember).not.toHaveBeenCalled();
  });

  it('余额为 0：显示普通确认文案，确认仍带 confirm=true', async () => {
    vi.mocked(getSettlementBalances).mockResolvedValue([
      { member_id: 'mem_part', due: 5000, paid: 5000, net: 0 },
    ]);
    await renderTeam();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    await screen.findByTestId('remove-member-plain');
    expect(screen.queryByTestId('remove-balance-warning')).toBeNull();

    fireEvent.click(screen.getByTestId('remove-confirm'));
    await waitFor(() => expect(removeMember).toHaveBeenCalledWith(PLAN_ID, 'mem_part', true));
  });

  it('慢请求竞态：A 的余额后返回时不会显示到 B 的弹窗上', async () => {
    /** 手动控制第一次慢请求何时返回。 */
    const deferredA: {
      resolve?: (value: Array<{ member_id: string; due: number; paid: number; net: number }>) => void;
    } = {};
    vi.mocked(getSettlementBalances)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            deferredA.resolve = resolve;
          }),
      )
      .mockResolvedValueOnce([{ member_id: 'mem_part2', due: 7000, paid: 0, net: -7000 }]);
    await renderTeam();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    await screen.findByTestId('remove-member-dialog');
    fireEvent.click(screen.getByTestId('remove-cancel'));
    await waitFor(() => expect(screen.queryByTestId('remove-member-dialog')).toBeNull());

    fireEvent.click(screen.getByTestId('member-remove-mem_part2'));
    const warning = await screen.findByTestId('remove-balance-warning');
    expect(warning.textContent).toContain('¥70');

    deferredA.resolve?.([{ member_id: 'mem_part', due: 5000, paid: 0, net: -5000 }]);
    await Promise.resolve();
    expect(screen.getByTestId('remove-balance-warning').textContent).toContain('¥70');
    expect(screen.getByTestId('remove-balance-warning').textContent).not.toContain('¥50');
  });

  it('余额读取失败时禁止强制移除，重试成功后才可确认', async () => {
    vi.mocked(getSettlementBalances)
      .mockRejectedValueOnce(new Error('网络不可用'))
      .mockResolvedValueOnce([{ member_id: 'mem_part', due: 5000, paid: 0, net: -5000 }]);
    await renderTeam();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    const balanceError = await screen.findByTestId('remove-balance-error');
    expect(balanceError.textContent).toContain('无法核对成员账目');
    expect((screen.getByTestId('remove-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('remove-confirm'));
    expect(removeMember).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('remove-balance-retry'));
    const warning = await screen.findByTestId('remove-balance-warning');
    expect(warning.textContent).toContain('应付 ¥50');
    expect((screen.getByTestId('remove-confirm') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('remove-confirm'));
    await waitFor(() => expect(removeMember).toHaveBeenCalledWith(PLAN_ID, 'mem_part', true));
  });

  it('取消不删除；失败时弹窗内展示错误', async () => {
    vi.mocked(removeMember).mockRejectedValue(new Error('成员尚有未结清余额，请二次确认'));
    await renderTeam();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    await screen.findByTestId('remove-member-dialog');
    fireEvent.click(screen.getByTestId('remove-cancel'));
    await waitFor(() => expect(screen.queryByTestId('remove-member-dialog')).toBeNull());
    expect(removeMember).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('member-remove-mem_part'));
    await screen.findByTestId('remove-member-dialog');
    fireEvent.click(screen.getByTestId('remove-confirm'));
    const error = await screen.findByTestId('remove-member-error');
    expect(error.textContent).toContain('未结清');
  });
});
