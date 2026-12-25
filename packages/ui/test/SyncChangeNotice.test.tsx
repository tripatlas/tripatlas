// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SyncPort } from '@tripatlas/core';
import {
  OnlineServicesProvider,
  SyncChangeNotice,
  SYNC_CHANGE_NOTICE_AUTO_HIDE_MS,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

const unsupported = async (): Promise<never> => {
  throw new Error('测试未提供该服务');
};

function makeSync() {
  let listener: ((event: unknown) => void) | null = null;
  const unsubscribe = vi.fn(() => {
    listener = null;
  });
  const subscribe = vi.fn((next: (event: unknown) => void) => {
    listener = next;
    return unsubscribe;
  });
  const sync = { subscribe } as unknown as SyncPort;
  return {
    sync,
    subscribe,
    unsubscribe,
    emit(event: unknown) {
      act(() => {
        listener?.(event);
      });
    },
  };
}

function renderNotice(sync?: SyncPort) {
  const services = {
    ...createStubServices(unsupported),
    ...(sync ? { sync } : {}),
  } as OnlineServices;
  return render(
    <OnlineServicesProvider services={services}>
      <SyncChangeNotice />
    </OnlineServicesProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('同步变更全局提示', () => {
  it('收到远端拉取变更后显示非阻断提示并自动消失', () => {
    vi.useFakeTimers();
    const stub = makeSync();
    renderNotice(stub.sync);
    expect(stub.subscribe).toHaveBeenCalledTimes(1);

    stub.emit({ type: 'data-changed', planIds: ['plan-1'], reason: 'pull' });
    const notice = screen.getByTestId('sync-change-notice');
    expect(notice.getAttribute('data-tone')).toBe('success');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('已收到最新同步内容，页面已更新');

    act(() => {
      vi.advanceTimersByTime(SYNC_CHANGE_NOTICE_AUTO_HIDE_MS - 1);
    });
    expect(screen.queryByTestId('sync-change-notice')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('sync-change-notice')).toBeNull();
  });

  it('提示可手动关闭', () => {
    const stub = makeSync();
    renderNotice(stub.sync);
    stub.emit({ type: 'data-changed', planIds: ['plan-1'], reason: 'pull' });
    expect(screen.queryByTestId('sync-change-notice')).not.toBeNull();
    fireEvent.click(screen.getByTestId('sync-change-notice-close'));
    expect(screen.queryByTestId('sync-change-notice')).toBeNull();
  });

  it('共享计划移除的警告提示不自动消失，保留到手动关闭', () => {
    vi.useFakeTimers();
    const stub = makeSync();
    renderNotice(stub.sync);

    stub.emit({ type: 'data-changed', planIds: ['a'], reason: 'purge', removedPlanIds: ['a', 'b'] });
    const notice = screen.getByTestId('sync-change-notice');
    expect(notice.getAttribute('data-tone')).toBe('warn');
    expect(notice.textContent).toContain('2 个共享计划已从本机移除');

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.queryByTestId('sync-change-notice')).not.toBeNull();

    fireEvent.click(screen.getByTestId('sync-change-notice-close'));
    expect(screen.queryByTestId('sync-change-notice')).toBeNull();
  });

  it('不同同步结果使用对应文案，共享计划移除以警告样式提示', () => {
    const stub = makeSync();
    renderNotice(stub.sync);

    stub.emit({ type: 'data-changed', planIds: [], reason: 'bootstrap' });
    expect(screen.getByTestId('sync-change-notice').textContent).toContain('已完成同步，页面已更新');

    stub.emit({ type: 'data-changed', planIds: ['a', 'b'], reason: 'pull' });
    expect(screen.getByTestId('sync-change-notice').textContent).toContain('已收到 2 个计划的最新同步内容');

    stub.emit({ type: 'data-changed', planIds: ['a'], reason: 'purge', removedPlanIds: ['a', 'b'] });
    const notice = screen.getByTestId('sync-change-notice');
    expect(notice.getAttribute('data-tone')).toBe('warn');
    expect(notice.textContent).toContain('2 个共享计划已从本机移除');
  });

  it('解除绑定与其它同步事件不弹出提示', () => {
    const stub = makeSync();
    renderNotice(stub.sync);
    stub.emit({ type: 'binding', state: 'unbound', libraryId: null });
    stub.emit({ type: 'status', status: {} });
    stub.emit({ type: 'data-changed', planIds: ['plan-1'], reason: 'unbind' });
    expect(screen.queryByTestId('sync-change-notice')).toBeNull();
  });

  it('连续事件替换提示并重新计时', () => {
    vi.useFakeTimers();
    const stub = makeSync();
    renderNotice(stub.sync);
    stub.emit({ type: 'data-changed', planIds: ['plan-1'], reason: 'pull' });
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    stub.emit({ type: 'data-changed', planIds: ['plan-1', 'plan-2'], reason: 'pull' });
    expect(screen.getByTestId('sync-change-notice').textContent).toContain('2 个计划');
    act(() => {
      vi.advanceTimersByTime(SYNC_CHANGE_NOTICE_AUTO_HIDE_MS - 1);
    });
    expect(screen.queryByTestId('sync-change-notice')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('sync-change-notice')).toBeNull();
  });

  it('Web 端没有同步端口时不渲染提示，卸载时取消订阅', () => {
    const withoutSync = renderNotice();
    expect(withoutSync.container.innerHTML).toBe('');
    withoutSync.unmount();

    const stub = makeSync();
    const view = renderNotice(stub.sync);
    expect(stub.subscribe).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(stub.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
