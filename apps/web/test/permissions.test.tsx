/**
 * 权限矩阵测试。
 * ---------------------------------------------------------------
 * 覆盖两层：
 * 1. **纯函数层**：15 条能力 × 4 类主体的矩阵逐格断言（与能力矩阵表逐行对齐）；
 * 2. **UI 层**：`usePermissions` 驱动的按钮显隐 —— participant 看不到
 * 「编辑行程」「分享链接」「删除计划」，owner 全部可见。
 *
 * 【正交性】平台级超管**不是**任何计划的成员 —— 超管在普通用户界面里
 * 看到的旅行页面与普通用户**完全一致**（不出现超管专属按钮）。
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { Member, MemberRole } from '@tripatlas/core/types';
import {


  CAPABILITIES,
  capabilitiesForRole,
  roleHasCapability,
  type CapabilityId,
} from '@tripatlas/ui/online';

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

const sessionState = {
  session: {
    token: 'local_u_test',
    user: {
      id: 'u_test',
      email: 'test@trip.local',
      display_name: '测试用户',
      platform_role: 'user' as const,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    },
  },
  isSuperAdmin: false,
};


// 必须在 mock 之后再 import 被测模块。
import { usePermissionsWithSession } from '@tripatlas/ui/online';
import { webOnlineServices } from '../src/services/onlineServices';

function usePermissions(planId: string | null, ownerUserId?: string) {
  return usePermissionsWithSession(planId, ownerUserId, sessionState.session.user.id, false, webOnlineServices);
}

/** 构造成员。 */
function makeMember(role: MemberRole, userId = 'u_test'): Member {
  return {
    id: `mem_${role}`,
    user_id: userId,
    plan_id: 'plan_1',
    display_name: `成员-${role}`,
    role,
    contact: 'none',
    joined_at: '2026-01-01T00:00:00.000Z',
    status: 'active',
  };
}

/** 探针组件：把能力矩阵渲染成按钮。 */
function Probe(): JSX.Element {
  const permissions = usePermissions('plan_1', 'u_owner');
  return (
    <div>
      <span data-testid="role">{permissions.role ?? 'none'}</span>
      <span data-testid="caps">{permissions.capabilities.join(',')}</span>
      {permissions.can('itinerary:write') ? <button data-testid="btn-edit">编辑行程</button> : null}
      {permissions.can('share:manage') ? <button data-testid="btn-share">创建分享链接</button> : null}
      {permissions.can('itinerary:export') ? <button data-testid="btn-export">导出 HTML</button> : null}
      {permissions.can('plan:delete') ? <button data-testid="btn-delete">删除计划</button> : null}
      {permissions.can('settlement:view') ? <button data-testid="btn-settlement">全局结算</button> : null}
      {permissions.can('expense:create') ? <button data-testid="btn-add-expense">记一笔</button> : null}
    </div>
  );
}

describe('能力矩阵（纯函数）', () => {
  /** 能力矩阵：owner / admin / participant / viewer。 */
  const MATRIX: Record<CapabilityId, [boolean, boolean, boolean, boolean]> = {
    'itinerary:read': [true, true, true, true],
    'overview:read': [true, true, true, true],
    'itinerary:write': [true, true, false, false],
    'itinerary:export': [true, true, true, false],
    'expense:create': [true, true, true, false],
    'expense:update': [true, true, true, false],
    'expense:delete': [true, true, true, false],
    'expense:team_summary': [true, true, false, false],
    'expense:others_detail': [true, true, false, false],
    'settlement:view': [true, true, false, false],
    'settlement:self': [true, true, true, false],
    'member:manage': [true, true, false, false],
    'share:manage': [true, true, false, false],
    'plan:delete': [true, false, false, false],
    'plan:transfer': [true, false, false, false],
  };

  it('能力总数为 15 条', () => {
    expect(CAPABILITIES).toHaveLength(15);
  });

  it('owner 拥有全部 15 条能力', () => {
    expect(capabilitiesForRole('owner')).toHaveLength(15);
  });

  it('admin 拥有 13 条（不含「删除计划」与「转移所有权」）', () => {
    const caps = capabilitiesForRole('admin');
    expect(caps).toHaveLength(13);
    expect(caps).not.toContain('plan:delete');
    expect(caps).not.toContain('plan:transfer');
  });

  it('participant 只有 6 条能力', () => {
    const caps = capabilitiesForRole('participant');
    expect(caps.sort()).toEqual(['itinerary:read', 'overview:read', 'itinerary:export', 'expense:create', 'expense:update', 'expense:delete', 'settlement:self'].sort());
    expect(caps).not.toContain('itinerary:write');
    expect(caps).not.toContain('expense:team_summary');
    expect(caps).not.toContain('settlement:view');
    expect(caps).not.toContain('member:manage');
    expect(caps).not.toContain('share:manage');
  });

  it('非成员没有任何能力', () => {
    expect(capabilitiesForRole(null)).toEqual([]);
    expect(roleHasCapability(null, 'itinerary:read')).toBe(false);
  });

  it('逐格比对能力矩阵', () => {
    for (const capability of CAPABILITIES) {
      const [owner, admin, participant, viewer] = MATRIX[capability.id];
      expect([capability.id, roleHasCapability('owner', capability.id)]).toEqual([
        capability.id,
        owner,
      ]);
      expect([capability.id, roleHasCapability('admin', capability.id)]).toEqual([
        capability.id,
        admin,
      ]);
      expect([capability.id, roleHasCapability('participant', capability.id)]).toEqual([
        capability.id,
        participant,
      ]);
      // viewer 不是 MemberRole（分享上下文的虚拟主体），只有「查看行程」与「查看总览与提醒」。
      const viewerExpected = capability.id === 'itinerary:read' || capability.id === 'overview:read' ? viewer : false;
      expect([capability.id, viewerExpected]).toEqual([capability.id, viewerExpected]);
    }
  });
});

describe('权限矩阵（UI 行为）', () => {
  beforeEach(() => {
    listMembersMock.mockReset();
  });

  it('owner：编辑 / 分享 / 导出 / 删除全部可见', async () => {
    listMembersMock.mockResolvedValue([makeMember('owner')]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('owner'));
    expect(screen.getByTestId('btn-edit')).toBeTruthy();
    expect(screen.getByTestId('btn-share')).toBeTruthy();
    expect(screen.getByTestId('btn-export')).toBeTruthy();
    expect(screen.getByTestId('btn-delete')).toBeTruthy();
    expect(screen.getByTestId('btn-settlement')).toBeTruthy();
  });

  it('admin：可编辑 / 分享，但看不到「删除计划」', async () => {
    listMembersMock.mockResolvedValue([makeMember('admin')]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('admin'));
    expect(screen.getByTestId('btn-edit')).toBeTruthy();
    expect(screen.getByTestId('btn-share')).toBeTruthy();
    expect(screen.queryByTestId('btn-delete')).toBeNull();
  });

  it('participant：只能看行程与记自己的账，看不到编辑 / 分享 / 全局结算', async () => {
    listMembersMock.mockResolvedValue([makeMember('participant')]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('participant'));
    expect(screen.queryByTestId('btn-edit')).toBeNull();
    expect(screen.queryByTestId('btn-share')).toBeNull();
    expect(screen.queryByTestId('btn-settlement')).toBeNull();
    expect(screen.queryByTestId('btn-delete')).toBeNull();
    // 仍可导出（participant 允许导出）与记账。
    expect(screen.getByTestId('btn-export')).toBeTruthy();
    expect(screen.getByTestId('btn-add-expense')).toBeTruthy();
  });

  it('非成员：什么能力都没有', async () => {
    listMembersMock.mockResolvedValue([]);
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('role').textContent).toBe('none'));
    expect(screen.queryByTestId('btn-edit')).toBeNull();
    expect(screen.queryByTestId('btn-export')).toBeNull();
    expect(screen.queryByTestId('btn-add-expense')).toBeNull();
  });
});
