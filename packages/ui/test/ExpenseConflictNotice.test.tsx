// @vitest-environment jsdom
/**
 * 记账 Tab：账单并发冲突已被读模型排除时，页面给出明确提示并引导到冲突页。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OnlineServicesProvider,
  ExpenseTab,
  type OnlineServices,
  type Permissions,
  type Plan,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(cleanup);

const plan: Plan = {
  id: 'plan-x',
  owner_user_id: 'u1',
  title: '账单冲突计划',
  origin: '杭州',
  destinations: ['大理'],
  travelers: 2,
  preferences: [],
  accommodation_standard: '',
  member_roles: [],
  notes: '',
  sync_bound: true,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
};

const permissions: Permissions = {
  role: 'owner',
  isMember: true,
  isOwner: true,
  isAdmin: false,
  isParticipant: false,
  isSuperAdmin: false,
  capabilities: [],
  can: () => false,
  canEditExpense: () => false,
  canDeleteExpense: () => false,
  members: [],
  userId: 'u1',
  loading: false,
  error: null,
  ready: true,
  forbidden: false,
  refresh: async () => undefined,
};

describe('ExpenseTab · 账单冲突提示', () => {
  it('冲突账单不计入列表时提示数量并可跳转冲突页', async () => {
    const fail = vi.fn(async (): Promise<never> => {
      throw new Error('not mocked');
    });
    const base = createStubServices(fail);
    const services: OnlineServices = {
      ...base,
      plans: {
        ...base.plans,
        listSyncConflicts: vi.fn(async () => [
          {
            conflictId: 'cf-exp-1',
            planId: 'plan-x',
            register: 'expense/exp-1/revision',
            candidates: [],
          },
          {
            conflictId: 'cf-title',
            planId: 'plan-x',
            register: 'plan/title',
            candidates: [],
          },
        ]),
      },
      expenses: {
        ...base.expenses,
        listExpensesAll: vi.fn(async () => []),
      },
      members: {
        ...base.members,
        listMembers: vi.fn(async () => []),
      },
      itinerary: {
        ...base.itinerary,
        getActiveItinerary: vi.fn(async () => null),
      },
    };
    render(
      <OnlineServicesProvider services={services}>
        <MemoryRouter initialEntries={['/plans/plan-x/expenses']}>
          <Routes>
            <Route path="/plans/:planId/expenses" element={<ExpenseTab planId="plan-x" plan={plan} permissions={permissions} />} />
          </Routes>
        </MemoryRouter>
      </OnlineServicesProvider>,
    );
    const notice = await screen.findByTestId('expense-sync-conflict-notice');
    expect(notice.textContent).toContain('有 1 笔账单');
    expect(notice.textContent).toContain('暂不计入账单列表、统计与结算');
    const link = screen.getByTestId('expense-sync-conflict-link');
    expect(link.getAttribute('href')).toBe('/plans/plan-x/conflicts');
  });
});
