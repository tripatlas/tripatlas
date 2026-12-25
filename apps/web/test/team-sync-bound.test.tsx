import { withTestServices } from './support/webHarness';
/**
 * 已绑定计划团队页：账号成员协作与所有权转移入口可用（所有权转移由服务端执行计划库迁移），保留匿名成员命令管理入口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TeamTab as SharedTeamTab } from '@tripatlas/ui/online';
const TeamTab = withTestServices(SharedTeamTab);
import {
  addAnonymousMember,
  getSettlementBalances,
  listMembers,
  listShareLinks,
  removeAnonymousMember,
  removeMember,
  leavePlan,
  unlinkMember,
  updateAnonymousMember,
} from '../src/services/http/onlineApi';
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
  addAnonymousMember: vi.fn(),
  updateAnonymousMember: vi.fn(),
  removeAnonymousMember: vi.fn(),
  leavePlan: vi.fn(),
  unlinkMember: vi.fn(),
}));

const PLAN_ID = 'plan_team';
const NOW = '2031-01-01T00:00:00.000Z';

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

const MEMBERS: Member[] = [
  {
    id: 'mem_owner', user_id: 'u_owner', plan_id: PLAN_ID, display_name: '拥有者', role: 'owner',
    contact: 'none', joined_at: NOW, status: 'active', seq: 0, is_anonymous: false,
  },
  {
    id: 'mem_part', user_id: 'u_part', plan_id: PLAN_ID, display_name: '账号成员', role: 'participant',
    contact: 'none', joined_at: NOW, status: 'active', seq: 1, is_anonymous: false,
  },
  {
    id: 'mem_anon', user_id: '', plan_id: PLAN_ID, display_name: '匿名甲', role: 'participant',
    contact: 'none', joined_at: NOW, status: 'active', seq: 2, is_anonymous: true,
  },
];

describe('TeamTab 已绑定计划成员写入口', () => {
  beforeEach(() => {
    vi.mocked(listMembers).mockResolvedValue(MEMBERS);
    vi.mocked(listShareLinks).mockResolvedValue([]);
    vi.mocked(getSettlementBalances).mockResolvedValue([]);
    vi.mocked(removeMember).mockResolvedValue(undefined);
    vi.mocked(addAnonymousMember).mockResolvedValue(undefined);
    vi.mocked(updateAnonymousMember).mockResolvedValue(undefined);
    vi.mocked(removeAnonymousMember).mockResolvedValue(undefined);
    vi.mocked(leavePlan).mockResolvedValue(undefined);
    vi.mocked(unlinkMember).mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function renderBound(): void {
    render(
      <MemoryRouter>
        <TeamTab planId={PLAN_ID} permissions={makePermissions()} syncBound />
      </MemoryRouter>,
    );
  }

  it('在线协作入口可用、所有权转移入口可用，并显示匿名成员命令编辑入口', async () => {
    renderBound();
    await screen.findByTestId('member-row-mem_anon');
    expect(screen.getByTestId('sync-bound-member-notice').textContent).toContain('计划库迁移');
    expect(screen.getByTestId('invite-member')).toBeTruthy();
    expect(screen.getByTestId('transfer-ownership')).toBeTruthy();
    expect(screen.getByTestId('member-role-mem_part')).toBeTruthy();
    expect(screen.getByTestId('member-remove-mem_part')).toBeTruthy();
    expect(screen.getByTestId('member-edit-mem_anon')).toBeTruthy();
    expect(screen.getByTestId('member-remove-mem_anon')).toBeTruthy();
    expect(screen.getByTestId('add-anonymous-member')).toBeTruthy();
  });

  it('解绑账号链接与当前成员退出计划走在线服务并经确认弹窗提交', async () => {
    renderBound();
    await screen.findByTestId('member-row-mem_part');
    fireEvent.click(screen.getByTestId('member-unlink-mem_part'));
    expect(await screen.findByTestId('unlink-member-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('unlink-confirm'));
    await waitFor(() => expect(unlinkMember).toHaveBeenCalledWith(PLAN_ID, 'mem_part'));

    cleanup();
    const selfPermissions = { ...makePermissions(), myMemberId: 'mem_part' } as Permissions;
    render(
      <MemoryRouter>
        <TeamTab planId={PLAN_ID} permissions={selfPermissions} syncBound />
      </MemoryRouter>,
    );
    await screen.findByTestId('member-row-mem_part');
    fireEvent.click(screen.getByTestId('leave-plan'));
    expect(await screen.findByTestId('leave-plan-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('leave-confirm'));
    await waitFor(() => expect(leavePlan).toHaveBeenCalledWith(PLAN_ID, false));
  });

  it('添加与编辑匿名成员走新服务，移除匿名成员不调用账号成员移除', async () => {
    renderBound();
    await screen.findByTestId('member-row-mem_anon');

    fireEvent.click(screen.getByTestId('add-anonymous-member'));
    fireEvent.change(screen.getByTestId('anonymous-member-name'), { target: { value: '匿名乙' } });
    fireEvent.change(screen.getByTestId('anonymous-member-seq'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('anonymous-member-save'));
    await waitFor(() =>
      expect(addAnonymousMember).toHaveBeenCalledWith(PLAN_ID, {
        displayName: '匿名乙',
        role: 'participant',
        seq: 3,
      }),
    );

    fireEvent.click(screen.getByTestId('member-edit-mem_anon'));
    fireEvent.change(screen.getByTestId('anonymous-member-name'), { target: { value: '匿名丙' } });
    fireEvent.click(screen.getByTestId('anonymous-member-save'));
    await waitFor(() =>
      expect(updateAnonymousMember).toHaveBeenCalledWith(PLAN_ID, 'mem_anon', {
        displayName: '匿名丙',
        role: 'participant',
        seq: 2,
      }),
    );

    fireEvent.click(screen.getByTestId('member-remove-mem_anon'));
    fireEvent.click(await screen.findByTestId('remove-confirm'));
    await waitFor(() => expect(removeAnonymousMember).toHaveBeenCalledWith(PLAN_ID, 'mem_anon'));
    expect(removeMember).not.toHaveBeenCalled();
  });
});
