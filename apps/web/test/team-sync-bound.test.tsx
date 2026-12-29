import { withTestServices } from './support/webHarness';
/**
 * 已绑定计划团队页：账号成员协作与所有权转移入口可用（所有权转移由服务端执行计划库迁移），保留匿名成员命令管理入口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { TeamTab as SharedTeamTab, getHostPort, setHostPort } from '@tripatlas/ui/online';
import { createBackHandlerController } from '../../../packages/ui/src/online/lib/backHandler';
const TeamTab = withTestServices(SharedTeamTab);
import {
  addAnonymousMember,
  getSettlementSnapshot,
  listMembers,
  listShareLinks,
  removeAnonymousMember,
  removeMember,
  leavePlan,
  transferPlanOwnership,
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
  getSettlementSnapshot: vi.fn(),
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
const defaultHost = getHostPort();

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
    vi.mocked(getSettlementSnapshot).mockResolvedValue({ balances: [], transfers: [], balanced: true, complete: true });
    vi.mocked(removeMember).mockResolvedValue(undefined);
    vi.mocked(addAnonymousMember).mockResolvedValue(undefined);
    vi.mocked(updateAnonymousMember).mockResolvedValue(undefined);
    vi.mocked(removeAnonymousMember).mockResolvedValue(undefined);
    vi.mocked(leavePlan).mockResolvedValue(undefined);
    vi.mocked(unlinkMember).mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    setHostPort(defaultHost);
    vi.clearAllMocks();
  });

  function renderBound(): void {
    render(
      <MemoryRouter>
        <TeamTab planId={PLAN_ID} permissions={makePermissions()} syncBound />
      </MemoryRouter>,
    );
  }

  async function openLeave(): Promise<void> {
    const permissions = { ...makePermissions(), myMemberId: 'mem_part', isOwner: false, isParticipant: true, role: 'participant' as const };
    render(
      <MemoryRouter>
        <TeamTab planId={PLAN_ID} permissions={permissions} syncBound />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByTestId('leave-plan'));
  }

  it.each([
    [false, true, 0, '账单金额未对平'],
    [true, false, 0, '尚未包含全部账单'],
    [false, false, 5000, '尚未包含全部账单'],
  ] as const)('余额无法确认仍可明确退出：balanced=%s complete=%s net=%i', async (balanced, complete, net, reason) => {
    vi.mocked(getSettlementSnapshot).mockResolvedValue({ balanced, complete, transfers: [], balances: [
      { member_id: 'mem_part', due: 0, paid: net, net },
    ] });
    await openLeave();
    const warning = await screen.findByTestId('leave-balance-warning');
    expect(warning.textContent).toContain(reason);
    expect(warning.textContent).toContain('无法确认');
    expect(warning.textContent).toContain('退出后账目仍保留');
    expect(warning.textContent).not.toMatch(/应付|应收|结清|¥/);
    expect(leavePlan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('leave-confirm'));
    await waitFor(() => expect(leavePlan).toHaveBeenCalledWith(PLAN_ID, true));
  });

  it('退出时余额请求失败禁止提交，重试后显示可信余额并带确认退出', async () => {
    vi.mocked(getSettlementSnapshot).mockRejectedValueOnce(new Error('网络不可用')).mockResolvedValueOnce({
      balanced: true, complete: true, transfers: [], balances: [{ member_id: 'mem_part', paid: 0, due: 2500, net: -2500 }],
    });
    await openLeave();
    expect((await screen.findByTestId('leave-balance-error')).textContent).toContain('网络不可用');
    expect((screen.getByTestId('leave-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('leave-confirm'));
    expect(leavePlan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('leave-balance-retry'));
    expect((await screen.findByTestId('leave-balance-warning')).textContent).toContain('应付 ¥25');
    fireEvent.click(screen.getByTestId('leave-confirm'));
    await waitFor(() => expect(leavePlan).toHaveBeenCalledWith(PLAN_ID, true));
  });

  it('关闭再打开退出确认后，旧请求的迟到错误不覆盖新结果', async () => {
    let rejectOld!: (error: Error) => void;
    vi.mocked(getSettlementSnapshot).mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    await openLeave();
    expect((screen.getByTestId('leave-confirm') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('leave-cancel'));
    await waitFor(() => expect(screen.queryByTestId('leave-plan-dialog')).toBeNull());
    fireEvent.click(screen.getByTestId('leave-plan'));
    await screen.findByTestId('leave-plan-plain');
    await act(async () => rejectOld(new Error('过期的读取失败')));
    expect(screen.queryByTestId('leave-balance-error')).toBeNull();
    expect(screen.getByTestId('leave-plan-plain')).toBeTruthy();
    expect(leavePlan).not.toHaveBeenCalled();
  });

  it('匿名成员即使净额为零也提示冲突隔离风险，明确确认后才移除', async () => {
    vi.mocked(getSettlementSnapshot).mockResolvedValue({ balanced: true, complete: false, transfers: [], balances: [
      { member_id: 'mem_anon', due: 0, paid: 0, net: 0 },
    ] });
    renderBound();
    fireEvent.click(await screen.findByTestId('member-remove-mem_anon'));
    const warning = await screen.findByTestId('remove-balance-warning');
    expect(warning.textContent).toContain('尚未包含全部账单');
    expect(warning.textContent).toContain('匿名甲');
    expect(warning.textContent).toContain('账目仍保留');
    expect(warning.textContent).not.toMatch(/应付|应收|结清|¥/);
    expect(removeAnonymousMember).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('remove-confirm'));
    await waitFor(() => expect(removeAnonymousMember).toHaveBeenCalledWith(PLAN_ID, 'mem_anon'));
    expect(removeMember).not.toHaveBeenCalled();
  });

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

  it.each(['success', 'failure'] as const)('转移所有权（%s）：在途锁定接收人、确认与返回，失败在原弹窗提示', async (outcome) => {
    const go = vi.fn();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go });
    setHostPort({ ...defaultHost, backHandler: controller });
    let resolveWrite!: () => void;
    let rejectWrite!: (cause: Error) => void;
    const transfer = vi.mocked(transferPlanOwnership);
    transfer.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      resolveWrite = resolve;
      rejectWrite = reject;
    }));
    renderBound();
    await screen.findByTestId('member-row-mem_part');
    fireEvent.click(screen.getByTestId('transfer-ownership'));
    const dialog = screen.getByRole('dialog', { name: '转移所有权' });
    const target = within(dialog).getByRole('combobox');
    fireEvent.mouseDown(target);
    fireEvent.click(await screen.findByRole('option', { name: '账号成员' }));
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    const confirm = screen.getByTestId('transfer-confirm') as HTMLButtonElement;
    const cancel = within(dialog).getByRole('button', { name: '取消' }) as HTMLButtonElement;

    act(() => { fireEvent.click(confirm); fireEvent.click(confirm); fireEvent.click(cancel); });
    expect(transfer).toHaveBeenCalledExactlyOnceWith(PLAN_ID, 'mem_part');
    expect(confirm.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    expect(target.getAttribute('aria-disabled')).toBe('true');
    fireEvent.mouseDown(target);
    expect(screen.queryByRole('option', { name: '匿名甲' })).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(() => controller.dispatchBack());
    expect(go).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(target.textContent).toContain('账号成员');

    if (outcome === 'success') {
      await act(async () => resolveWrite());
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByTestId('team-notice').textContent).toContain('所有权已转移');
      expect(listMembers).toHaveBeenCalledTimes(2);
    } else {
      await act(async () => rejectWrite(new Error('网络不可用')));
      expect(within(dialog).getByRole('alert').textContent).toContain('网络不可用');
      expect(target.textContent).toContain('账号成员');
      expect(confirm.disabled).toBe(false);
      expect(screen.queryByTestId('team-notice')).toBeNull();
      await act(() => controller.dispatchBack());
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    }
    expect(transfer).toHaveBeenCalledTimes(1);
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
