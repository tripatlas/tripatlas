// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, useState, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { FloatingNotice, FloatingNotices } from '../src/online/components/FloatingNotice.js';
import { resetRouteStack, syncRouteStackEntry } from '../src/online/lib/planUiStore.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function advance(ms: number): void {
  act(() => { vi.advanceTimersByTime(ms); });
}

function ConditionalNotice({ onClose, ...props }: Omit<ComponentProps<typeof FloatingNotice>, 'open'>) {
  const [open, setOpen] = useState(true);
  return open ? (
    <FloatingNotices>
      <FloatingNotice {...props} open onClose={() => { onClose?.(); setOpen(false); }} />
    </FloatingNotices>
  ) : null;
}

describe('FloatingNotice', () => {
  it.each([
    ['success', false, 1800],
    ['info', false, 3000],
    ['success', true, 3000],
  ] as const)('%s 默认计时（查看动作 %s），倒数 120ms 退场并准时触发条件卸载', (tone, hasAction, duration) => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <ConditionalNotice tone={tone} action={hasAction ? <button type="button">查看这笔</button> : undefined}
        onClose={onClose} testId="notice">
        操作完成
      </ConditionalNotice>,
    );

    advance(duration - 121);
    expect(screen.getByTestId('notice').hasAttribute('data-exiting')).toBe(false);
    advance(1);
    expect(screen.getByTestId('notice').getAttribute('data-exiting')).toBe('true');
    advance(119);
    expect(onClose).not.toHaveBeenCalled();
    advance(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('notice')).toBeNull();
  });

  it('warn / danger 与显式 0 常驻，关闭立即通知调用方', () => {
    vi.useFakeTimers();
    const closeWarn = vi.fn();
    const closeDanger = vi.fn();
    const closeUndo = vi.fn();
    render(
      <>
        <ConditionalNotice tone="warn" onClose={closeWarn} closeLabel="关闭警告">共享计划已移除</ConditionalNotice>
        <ConditionalNotice tone="danger" onClose={closeDanger} closeLabel="关闭错误">保存失败</ConditionalNotice>
        <ConditionalNotice tone="success" autoHideMs={0} onClose={closeUndo} closeLabel="关闭撤销提示">
          已删除行程
        </ConditionalNotice>
      </>,
    );

    advance(60_000);
    expect(closeWarn).not.toHaveBeenCalled();
    expect(closeDanger).not.toHaveBeenCalled();
    expect(closeUndo).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('保存失败');
    fireEvent.click(screen.getByRole('button', { name: '关闭警告' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭错误' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭撤销提示' }));
    expect(closeWarn).toHaveBeenCalledTimes(1);
    expect(closeDanger).toHaveBeenCalledTimes(1);
    expect(closeUndo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('悬停、内部焦点重叠时不倒计时，焦点离开后使用剩余时间', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    render(
      <ConditionalNotice tone="success" onClose={onClose} testId="notice"
        action={<button type="button">查看</button>}>
        已保存
      </ConditionalNotice>,
    );
    const notice = screen.getByTestId('notice');
    const view = screen.getByRole('button', { name: '查看' });
    const dismiss = screen.getByRole('button', { name: '关闭提示' });

    advance(500);
    fireEvent.mouseEnter(notice);
    fireEvent.focus(view);
    advance(8000);
    fireEvent.mouseLeave(notice);
    advance(8000);
    fireEvent.blur(view, { relatedTarget: dismiss });
    fireEvent.focus(dismiss, { relatedTarget: view });
    advance(8000);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.blur(dismiss, { relatedTarget: document.body });
    advance(2499);
    expect(onClose).not.toHaveBeenCalled();
    advance(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('减少动效跳过退场，自动时长不变', () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true }));
    render(<ConditionalNotice tone="success" testId="notice">已保存</ConditionalNotice>);

    advance(1799);
    expect(screen.getByTestId('notice').hasAttribute('data-exiting')).toBe(false);
    advance(1);
    expect(screen.queryByTestId('notice')).toBeNull();
  });

  it('显式正时长仍优先，退场中手动关闭同步卸载且不重复触发回调', () => {
    vi.useFakeTimers();
    const close = vi.fn();
    render(<ConditionalNotice tone="success" autoHideMs={600} onClose={close}>已添加地点</ConditionalNotice>);
    advance(480);
    expect(screen.getByRole('status').getAttribute('data-exiting')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
    advance(120);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('同一 Portal 层只保留最新的自动提示，且不覆盖常驻提示或在关闭后回放', () => {
    vi.useFakeTimers();
    const closeOld = vi.fn();
    const closeNew = vi.fn();
    function Groups({ showNew }: { showNew: boolean }) {
      return (
        <StrictMode>
          <FloatingNotices testId="page-notices">
            <FloatingNotice open tone="info" onClose={closeOld}>已复制</FloatingNotice>
            {showNew && (
              <FloatingNotice open tone="success" closeLabel="关闭保存提示" onClose={closeNew}>
                已保存
              </FloatingNotice>
            )}
          </FloatingNotices>
          <FloatingNotices testId="global-notices">
            <FloatingNotice open tone="warn">同步需要处理</FloatingNotice>
          </FloatingNotices>
        </StrictMode>
      );
    }
    const { rerender } = render(<Groups showNew={false} />);
    expect(screen.getByText('已复制')).toBeTruthy();
    const pageGroup = screen.getByTestId('page-notices');
    const globalGroup = screen.getByTestId('global-notices');
    expect(pageGroup.parentElement).toBe(globalGroup.parentElement);
    expect(pageGroup.parentElement?.parentElement).toBe(document.body);

    rerender(<Groups showNew />);
    expect(closeOld).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('已复制')).toBeNull();
    expect(screen.getByText('已保存')).toBeTruthy();
    expect(screen.getByText('同步需要处理')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭保存提示' }));
    expect(closeNew).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('已保存')).toBeNull();
    advance(8000);
    expect(closeNew).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('已复制')).toBeNull();
    expect(screen.getByText('同步需要处理')).toBeTruthy();
  });

  it('退场中的旧计时器不会误关同一实例收到的新文案', () => {
    vi.useFakeTimers();
    const closeOld = vi.fn();
    const closeNew = vi.fn();
    const { rerender } = render(
      <FloatingNotice open tone="success" onClose={closeOld}><span>第一次保存</span></FloatingNotice>,
    );
    advance(1700);
    expect(screen.getByRole('status').getAttribute('data-exiting')).toBe('true');

    rerender(<FloatingNotice open tone="success" onClose={closeNew}><span>第二次保存</span></FloatingNotice>);
    expect(screen.getByRole('status').hasAttribute('data-exiting')).toBe(false);
    advance(100);
    expect(closeOld).not.toHaveBeenCalled();
    expect(closeNew).not.toHaveBeenCalled();
    advance(1700);
    expect(closeNew).toHaveBeenCalledTimes(1);
  });

  it('保活页面离开后消费自动提示，返回时不重放', () => {
    vi.useFakeTimers();
    const close = vi.fn();
    function KeptAlive() {
      const location = useLocation();
      const [show, setShow] = useState(true);
      return (
        <>
          <Link to="/expense">账单</Link>
          <Link to="/itinerary">行程</Link>
          <FloatingNotice open={show && location.pathname === '/itinerary'} tone="success"
            onClose={() => { close(); setShow(false); }}>
            已保存行程
          </FloatingNotice>
        </>
      );
    }
    render(<MemoryRouter initialEntries={['/itinerary']}><KeptAlive /></MemoryRouter>);
    expect(screen.getByText('已保存行程')).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: '账单' }));
    expect(close).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('link', { name: '行程' }));
    expect(screen.queryByText('已保存行程')).toBeNull();
    advance(4000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('路由外的全局自动提示也在页面切换时消费', () => {
    vi.useFakeTimers();
    resetRouteStack(0, { key: 'source', path: '/plans' });
    const close = vi.fn();
    render(<ConditionalNotice onClose={close}>已同步</ConditionalNotice>);
    act(() => { syncRouteStackEntry(1, { key: 'next', path: '/settings' }); });
    expect(screen.queryByText('已同步')).toBeNull();
    advance(3000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('父级提前卸载会清除待退出的计时器，不触发已离开页面的关闭回调', () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const { unmount } = render(<ConditionalNotice tone="success" onClose={close}>已保存</ConditionalNotice>);
    advance(1700);
    unmount();
    advance(1000);
    expect(close).not.toHaveBeenCalled();
  });
});
