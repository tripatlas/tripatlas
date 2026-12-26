// @vitest-environment jsdom
/**
 * 错误边界与路由错误页：捕获渲染异常、展示错误 + 重试入口，并支持重置/返回。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import {
  ErrorState,
  OnlineErrorBoundary,
  RouteErrorPage,
  errorMessage,
} from '../src/online/components/ErrorBoundary.js';
import { getHostPort, setHostPort } from '../src/online/host.js';

let stopWindowErrorSilencer: (() => void) | undefined;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // React 渲染期抛错会冒泡到 window error 事件并由 jsdom 打印堆栈；测试只关心错误边界呈现。
  const silencer = (event: ErrorEvent): void => {
    event.preventDefault();
  };
  window.addEventListener('error', silencer);
  stopWindowErrorSilencer = () => window.removeEventListener('error', silencer);
});

afterEach(() => {
  cleanup();
  stopWindowErrorSilencer?.();
  stopWindowErrorSilencer = undefined;
  vi.restoreAllMocks();
});

describe('OnlineErrorBoundary', () => {
  it('捕获子树渲染异常并显示错误文案，点击重试后重新挂载子树', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let shouldThrow = true;
    function Flaky(): JSX.Element {
      if (shouldThrow) throw new Error('渲染失败：字段缺失');
      return <div>恢复后的内容</div>;
    }

    render(
      <OnlineErrorBoundary
        fallback={(error, reset) => (
          <ErrorState error={error} onRetry={reset} testId="boundary-error" />
        )}
      >
        <Flaky />
      </OnlineErrorBoundary>,
    );

    expect(screen.getByTestId('boundary-error').textContent).toContain('渲染失败：字段缺失');
    expect(screen.queryByText('恢复后的内容')).toBeNull();

    shouldThrow = false;
    fireEvent.click(screen.getByTestId('error-retry'));
    expect(screen.getByText('恢复后的内容')).toBeTruthy();
    expect(screen.queryByTestId('boundary-error')).toBeNull();
  });

  it('resetKeys 变化时自动清除错误态并重新挂载子树', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let shouldThrow = true;
    function Flaky(): JSX.Element {
      if (shouldThrow) throw new Error('旧路由渲染失败');
      return <div>新路由内容</div>;
    }
    const { rerender } = render(
      <OnlineErrorBoundary
        resetKeys={['/plans/p1/archives/a']}
        fallback={<ErrorState error={new Error('旧路由渲染失败')} onRetry={() => undefined} />}
      >
        <Flaky />
      </OnlineErrorBoundary>,
    );
    expect(screen.getByTestId('error-state')).toBeTruthy();

    shouldThrow = false;
    rerender(
      <OnlineErrorBoundary
        resetKeys={['/plans/p1/drafts/d1']}
        fallback={<ErrorState error={new Error('旧路由渲染失败')} onRetry={() => undefined} />}
      >
        <Flaky />
      </OnlineErrorBoundary>,
    );
    expect(screen.getByText('新路由内容')).toBeTruthy();
    expect(screen.queryByTestId('error-state')).toBeNull();
  });
});

describe('RouteErrorPage 与 ErrorState', () => {
  it('路由渲染出错时展示错误页，重试经宿主端口触发，返回按钮回到计划列表', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const previousHost = getHostPort();
    const reload = vi.fn();
    setHostPort({ ...previousHost, reloadApp: reload });
    function Boom(): JSX.Element {
      throw new Error('路由渲染失败');
    }
    const router = createMemoryRouter(
      [
        {
          path: '/',
          element: <Outlet />,
          errorElement: <RouteErrorPage />,
          children: [
            { path: '/plans/p1/itinerary', element: <Boom /> },
            { path: '/plans', element: <div>计划列表页</div> },
          ],
        },
      ],
      { initialEntries: ['/plans/p1/itinerary'] },
    );

    try {
      render(<RouterProvider router={router} />);
      const errorPage = await screen.findByTestId('route-error');
      expect(errorPage.textContent).toContain('页面加载失败');
      expect(errorPage.textContent).toContain('路由渲染失败');

      fireEvent.click(screen.getByTestId('error-retry'));
      expect(reload).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByTestId('error-back'));
      expect(await screen.findByText('计划列表页')).toBeTruthy();
    } finally {
      setHostPort(previousHost);
    }
  });

  it('非 Error 抛出值与空文案回退到统一提示', () => {
    expect(errorMessage('字符串错误')).toBe('字符串错误');
    expect(errorMessage(new Error('具体原因'))).toBe('具体原因');
    expect(errorMessage({ code: 'X' })).toBe('页面渲染时发生未知错误，请重试。');
  });
});
