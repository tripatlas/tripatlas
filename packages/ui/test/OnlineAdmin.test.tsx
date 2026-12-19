// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  AdminPlanDetailPage,
  OnlineServicesProvider,
  type OnlineAdminPlanDetail,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

function makeServices(
  planDetail: OnlineServices['admin']['planDetail'],
  adminOverrides: Partial<OnlineServices['admin']> = {},
): OnlineServices {
  const base = createStubServices(vi.fn());
  return { ...base, admin: { ...base.admin, planDetail, ...adminOverrides } };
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

const GRANT = {
  grant_id: 'abg_1',
  plan_id: 'plan_1',
  reason: '合规核验',
  granted_at: '2026-12-20T00:00:00.000Z',
  expires_at: '2026-12-20T00:15:00.000Z',
  ttl_minutes: 15,
};

const CONTENT = {
  grant: {
    id: 'abg_1',
    plan_id: 'plan_1',
    reason: '合规核验',
    granted_at: '2026-12-20T00:00:00.000Z',
    expires_at: '2026-12-20T00:15:00.000Z',
  },
  plan: { notes: '正文备注内容', special_needs: '无', accommodation_standard: '舒适型' },
  itinerary_versions: [
    {
      id: 'v_1',
      version_no: 1,
      source: 'import',
      import_level: 'L0',
      note: '版本备注',
      created_at: '2026-12-01T00:00:00.000Z',
    },
  ],
  expenses: [
    {
      id: 'e_1',
      occurred_on: '2026-12-01',
      amount: 100,
      currency: 'CNY',
      note: '账单备注',
      deleted_at: null,
    },
  ],
  attachments: [
    { id: 'att_1', expense_id: 'e_1', file_name: '票.png', size_bytes: 123, sha256: 'abc', deleted_at: null },
  ],
};

function renderPage(services: OnlineServices): void {
  render(
    <MemoryRouter initialEntries={['/admin/plans/plan_1']}>
      <OnlineServicesProvider services={services}>
        <Routes>
          <Route path="/admin/plans/:planId" element={<AdminPlanDetailPage />} />
        </Routes>
      </OnlineServicesProvider>
    </MemoryRouter>,
  );
}

describe('共享在线页面 · 超管只读计划详情', () => {
  afterEach(() => {
    cleanup();
  });

  it('只通过注入服务读取并展示治理标记，不提供写操作', async () => {
    const planDetail = vi.fn().mockResolvedValue(DETAIL);
    renderPage(makeServices(planDetail));
    const detail = await screen.findByTestId('admin-plan-detail');
    expect(planDetail).toHaveBeenCalledWith('plan_1');
    expect(detail.textContent).toContain('西南环线');
    expect(screen.getByText('异常登录')).toBeTruthy();
    expect(screen.getByText('重点观察')).toBeTruthy();
    expect(screen.queryByTestId('admin-plan-content')).toBeNull();
    expect(screen.queryByRole('button', { name: /保存|删除|编辑/ })).toBeNull();
  });

  it('加载失败展示错误并可重试', async () => {
    const planDetail = vi
      .fn()
      .mockRejectedValueOnce(new Error('网络异常'))
      .mockResolvedValueOnce(DETAIL);
    renderPage(makeServices(planDetail));
    const error = await screen.findByTestId('admin-plan-error');
    expect(error.textContent).toContain('网络异常');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('西南环线')).toBeTruthy();
  });

  it('计划正文需二次确认与原因，授权后读取并在结束后撤销', async () => {
    const grantPlanBreakGlass = vi.fn().mockResolvedValue(GRANT);
    const planContent = vi.fn().mockResolvedValue(CONTENT);
    const revokePlanBreakGlass = vi.fn().mockResolvedValue({
      grant_id: 'abg_1',
      plan_id: 'plan_1',
      revoked: true,
      revoked_at: '2026-12-20T00:05:00.000Z',
    });
    renderPage(
      makeServices(vi.fn().mockResolvedValue(DETAIL), {
        grantPlanBreakGlass,
        planContent,
        revokePlanBreakGlass,
      }),
    );
    await screen.findByTestId('admin-plan-detail');
    expect(planContent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('break-glass-request'));
    const submit = screen.getByTestId('break-glass-confirm-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('break-glass-reason'), { target: { value: '合规核验' } });
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('break-glass-confirm-check'));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => {
      expect(grantPlanBreakGlass).toHaveBeenCalledWith('plan_1', { reason: '合规核验', confirm: true });
    });
    const content = await screen.findByTestId('admin-plan-content');
    expect(planContent).toHaveBeenCalledWith('plan_1', 'abg_1');
    expect(content.textContent).toContain('正文备注内容');
    expect(content.textContent).toContain('版本备注');
    expect(content.textContent).toContain('账单备注');
    expect(content.textContent).toContain('票.png');
    expect(screen.getByTestId('break-glass-expires').textContent).toContain('限时授权有效期至');

    fireEvent.click(screen.getByTestId('break-glass-revoke'));
    await waitFor(() => {
      expect(revokePlanBreakGlass).toHaveBeenCalledWith('abg_1');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('admin-plan-content')).toBeNull();
    });
    expect(screen.getByTestId('break-glass-notice').textContent).toContain('撤销');
  });

  it('正文读取失败时展示错误且不渲染正文', async () => {
    const grantPlanBreakGlass = vi.fn().mockResolvedValue(GRANT);
    const planContent = vi.fn().mockRejectedValue(new Error('授权已过期'));
    renderPage(
      makeServices(vi.fn().mockResolvedValue(DETAIL), {
        grantPlanBreakGlass,
        planContent,
        revokePlanBreakGlass: vi.fn(),
      }),
    );
    await screen.findByTestId('admin-plan-detail');
    fireEvent.click(screen.getByTestId('break-glass-request'));
    fireEvent.change(screen.getByTestId('break-glass-reason'), { target: { value: '合规核验' } });
    fireEvent.click(screen.getByTestId('break-glass-confirm-check'));
    fireEvent.click(screen.getByTestId('break-glass-confirm-submit'));
    const error = await screen.findByTestId('break-glass-error');
    expect(error.textContent).toContain('授权已过期');
    expect(screen.queryByTestId('admin-plan-content')).toBeNull();
  });
});
