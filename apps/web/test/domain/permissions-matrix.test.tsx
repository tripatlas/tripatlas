import { TestAppProviders } from '../support/webHarness';
/**
 * 回归测试 · 权限（任务 F）。
 * ---------------------------------------------------------------
 * 【判定依据】「能力矩阵」：
 * - owner：全部 15 项；唯一可删除 Plan、唯一可转移所有权；
 * - admin：编辑行程 + 账单 + 成员（**不含**转移所有权与删除 Plan）+ 创建分享链接；
 * - participant：查看行程 + 记账（新增 / 编辑**自己付款的**账单 / 删除自己付款的账单 /
 * 查看自己的应付/已付/净额）；
 * - viewer（分享访客）：仅查看行程。
 *
 * 参与角色的可见性验收：团队总额、他人明细、结算全局清单不可见。
 * 平台角色正交要求：平台级超管与计划级角色完全正交，超管**不是**任何计划的成员。
 *
 * 【数据层】服务端直读：用 `fakeServer`（内存 REST）造 owner/admin/participant/超管
 * 四个用户与计划/成员/账单，渲染**完整页面** + 真实 fetch 桩。不再读写 IndexedDB。
 */

import { buildReferenceTrip } from '../support/data/referenceTrip';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/** 渲染完整页面 + 真实 fetch 桩，CI 满负载下放宽到 30s（模块级，仅本文件）。 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useMemo } from 'react';
import { MemoryRouter, Route, Routes, useRoutes } from 'react-router-dom';
import { splitEqual } from '@tripatlas/core/split';
import type { MemberRole } from '@tripatlas/core/types';
import { listPlans } from '../../src/services/http/onlineApi';
import { persistSession } from '../support/data/session';

import { usePermissions , useSession } from '@tripatlas/ui/online';
import { createOnlineRoutes } from '@tripatlas/ui/online';
import { PlanListPage  } from '@tripatlas/ui/online';
import {
  CAPABILITIES,
  capabilitiesForRole,
  roleHasCapability,
  type CapabilityId,
} from '@tripatlas/ui/online';
import { fakeServer, type FakeExpense } from '../support/fakeServer';

const trip = buildReferenceTrip();

/* ── 固定测试数据 ── */

const PLAN_ID = 'plan_qa';
const NOW = '2027-01-01T00:00:00.000Z';

const USERS = {
  owner: { id: 'u_owner', email: 'owner@trip.local', display_name: '张三（我）', role: 'user' as const },
  admin: { id: 'u_admin', email: 'admin-member@trip.local', display_name: '李四', role: 'user' as const },
  participant: { id: 'u_part', email: 'part@trip.local', display_name: '王五', role: 'user' as const },
  superAdmin: { id: 'u_super', email: 'admin@trip.local', display_name: '平台超管', role: 'super_admin' as const },
} as const;

const MEMBERS = [
  { id: 'mem_owner', user_id: 'u_owner', plan_id: PLAN_ID, display_name: '张三（我）', role: 'owner' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 1 },
  { id: 'mem_admin', user_id: 'u_admin', plan_id: PLAN_ID, display_name: '李四', role: 'admin' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 2 },
  { id: 'mem_part', user_id: 'u_part', plan_id: PLAN_ID, display_name: '王五', role: 'participant' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 3 },
];
const MEMBER_IDS = MEMBERS.map((member) => member.id);

/** 构造一笔均分账单（服务端 ExpenseView 形状）。 */
function makeExpense(id: string, payerId: string, yuan: number): FakeExpense {
  const participants = [...MEMBER_IDS];
  const shares = splitEqual(yuan * 100, participants, participants);
  const shareMap: Record<string, number> = {};
  for (const share of shares) shareMap[share.member_id] = share.amount;
  return {
    id,
    plan_id: PLAN_ID,
    occurred_on: '2031-05-01',
    phase_auto: true,
    category: '餐饮',
    payment_method: '微信',
    payer_id: payerId,
    amount: yuan * 100,
    amount_cny: yuan * 100,
    currency: 'CNY',
    unit_basis: 'per_group',
    split_mode: 'equal',
    participants,
    shares: shareMap,
    note: `QA ${id}`,
    receipts: [],
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
  };
}

/** 播种：四个用户 + 计划 + 版本 + 三成员 + 三账单。 */
function seedAll(): void {
  for (const user of Object.values(USERS)) {
    fakeServer.addUser({
      id: user.id,
      email: user.email,
      display_name: user.display_name,
      platform_role: user.role,
      status: 'active',
      created_at: NOW,
    });
  }
  fakeServer.seed({
    plans: [
      {
        id: PLAN_ID,
        owner_user_id: 'u_owner',
        name: '合成样例 · 九日虚构',
        origin: '杭州',
        destinations: ['云岭', '白露', '霜溪'],
        headcount: 3,
        start_date: '2031-05-01',
        end_date: '2031-05-09',
        preferences: { tags: [] },
        revision: 1,
        status: 'active',
        created_at: NOW,
        updated_at: NOW,
      },
    ],
    members: MEMBERS,
    versions: [
      {
        id: 'iv_qa',
        plan_id: PLAN_ID,
        version_no: 1,
        source: 'import',
        import_level: 'L2',
        fingerprint: 'fp1',
        contract_version: '2.0',
        renderer_version: '1.5',
        is_active: true,
        created_at: NOW,
        data: trip as unknown as Record<string, unknown>,
        phases: [],
      },
    ],
    expenses: [
      makeExpense('exp_owner', 'mem_owner', 100),
      makeExpense('exp_part', 'mem_part', 200),
      makeExpense('exp_admin', 'mem_admin', 300),
    ],
  });
}

/** 切换登录身份（写 localStorage 会话 + 传输层）。 */
function signInAs(userId: keyof typeof USERS): void {
  const { token, user } = fakeServer.loginAs(USERS[userId].email);
  persistSession({ token, user });
}

beforeEach(() => {
  fakeServer.install();
  fakeServer.reset();
  localStorage.clear();
  seedAll();
});

afterEach(() => {
  cleanup();
  fakeServer.uninstall();
});

/** 权限就绪探针（等 `usePermissions` 真的拿到成员）。 */
function PermissionsProbe(): JSX.Element {
  const { session, loading: sessionLoading } = useSession();
  const permissions = usePermissions(PLAN_ID, 'u_owner');
  if (sessionLoading || !session) return <></>;
  if (permissions.loading || permissions.members.length === 0) return <></>;
  return <div data-testid="qa-permissions-ready" />;
}

/** 各页级 Tab 的「已就绪」标志。 */
async function waitForTabReady(
  tab: 'itinerary' | 'expenses' | 'team',
  container: HTMLElement,
): Promise<void> {
  const OPTS = { timeout: 10000 };
  if (tab === 'itinerary') {
    await waitFor(() => {
      const host = container.querySelector('[data-testid="trip-render-host"]');
      expect(host?.querySelector('#app')).toBeTruthy();
    }, OPTS);
    return;
  }
  if (tab === 'expenses') {
    await waitFor(() => expect(container.querySelector('table')).toBeTruthy(), OPTS);
    return;
  }
  await waitFor(() => expect(screen.getByTestId('member-row-mem_owner')).toBeTruthy(), OPTS);
}

/** 渲染计划详情页（指定页级 Tab）。 */
const PLAN_WORKSPACE_ROUTES = createOnlineRoutes();
function PlanWorkspaceRoutes(): JSX.Element | null {
  const routes = useMemo(() => PLAN_WORKSPACE_ROUTES, []);
  return useRoutes(routes);
}

async function renderPlanDetail(
  userId: keyof typeof USERS,
  tab: 'itinerary' | 'expenses' | 'team',
): Promise<HTMLElement> {
  signInAs(userId);
  const view = render(
    <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/${tab}`]}>
      <TestAppProviders>
        <PermissionsProbe />
        <PlanWorkspaceRoutes />
      </TestAppProviders>
    </MemoryRouter>,
  );
  if (userId === 'superAdmin') {
    await waitFor(() => expect(screen.getByTestId('plan-no-access')).toBeTruthy(), {
      timeout: 10000,
    });
    return view.container;
  }
  await waitFor(() => expect(screen.getByTestId('detail-tabs')).toBeTruthy(), { timeout: 10000 });
  await waitFor(() => expect(screen.getByTestId('qa-permissions-ready')).toBeTruthy(), {
    timeout: 10000,
  });
  await waitForTabReady(tab, view.container);
  return view.container;
}

/* ──────────────────────────────────────────────────────────────
 * 1. 能力矩阵本身（与 能力矩阵逐格对拍）
 * ────────────────────────────────────────────────────────────── */

describe('QA · 15 条能力矩阵与 能力矩阵对拍', () => {
  const EXPECTED_MATRIX: Record<CapabilityId, Record<MemberRole | 'viewer', boolean>> = {
    'itinerary:read': { owner: true, admin: true, participant: true, viewer: true },
    'overview:read': { owner: true, admin: true, participant: true, viewer: true },
    'itinerary:write': { owner: true, admin: true, participant: false, viewer: false },
    'itinerary:export': { owner: true, admin: true, participant: true, viewer: false },
    'expense:create': { owner: true, admin: true, participant: true, viewer: false },
    'expense:update': { owner: true, admin: true, participant: true, viewer: false },
    'expense:delete': { owner: true, admin: true, participant: true, viewer: false },
    'expense:team_summary': { owner: true, admin: true, participant: false, viewer: false },
    'expense:others_detail': { owner: true, admin: true, participant: false, viewer: false },
    'settlement:view': { owner: true, admin: true, participant: false, viewer: false },
    'settlement:self': { owner: true, admin: true, participant: true, viewer: false },
    'member:manage': { owner: true, admin: true, participant: false, viewer: false },
    'share:manage': { owner: true, admin: true, participant: false, viewer: false },
    'plan:delete': { owner: true, admin: false, participant: false, viewer: false },
    'plan:transfer': { owner: true, admin: false, participant: false, viewer: false },
  };

  it('恰好 15 条能力，编号 itinerary:read..plan:transfer 连续无缺', () => {
    expect(CAPABILITIES).toHaveLength(15);
    expect(CAPABILITIES.map((c) => c.id)).toEqual([
      'itinerary:read', 'overview:read', 'itinerary:write', 'itinerary:export', 'expense:create', 'expense:update', 'expense:delete', 'expense:team_summary', 'expense:others_detail', 'settlement:view', 'settlement:self', 'member:manage', 'share:manage', 'plan:delete', 'plan:transfer',
    ]);
  });

  it('逐格对拍：每个角色在每条能力上的判定与 能力矩阵一致', () => {
    const mismatches: string[] = [];
    for (const [id, byRole] of Object.entries(EXPECTED_MATRIX) as Array<
      [CapabilityId, Record<MemberRole | 'viewer', boolean>]
    >) {
      for (const role of ['owner', 'admin', 'participant'] as MemberRole[]) {
        const actual = roleHasCapability(role, id);
        if (actual !== byRole[role]) {
          mismatches.push(`${id} / ${role}: 实现=${actual} 期望=${byRole[role]}`);
        }
      }
    }
    expect(mismatches, `能力矩阵与期望矩阵不一致：\n${mismatches.join('\n')}`).toEqual([]);
  });

  it('owner 拥有全部 15 条；admin 13 条（无 plan:delete/plan:transfer）；participant 7 条', () => {
    expect(capabilitiesForRole('owner')).toHaveLength(15);
    expect([...capabilitiesForRole('admin')].sort()).toEqual([
      'expense:create', 'expense:delete', 'expense:others_detail', 'expense:team_summary', 'expense:update',
      'itinerary:export', 'itinerary:read', 'itinerary:write', 'member:manage', 'overview:read',
      'settlement:self', 'settlement:view', 'share:manage',
    ].sort());
    expect([...capabilitiesForRole('participant')].sort()).toEqual([
      'expense:create', 'expense:delete', 'expense:update', 'itinerary:export', 'itinerary:read', 'overview:read', 'settlement:self',
    ].sort());
    expect(capabilitiesForRole(null)).toEqual([]);
  });
});

/* ──────────────────────────────────────────────────────────────
 * 2. 能力 → UI 行为（逐条）
 * ────────────────────────────────────────────────────────────── */

describe('QA · 能力矩阵逐条走 UI 行为', () => {
  it('itinerary:read / overview:read：三个角色都能看行程（含总览与提醒面板）', async () => {
    for (const user of ['owner', 'admin', 'participant'] as const) {
      const container = await renderPlanDetail(user, 'itinerary');
      expect(screen.getByTestId('trip-render-host'), `${user} 应能看到行程`).toBeTruthy();
      expect(container.textContent ?? '').toContain('行程总览');
      expect(container.textContent ?? '').toContain('特别提醒');
      cleanup();
    }
  });

  it('itinerary:write：已有行程时头部不再放「导入」按钮，统一从「和 AI 改」进入', async () => {
    for (const user of ['owner', 'admin', 'participant'] as const) {
      await renderPlanDetail(user, 'itinerary');
      expect(screen.queryByTestId('import-button'), `${user} 不应再看到头部导入按钮`).toBeNull();
      expect(screen.queryByTestId('ai-drawer-open'), `${user} 应能打开「和 AI 改」`).toBeTruthy();
      cleanup();
    }
  });

  it('itinerary:export：三个角色都能看到「导出」按钮（分享访客除外，访客不在本矩阵内）', async () => {
    for (const user of ['owner', 'admin', 'participant'] as const) {
      await renderPlanDetail(user, 'itinerary');
      expect(screen.queryByTestId('export-button'), `${user} 应能导出`).toBeTruthy();
      cleanup();
    }
  });

  it('expense:create：三个角色都能「＋ 记一笔」', async () => {
    for (const user of ['owner', 'admin', 'participant'] as const) {
      await renderPlanDetail(user, 'expenses');
      expect(screen.queryByTestId('add-expense'), `${user} 应能新增账单`).toBeTruthy();
      cleanup();
    }
  });

  it('expense:update / expense:delete：账单行的「编辑 / 删除」按 self 作用域 —— participant 只能操作自己付款的', async () => {
    const rowAction = (
      container: HTMLElement,
      expenseId: string,
      action: 'edit' | 'delete',
    ): boolean => container.querySelector(`[data-testid="${action}-expense-${expenseId}"]`) !== null;

    const owner = await renderPlanDetail('owner', 'expenses');
    for (const id of ['exp_owner', 'exp_part', 'exp_admin']) {
      expect(rowAction(owner, id, 'edit'), `owner 应能编辑 ${id}`).toBe(true);
      expect(rowAction(owner, id, 'delete'), `owner 应能删除 ${id}`).toBe(true);
    }
    cleanup();

    const participant = await renderPlanDetail('participant', 'expenses');
    expect(rowAction(participant, 'exp_owner', 'edit')).toBe(false);
    expect(rowAction(participant, 'exp_owner', 'delete')).toBe(false);
    expect(rowAction(participant, 'exp_admin', 'edit')).toBe(false);
    expect(rowAction(participant, 'exp_admin', 'delete')).toBe(false);
    cleanup();
  });

  it('expense:team_summary：owner/admin 看得到「按阶段汇总」；participant 看不到', async () => {
    const owner = await renderPlanDetail('owner', 'expenses');
    expect(owner.textContent ?? '').toContain('按阶段汇总');
    cleanup();

    const admin = await renderPlanDetail('admin', 'expenses');
    expect(admin.textContent ?? '').toContain('按阶段汇总');
    cleanup();

    const participant = await renderPlanDetail('participant', 'expenses');
    expect(participant.textContent ?? '').not.toContain('按阶段汇总');
    cleanup();
  });

  it('expense:others_detail：participant 仅能看到自己付款的明细，参与的其他账单只显示本人份额', async () => {
    const expenseRowCount = (container: HTMLElement): number => {
      const table = container.querySelector('table');
      return table ? table.querySelectorAll('tbody tr').length : -1;
    };

    const owner = await renderPlanDetail('owner', 'expenses');
    expect(expenseRowCount(owner)).toBe(3);
    cleanup();

    const admin = await renderPlanDetail('admin', 'expenses');
    expect(expenseRowCount(admin)).toBe(3);
    cleanup();

    const participant = await renderPlanDetail('participant', 'expenses');
    expect(expenseRowCount(participant)).toBe(3);
    for (const [id, share] of [['exp_owner', '¥33.33'], ['exp_admin', '¥100']] as const) {
      const row = screen.getByTestId(`expense-row-${id}`);
      expect(row.textContent).toContain(share);
      expect(row.textContent).not.toMatch(/整笔|张三|李四|票据|编辑|删除/);
      expect(row.querySelector('button')).toBeNull();
    }
    const table = participant.querySelector('table') as HTMLTableElement;
    const payers = [...table.querySelectorAll('tbody tr td:nth-child(3)')].map(
      (cell) => cell.textContent ?? '',
    );
    expect(payers.sort()).toEqual(['', '', '王五']);
    cleanup();
  });

  it('settlement:view：owner/admin 的结算面板显示全员；participant 只显示自己那一行', async () => {
    await renderPlanDetail('owner', 'expenses');
    const ownerPanel = screen.getByTestId('settlement-panel').textContent ?? '';
    expect(ownerPanel).toContain('张三（我）');
    expect(ownerPanel).toContain('李四');
    expect(ownerPanel).toContain('王五');
    cleanup();

    await renderPlanDetail('participant', 'expenses');
    const partPanel = screen.getByTestId('settlement-panel').textContent ?? '';
    expect(partPanel).toContain('王五');
    expect(partPanel).not.toContain('张三（我）');
    expect(partPanel).not.toContain('李四');
    cleanup();
  });

  it('settlement:self：三个角色都能看到自己的应付 / 已付 / 净额', async () => {
    for (const user of ['owner', 'admin', 'participant'] as const) {
      await renderPlanDetail(user, 'expenses');
      const panel = screen.getByTestId('settlement-panel').textContent ?? '';
      expect(panel).toContain(user === 'participant' ? '我承担' : '应付');
      expect(panel).toContain('已付');
      expect(panel).toContain('净额');
      cleanup();
    }
  });

  it('member:manage：owner/admin 能邀请 / 移除 / 改角色；participant 看不到入口', async () => {
    await renderPlanDetail('owner', 'team');
    expect(screen.queryByTestId('invite-member')).toBeTruthy();
    expect(screen.queryByTestId('member-remove-mem_part')).toBeTruthy();
    expect(screen.queryByTestId('member-role-mem_part')).toBeTruthy();
    cleanup();

    await renderPlanDetail('admin', 'team');
    expect(screen.queryByTestId('invite-member')).toBeTruthy();
    cleanup();

    await renderPlanDetail('participant', 'team');
    expect(screen.queryByTestId('invite-member')).toBeNull();
    expect(screen.queryByTestId('member-remove-mem_part')).toBeNull();
    expect(screen.queryByTestId('member-role-mem_part')).toBeNull();
    cleanup();
  });

  it('itinerary:export / share:manage：三个角色都能创建分享链接；仅 owner/admin 可选展示同行人名单', async () => {
    for (const [user, canShowMembers] of [
      ['owner', true],
      ['admin', true],
      ['participant', false],
    ] as const) {
      await renderPlanDetail(user, 'team');
      expect(screen.queryByTestId('create-share-link'), `${user} 应能看到分享入口`).toBeTruthy();
      expect(screen.queryByTestId('share-links-section'), `${user} 应能看到分享链接列表`).toBeTruthy();
      expect(screen.queryByTestId('team-load-error'), `${user} 团队页不应出现加载失败`).toBeNull();
      fireEvent.click(screen.getByTestId('create-share-link'));
      expect(screen.getByTestId('share-mode-latest')).toBeTruthy();
      expect(screen.getByTestId('share-include-budget')).toBeTruthy();
      expect(screen.getByTestId('share-expires-date')).toBeTruthy();
      if (canShowMembers) {
        expect(screen.queryByTestId('share-show-members'), `${user} 可选成员名单`).toBeTruthy();
      } else {
        expect(screen.queryByTestId('share-show-members'), `${user} 不可选成员名单`).toBeNull();
      }
      // 已移除的旧选项：地图开关、备注开关
      expect(screen.queryByTestId('share-show-map')).toBeNull();
      expect(screen.queryByText('包含备注')).toBeNull();
      cleanup();
    }
  });

  it('participant 的页头「复制分享链接」直接复制并给出结果提示（不再有分享二级菜单）', async () => {
    await renderPlanDetail('participant', 'itinerary');
    fireEvent.click(screen.getByTestId('export-button'));
    expect(screen.queryByTestId('share-menu')).toBeNull();
    expect(screen.queryByTestId('copy-share-link')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('share-copy-notice')).toBeTruthy(), {
      timeout: 10000,
    });
    cleanup();
  });

  it('plan:delete：只有 owner 看得到「删除计划」菜单项', async () => {
    await renderPlanDetail('owner', 'itinerary');
    fireEvent.click(screen.getByTestId('detail-more'));
    await waitFor(() => expect(screen.getByRole('menu')).toBeTruthy());
    expect(screen.queryByTestId('delete-plan')).toBeTruthy();
    cleanup();

    await renderPlanDetail('admin', 'itinerary');
    const adminMore = screen.queryByTestId('detail-more');
    if (adminMore) {
      fireEvent.click(adminMore);
      await waitFor(() => expect(screen.getByRole('menu')).toBeTruthy());
    }
    expect(screen.queryByTestId('delete-plan')).toBeNull();
    cleanup();

    await renderPlanDetail('participant', 'itinerary');
    const participantMore = screen.queryByTestId('detail-more');
    if (participantMore) {
      fireEvent.click(participantMore);
      await waitFor(() => expect(screen.getByRole('menu')).toBeTruthy());
    }
    expect(screen.queryByTestId('delete-plan')).toBeNull();
    cleanup();
  });
});

/* ──────────────────────────────────────────────────────────────
 * 3. 平台级超管与计划级角色正交
 * ────────────────────────────────────────────────────────────── */

describe('QA · 平台级超管与计划级角色正交', () => {
  it('超管不是任何计划的成员（成员表里查不到他）', async () => {
    signInAs('superAdmin');
    const members = fakeServer.state.members;
    expect(members.filter((m) => m.user_id === 'u_super')).toEqual([]);
    expect([...members.map((m) => m.role)].sort()).toEqual(['admin', 'owner', 'participant']);
  });

  it('超管登录后计划列表为空（listPlans 只返回「我参与的」）', async () => {
    signInAs('superAdmin');
    expect(await listPlans()).toEqual([]);

    signInAs('participant');
    expect((await listPlans()).map((p) => p.id)).toEqual([PLAN_ID]);
  });

  it('超管在计划内没有角色、没有任何计划级能力（显示无权限错误态，不推导计划能力）', async () => {
    const container = await renderPlanDetail('superAdmin', 'itinerary');
    expect(container.querySelector('[data-testid="plan-no-access"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="plan-no-access-back"]')).not.toBeNull();
    expect(screen.queryByTestId('detail-tabs')).toBeNull();
    expect(screen.queryByTestId('delete-plan')).toBeNull();
    expect(screen.queryByTestId('export-button')).toBeNull();
    expect(screen.queryByTestId('import-button')).toBeNull();
    expect(screen.queryByTestId('admin-entry')).toBeNull();
    cleanup();
  });

  it('超管的计划列表页面显示空态（而不是别人的计划）', async () => {
    signInAs('superAdmin');
    render(
      <MemoryRouter initialEntries={['/plans']}>
        <TestAppProviders>
          <Routes>
            <Route path="/plans" element={<PlanListPage />} />
          </Routes>
        </TestAppProviders>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('还没有旅行计划')).toBeTruthy());
    expect(screen.queryByText('合成样例 · 九日虚构')).toBeNull();
    cleanup();
  });
});
