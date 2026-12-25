// @vitest-environment jsdom
/**
 * 页面级悬浮提示：
 * - info / success 默认自动消失且悬停暂停计时，warn / danger 默认保留到手动关闭；
 * - 多个页面的提示分组 Portal 到同一个固定层，纵向堆叠而不是互相重叠。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FloatingNotice, FloatingNotices } from '../src/online/components/FloatingNotice.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('FloatingNotice', () => {
  it('未显式指定 autoHideMs 时 info / success 自动关闭，warn / danger 保留到手动关闭', () => {
    vi.useFakeTimers();
    const closeInfo = vi.fn();
    const closeSuccess = vi.fn();
    const closeWarn = vi.fn();
    const closeDanger = vi.fn();
    render(
      <>
        <FloatingNotice open tone="info" onClose={closeInfo} testId="notice-info">
          云端同步中
        </FloatingNotice>
        <FloatingNotice open tone="success" onClose={closeSuccess} testId="notice-success">
          已保存
        </FloatingNotice>
        <FloatingNotice open tone="warn" onClose={closeWarn} testId="notice-warn">
          部分共享计划已从本机移除
        </FloatingNotice>
        <FloatingNotice open tone="danger" onClose={closeDanger} testId="notice-danger">
          保存失败
        </FloatingNotice>
      </>,
    );

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(closeInfo).toHaveBeenCalledTimes(1);
    expect(closeSuccess).toHaveBeenCalledTimes(1);
    expect(closeWarn).not.toHaveBeenCalled();
    expect(closeDanger).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(20000);
    });
    expect(closeWarn).not.toHaveBeenCalled();
    expect(closeDanger).not.toHaveBeenCalled();
    const warn = screen.getByTestId('notice-warn');
    const danger = screen.getByTestId('notice-danger');
    fireEvent.click(warn.querySelector('button')!);
    fireEvent.click(danger.querySelector('button')!);
    expect(closeWarn).toHaveBeenCalledTimes(1);
    expect(closeDanger).toHaveBeenCalledTimes(1);
  });

  it('悬停时暂停自动消失计时，移出后继续计时', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <FloatingNotice open tone="success" onClose={onClose} testId="notice-hover">
        已保存
      </FloatingNotice>,
    );
    const notice = screen.getByTestId('notice-hover');

    fireEvent.mouseEnter(notice);
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseLeave(notice);
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('多个页面与全局提示分组挂载到同一个固定层，纵向堆叠不重叠', () => {
    render(
      <>
        <FloatingNotices testId="page-notices">
          <FloatingNotice open tone="info" testId="page-notice">
            保存中…
          </FloatingNotice>
        </FloatingNotices>
        <FloatingNotices testId="global-notices">
          <FloatingNotice open tone="warn" testId="global-notice">
            同步完成
          </FloatingNotice>
        </FloatingNotices>
      </>,
    );

    const pageGroup = screen.getByTestId('page-notices');
    const globalGroup = screen.getByTestId('global-notices');
    expect(pageGroup.parentElement).not.toBeNull();
    expect(pageGroup.parentElement).toBe(globalGroup.parentElement);
    expect(pageGroup.parentElement?.className).toContain('ta-floating-layer');
    expect(pageGroup.parentElement?.parentElement).toBe(document.body);
  });
});
