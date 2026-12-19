// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createCapabilityProfile,
  type AppServices,
  type PlanSummary,
  type WorkspaceApp as WorkspaceAppService,
} from '@tripatlas/core';

import { AppRoot } from '../src/index.js';

afterEach(() => cleanup());

const plan: PlanSummary = {
  id: 'plan-1',
  title: '成都四日',
  origin: '上海',
  destinations: ['成都', '乐山'],
  date_from: '2026-05-01',
  date_to: '2026-05-04',
  travelers: 2,
  preferences: { tags: ['美食'] },
  owner_user_id: 'local-owner',
  created_at: '2026-05-01T00:00:00.000Z',
  updated_at: '2026-05-01T00:00:00.000Z',
  revision: 0,
  my_role: 'owner',
  member_count: 2,
  itinerary_version_count: 0,
  latest_version_no: 0,
  expense_total_cents: 0,
  budget_estimate_yuan: 0,
};

function createFakeApp(): WorkspaceAppService {
  const fake = {
    workspace: {
      async info() {
        return { id: 'ws-1', name: '我的旅行空间', createdAt: '2026-05-01T00:00:00.000Z', mode: 'local' as const };
      },
      async rename(name: string) {
        return { id: 'ws-1', name, createdAt: '2026-05-01T00:00:00.000Z', mode: 'local' as const };
      },
      async deleteAllData() {},
    },
    plans: {
      async list() {
        return [plan];
      },
      async create() {
        return plan;
      },
      async delete() {},
      async restore() {},
    },
    templates: {
      async list() {
        return [];
      },
    },
    itinerary: {
      async getBundle() {
        return { planId: 'plan-1', versions: [], active: null, activeDetail: null };
      },
    },
  };
  return fake as unknown as WorkspaceAppService;
}

describe('WorkspaceApp (local mode)', () => {
  it('renders local workspace plans without collaboration/admin entries and opens plan detail', async () => {
    let online = true;
    const onlineListeners: Array<(value: boolean) => void> = [];
    const platform = {
      async isOnline() {
        return online;
      },
      subscribeOnline(listener: (value: boolean) => void) {
        onlineListeners.push(listener);
        return () => {
          const index = onlineListeners.indexOf(listener);
          if (index >= 0) onlineListeners.splice(index, 1);
        };
      },
      async saveTextFile() {
        return { uri: '' };
      },
      async shareText() {},
    };
    const services: AppServices = {
      capabilities: createCapabilityProfile('local'),
      probe: {
        async append() { throw new Error('not used'); },
        async list() { return []; },
        async count() { return 0; },
      },
      app: createFakeApp(),
      platform,
    };
    const { container } = render(<AppRoot services={services} title="TriAtlas" />);
    const tokensCss = container.querySelector('[data-testid="local-shell-tokens"]')?.textContent ?? '';
    expect(tokensCss).toContain('--ta-accent:#0f766e');
    expect(tokensCss).toContain('--ta-danger:#b91c1c');
    expect(tokensCss).toContain('--bg:#f1f5f9');

    await waitFor(() => expect(screen.getByText('成都四日')).toBeTruthy());
    expect(screen.getByText(/本地离线模式/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /邀请|公开分享|分享链接|管理后台|平台管理/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    await waitFor(() => expect(screen.getByText('还没有行程版本。')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /邀请成员|创建分享链接|平台管理|公开分享/ })).toBeNull();

    online = false;
    for (const listener of onlineListeners) listener(false);
    await waitFor(() => expect(screen.getByText(/当前已离线/)).toBeTruthy());
    expect(screen.getByText('离线中 · 本地功能可用')).toBeTruthy();
    online = true;
    for (const listener of onlineListeners) listener(true);
    await waitFor(() => expect(screen.queryByText(/当前已离线/)).toBeNull());
    expect(screen.getByText('网络可用')).toBeTruthy();

    const back = new CustomEvent('tripatlas:back', { cancelable: true });
    fireEvent(window, back);
    expect(back.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.getByText('我的旅行计划（1）')).toBeTruthy());
    const rootBack = new CustomEvent('tripatlas:back', { cancelable: true });
    fireEvent(window, rootBack);
    expect(rootBack.defaultPrevented).toBe(false);
  });
});
