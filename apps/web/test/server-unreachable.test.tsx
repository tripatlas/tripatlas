/**
 * 服务端不可达 → 应用级错误页 + 重试（不再静默降级 / 卡转圈）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { App } from '../src/App';
import { persistSession } from './support/data/session';
import { fakeServer } from './support/fakeServer';

describe('服务端不可达', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
    const { token, user } = fakeServer.loginAs('owner@example.com');
    persistSession({ token, user });
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('本地有会话 + 网络错误 → 错误页；恢复后重试进入 /plans', { timeout: 30000 }, async () => {
    fakeServer.setOffline(true);
    window.history.pushState({}, '', '/plans');
    render(<App />);

    const errorPage = await screen.findByTestId('bootstrap-error', {}, { timeout: 8000 });
    expect(errorPage.textContent).toContain('无法连接服务器');

    // 网络恢复后点重试 → 恢复会话 → 进入计划列表。
    fakeServer.setOffline(false);
    fireEvent.click(screen.getByTestId('bootstrap-retry'));

    await waitFor(() => expect(screen.getByText('我的旅行计划')).toBeTruthy(), { timeout: 10000 });
  });
});
