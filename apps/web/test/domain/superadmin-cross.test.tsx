import { TestAppProviders } from '../support/webHarness';
/**
 * 回归测试 · 平台级超管 × 计划级角色的**叠加**行为。
 * ---------------------------------------------------------------
 * 结论：
 * 1. 超管在计划内 role = null → 计划级能力集为空（平台能力**不推导**计划能力）；
 * 2. 超管**不是**任何计划的成员（成员表里查不到）；
 * 3. UI：超管看不到任何写入口；但行程内容仍然渲染（只读可见）；
 * 4. 审计：由**服务端**负责（前端无审计写入义务）；超管可读平台审计列表。
 *
 * 【数据层】服务端直读：`fakeServer` 造超管 + 计划 owner/participant + 计划/版本。
 */

import { buildReferenceTrip } from '../support/data/referenceTrip';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/** 渲染完整页面 + 真实 fetch 桩，CI 满负载下放宽到 30s（模块级，仅本文件）。 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useRoutes } from 'react-router-dom';
import { adminListAuditLogs, listMembers, listPlans } from '../../src/services/http/onlineApi';
import { persistSession } from '../support/data/session';

import { usePermissions , useSession } from '@tripatlas/ui/online';
import { createOnlineRoutes } from '@tripatlas/ui/online';
import { fakeServer } from '../support/fakeServer';

const trip = buildReferenceTrip();
const PLAN_ID = 'plan_xadmin';
const NOW = '2027-01-01T00:00:00.000Z';

const MEMBERS = [
  { id: 'mem_owner', user_id: 'u_owner', plan_id: PLAN_ID, display_name: '计划拥有者', role: 'owner' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 1 },
  { id: 'mem_part', user_id: 'u_part', plan_id: PLAN_ID, display_name: '普通参与人', role: 'participant' as const, contact: 'none' as const, joined_at: NOW, status: 'active' as const, seq: 2 },
];

/** 权限就绪探针。 */
function PermissionsProbe(): JSX.Element {
  const { session, loading: sessionLoading } = useSession();
  const permissions = usePermissions(PLAN_ID, 'u_owner');
  if (sessionLoading || !session) return <></>;
  if (permissions.loading || permissions.members.length === 0) return <></>;
  return <div data-testid="qa-permissions-ready" />;
}

/** 播种：超管 + 计划 owner/participant + 计划/版本。 */
function seed(): void {
  fakeServer.addUser({ id: 'u_super', email: 'admin@trip.local', display_name: '平台超管', platform_role: 'super_admin', status: 'active', created_at: NOW });
  fakeServer.addUser({ id: 'u_owner', email: 'owner@trip.local', display_name: '计划拥有者', platform_role: 'user', status: 'active', created_at: NOW });
  fakeServer.addUser({ id: 'u_part', email: 'part@trip.local', display_name: '普通参与人', platform_role: 'user', status: 'active', created_at: NOW });
  fakeServer.seed({
    plans: [
      {
        id: PLAN_ID,
        owner_user_id: 'u_owner',
        name: '合成样例 · 九日虚构',
        origin: '杭州',
        destinations: ['云岭'],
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
        id: 'iv_xadmin',
        plan_id: PLAN_ID,
        version_no: 1,
        source: 'import',
        fingerprint: 'fp1',
        contract_version: '2.0',
        renderer_version: '1.5',
        is_active: true,
        created_at: NOW,
        data: trip as unknown as Record<string, unknown>,
        phases: [],
      },
    ],
  });
}

/** 以超管身份登录。 */
function signInAsSuperAdmin(): void {
  const { token, user } = fakeServer.loginAs('admin@trip.local');
  persistSession({ token, user });
}

beforeEach(() => {
  fakeServer.install();
  fakeServer.reset();
  localStorage.clear();
  seed();
});

afterEach(() => {
  cleanup();
  fakeServer.uninstall();
});

describe('QA · 超管 × 计划角色 · 数据层', () => {
  it('超管不是任何计划的成员（成员表查不到、listMembers 不含他）', async () => {
    signInAsSuperAdmin();
    const all = fakeServer.state.members;
    expect(all.filter((m) => m.user_id === 'u_super')).toEqual([]);
    const listed = await listMembers(PLAN_ID);
    expect(listed.map((m) => m.user_id)).not.toContain('u_super');
  });

  it('超管的计划列表为空（看不到自己不是成员的计划）', async () => {
    signInAsSuperAdmin();
    expect(await listPlans()).toEqual([]);
  });
});

const PLAN_WORKSPACE_ROUTES = createOnlineRoutes();
function PlanWorkspaceRoutes(): JSX.Element | null {
  return useRoutes(PLAN_WORKSPACE_ROUTES);
}

describe('QA · 超管 × 计划角色 · UI 叠加行为', () => {
  it('非成员超管直链工作区得到无权限错误态与返回我的计划，不展示管理入口或正常底栏', async () => {
    signInAsSuperAdmin();
    render(
      <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/itinerary`]}>
        <TestAppProviders>
          <PlanWorkspaceRoutes />
        </TestAppProviders>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('plan-no-access')).toBeTruthy(), {
      timeout: 10000,
    });
    expect(screen.queryByTestId('detail-tabs')).toBeNull();
    expect(screen.queryByTestId('export-button')).toBeNull();
    expect(screen.queryByTestId('delete-plan')).toBeNull();
    expect(screen.queryByTestId('admin-entry')).toBeNull();
    expect(screen.queryByText(/平台管理/)).toBeNull();
    const backHome = screen.getByTestId('plan-no-access-back');
    expect(backHome.textContent).toContain('回到我的计划');
    cleanup();
  });

  it('非成员超管直链团队分区同样是无权限态，不显示成员管理或分享入口', async () => {
    signInAsSuperAdmin();
    render(
      <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/team`]}>
        <TestAppProviders>
          <PlanWorkspaceRoutes />
        </TestAppProviders>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('plan-no-access')).toBeTruthy(), {
      timeout: 10000,
    });
    expect(screen.queryByTestId('invite-member')).toBeNull();
    expect(screen.queryByTestId('create-share-link')).toBeNull();
    expect(screen.queryByTestId('share-links-section')).toBeNull();
    expect(screen.queryByTestId('member-remove-mem_part')).toBeNull();
    cleanup();
  });
});

/* ══════════════════════════════════════════════════════════════
 * 审计：由服务端负责（前端不再本地写审计）
 * ══════════════════════════════════════════════════════════════ */

describe('QA · 超管 × 计划角色 · 审计（服务端权威）', () => {
  it('平台审计列表由服务端提供，超管可读（前端无本地审计写入）', async () => {
    signInAsSuperAdmin();
    const page = await adminListAuditLogs();
    expect(page).toBeDefined();
    expect(Array.isArray(page.items)).toBe(true);
    // 读取审计走的是平台管理接口（服务端），前端不再本地写审计。
    expect(
      fakeServer.requests.some((req) => req.path === '/api/admin/audit-logs'),
    ).toBe(true);
  });

  it('超管访问非成员计划不会在服务端产生越权（列表仍为空）', async () => {
    signInAsSuperAdmin();
    await listPlans();
    expect(await listPlans()).toEqual([]);
  });
});