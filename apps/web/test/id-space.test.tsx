/**
 * id 空间回归测试。
 * ---------------------------------------------------------------
 * 【要防住的 bug】
 * `Expense.payer_id` 存的是**成员 id**，而会话里的 `user.id` 是**平台用户 id** ——
 * 两者是不同的 id 空间。历史上出现过「拿平台用户 id 去比 `payer_id`」的错误，
 * 导致**参与角色永远无法编辑/删除自己付款的账单**（编辑 / 删除按钮对参与角色恒不出现）。
 *
 * 【为什么类型发现不了】
 * 两个都是 `string`，TypeScript 不会报错 —— 只有行为断言能挡住。
 *
 * 【本文件的做法】
 * 夹具**刻意**让 `Member.id` 与 `Member.user_id` 不同（`mem_x` vs `u_x`），
 * 并且让账单的 `payer_id` 取**成员 id**。
 * 这样，只要实现里混用了 id 空间，断言立刻失败 —— 测试自身不会掩盖问题。
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { Expense, Member, MemberRole } from '@tripatlas/core/types';



const listMembersMock = vi.fn<() => Promise<Member[]>>();

vi.mock('../src/services/http/onlineApi', () => ({
  listExpenses: vi.fn(async () => []),
  listExpensesAll: vi.fn(async () => []),
  listDrafts: vi.fn(async () => []),
  computeShares: vi.fn(() => []),
  createExpense: vi.fn(async () => undefined),
  sharesToRecord: vi.fn(() => ({})),
  listMembers: () => listMembersMock(),
}));

/** 当前会话的平台用户 id（**注意：这是平台用户 id，不是成员 id**）。 */
const PLATFORM_USER_ID = 'u_alice';

const sessionState = {
  session: {
    token: 'local_u_alice',
    user: {
      id: PLATFORM_USER_ID,
      email: 'alice@trip.local',
      display_name: '爱丽丝',
      platform_role: 'user' as const,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    },
  },
  isSuperAdmin: false,
};


import { usePermissionsWithSession } from '@tripatlas/ui/online';
import { webOnlineServices } from '../src/services/onlineServices';

function usePermissions(planId: string | null, ownerUserId?: string) {
  return usePermissionsWithSession(planId, ownerUserId, sessionState.session.user.id, false, webOnlineServices);
}

/**
 * 构造成员。
 *
 * @param id 成员 id（**与 user_id 刻意不同**）
 * @param userId 平台用户 id
 * @param role 计划内角色
 */
function makeMember(id: string, userId: string, role: MemberRole): Member {
  return {
    id,
    user_id: userId,
    plan_id: 'plan_1',
    display_name: `${id}的名字`,
    role,
    contact: 'none',
    joined_at: '2026-01-01T00:00:00.000Z',
    status: 'active',
  };
}

/**
 * 构造账单。
 *
 * @param id 账单 id
 * @param payerId 付款人 —— **成员 id**
 */
function makeExpense(id: string, payerId: string): Expense {
  return {
    id,
    occurred_on: '2031-05-03',
    phase_auto: true,
    category: '餐饮',
    payment_method: '微信',
    payer_id: payerId,
    amount: 15000,
    currency: 'CNY',
    unit_basis: 'per_person',
    unit_price: 5000,
    quantity: 3,
    split_mode: 'equal',
    participants: ['mem_alice', 'mem_bob'],
    shares: { mem_alice: 7500, mem_bob: 7500 },
  } as Expense;
}

/** 探针组件：把权限判定结果渲染出来。 */
function Probe(): JSX.Element {
  const permissions = usePermissions('plan_1', 'u_owner');
  const mine = makeExpense('exp_mine', 'mem_alice');
  const others = makeExpense('exp_other', 'mem_bob');
  return (
    <div>
      <span data-testid="role">{permissions.role ?? 'none'}</span>
      <span data-testid="my-member-id">{permissions.myMemberId ?? ''}</span>
      <span data-testid="can-edit-mine">{String(permissions.canEditExpense(mine))}</span>
      <span data-testid="can-delete-mine">{String(permissions.canDeleteExpense(mine))}</span>
      <span data-testid="can-edit-others">{String(permissions.canEditExpense(others))}</span>
      <span data-testid="can-delete-others">{String(permissions.canDeleteExpense(others))}</span>
    </div>
  );
}

describe('id 空间（成员 id vs 平台用户 id）', () => {
  beforeEach(() => {
    listMembersMock.mockReset();
  });

  it('夹具本身就把两套 id 做成不同（测试不能自证清白）', () => {
    const member = makeMember('mem_alice', PLATFORM_USER_ID, 'participant');
    expect(member.id).not.toBe(member.user_id);
    // 账单的付款人是**成员 id**，不是平台用户 id
    expect(makeExpense('exp_mine', 'mem_alice').payer_id).not.toBe(PLATFORM_USER_ID);
  });

  it('参与角色：能编辑/删除**自己付款**的账单（按成员 id 匹配）', async () => {
    listMembersMock.mockResolvedValue([
      makeMember('mem_alice', PLATFORM_USER_ID, 'participant'),
      makeMember('mem_bob', 'u_bob', 'participant'),
    ]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('participant'));

    // 解析出的成员 id 是**成员 id**，不是平台用户 id
    expect(screen.getByTestId('my-member-id').textContent).toBe('mem_alice');

    expect(screen.getByTestId('can-edit-mine').textContent).toBe('true');
    expect(screen.getByTestId('can-delete-mine').textContent).toBe('true');
  });

  it('参与角色：不能编辑/删除**别人付款**的账单', async () => {
    listMembersMock.mockResolvedValue([
      makeMember('mem_alice', PLATFORM_USER_ID, 'participant'),
      makeMember('mem_bob', 'u_bob', 'participant'),
    ]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('participant'));

    expect(screen.getByTestId('can-edit-others').textContent).toBe('false');
    expect(screen.getByTestId('can-delete-others').textContent).toBe('false');
  });

  it('非成员：连「自己付款的」也一律判否（不得因 id 为 undefined 而误判为真）', async () => {
    // 成员列表里没有与当前会话用户匹配的成员 → myMemberId 为 undefined
    listMembersMock.mockResolvedValue([makeMember('mem_bob', 'u_bob', 'participant')]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('none'));

    expect(screen.getByTestId('my-member-id').textContent).toBe('');
    expect(screen.getByTestId('can-edit-mine').textContent).toBe('false');
    expect(screen.getByTestId('can-delete-mine').textContent).toBe('false');
    expect(screen.getByTestId('can-edit-others').textContent).toBe('false');
  });

  it('拥有者 / 管理：可以编辑/删除任何账单', async () => {
    for (const role of ['owner', 'admin'] as const) {
      listMembersMock.mockResolvedValue([
        makeMember('mem_alice', PLATFORM_USER_ID, role),
        makeMember('mem_bob', 'u_bob', 'participant'),
      ]);
      const view = render(<Probe />);
      await waitFor(() => expect(screen.getByTestId('role').textContent).toBe(role));

      expect(screen.getByTestId('can-edit-mine').textContent).toBe('true');
      expect(screen.getByTestId('can-delete-mine').textContent).toBe('true');
      expect(screen.getByTestId('can-edit-others').textContent).toBe('true');
      expect(screen.getByTestId('can-delete-others').textContent).toBe('true');
      view.unmount();
    }
  });
});
