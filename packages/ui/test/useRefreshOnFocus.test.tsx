// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getHostPort, setHostPort } from '../src/online/host.js';
import {
  notifySyncConflictsChanged,
  subscribeSyncConflictsChanged,
  useRefreshOnFocus,
} from '../src/online/hooks/useRefreshOnFocus.js';

const originalHost = getHostPort();

afterEach(() => {
  cleanup();
  setHostPort(originalHost);
});

function Probe({ reload }: { reload: () => void }): null {
  useRefreshOnFocus(reload);
  return null;
}

describe('同步冲突刷新（共享 store + 宿主前后台端口）', () => {
  it('冲突变更通过模块内订阅广播，取消订阅后不再触发', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSyncConflictsChanged(listener);

    notifySyncConflictsChanged();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    notifySyncConflictsChanged();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('useRefreshOnFocus 同时响应宿主前后台事件与冲突变更通知，卸载时清理订阅', () => {
    const reload = vi.fn();
    const cleanupForeground = vi.fn();
    let foreground: (() => void) | undefined;
    setHostPort({
      ...originalHost,
      subscribeForeground(listener) {
        foreground = listener;
        return () => {
          foreground = undefined;
          cleanupForeground();
        };
      },
    });

    const { unmount } = render(<Probe reload={reload} />);
    act(() => notifySyncConflictsChanged());
    expect(reload).toHaveBeenCalledTimes(1);

    act(() => foreground?.());
    expect(reload).toHaveBeenCalledTimes(2);

    unmount();
    expect(cleanupForeground).toHaveBeenCalledTimes(1);
    notifySyncConflictsChanged();
    foreground?.();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
