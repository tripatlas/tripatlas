// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  AdminPlanDetailPage,
  OnlineServicesProvider,
  type OnlineAdminPlanDetail,
  type OnlineServices,
} from '../src/online/index.js';

function makeServices(planDetail: OnlineServices['admin']['planDetail']): OnlineServices {
  const fail = vi.fn();
  return {
    plans: {
      createPlan: fail, listPlans: fail, getPlan: fail, updatePlan: fail, deletePlan: fail, restorePlan: fail,
    },
    members: { acceptInvitation: fail },
    admin: { planDetail },
    share: { getPublicPlan: fail, setSharePassword: fail },
    ai: {
      getMyAiConfig: fail, saveMyAiConfig: fail, removeMyAiConfig: fail, testMyAiConfig: fail, listMyAiModels: fail,
    },
    mcp: { getMcpAccess: fail, rotateMcpToken: fail, revokeMcpToken: fail },
  };
}

const DETAIL: OnlineAdminPlanDetail = {
  id: 'plan_1',
  title: '西南环线',
  origin: '成都',
  destinations: ['昆明', '大理'],
  start_date: '2026-12-01',
  end_date: '2026-12-07',
  owner_user_id: 'user_1',
  owner_display_name: '管理员',
  owner_email_masked: 'a***@example.com',
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-02T00:00:00.000Z',
  member_count: 3,
  itinerary_version_count: 1,
  has_expenses: false,
  status: 'active',
  notes: '重点观察',
  flags: [{ flag: 'watch', reason: '异常登录', created_by: 'super_1', created_at: '2026-11-03T00:00:00.000Z' }],
};

function renderPage(planDetail: OnlineServices['admin']['planDetail']): void {
  render(
    <MemoryRouter initialEntries={['/admin/plans/plan_1']}>
      <OnlineServicesProvider services={makeServices(planDetail)}>
        <Routes>
          <Route path="/admin/plans/:planId" element={<AdminPlanDetailPage />} />
        </Routes>
      </OnlineServicesProvider>
    </MemoryRouter>,
  );
}

describe('共享在线页面 · 超管只读计划详情', () => {
  it('只通过注入服务读取并展示治理标记，不提供写操作', async () => {
    const planDetail = vi.fn().mockResolvedValue(DETAIL);
    renderPage(planDetail);
    const detail = await screen.findByTestId('admin-plan-detail');
    expect(planDetail).toHaveBeenCalledWith('plan_1');
    expect(detail.textContent).toContain('西南环线');
    expect(screen.getByText('异常登录')).toBeTruthy();
    expect(screen.getByText('重点观察')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /保存|删除|编辑/ })).toBeNull();
  });

  it('加载失败展示错误并可重试', async () => {
    const planDetail = vi
      .fn()
      .mockRejectedValueOnce(new Error('网络异常'))
      .mockResolvedValueOnce(DETAIL);
    renderPage(planDetail);
    const error = await screen.findByTestId('admin-plan-error');
    expect(error.textContent).toContain('网络异常');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('西南环线')).toBeTruthy();
  });
});
