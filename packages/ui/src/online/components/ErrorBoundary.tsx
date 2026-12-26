/**
 * 共享错误边界与路由错误页。
 * ---------------------------------------------------------------
 * - OnlineErrorBoundary：捕获子树渲染异常，展示可重试的错误态；
 *   resetKeys 变化或点击重试时重置边界并重新挂载子树；
 * - ErrorState：统一的错误文案与操作按钮，供覆盖层错误态复用；
 * - RouteErrorPage：作为 React Router 的 errorElement，捕获路由渲染异常。
 */
import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react';
import { useNavigate, useRouteError } from 'react-router-dom';
import Button from '@mui/material/Button';
import { getHostPort } from '../host.js';

export interface ErrorStateProps {
  /** 捕获到的异常对象、字符串或未知值。 */
  error: unknown;
  /** 重试回调：覆盖层内重置边界，路由级重新加载。 */
  onRetry: () => void;
  /** 可选的离开入口（返回计划/计划列表）。 */
  onBack?: () => void;
  /** 离开按钮文案，默认“返回计划”。 */
  backLabel?: string;
  /** 错误标题。 */
  title?: string;
  /** 容器 testid。 */
  testId?: string;
}

/** 将任意抛出值转为可展示的文案，避免向用户暴露对象形式。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return '页面渲染时发生未知错误，请重试。';
}

/** 统一的页面级错误提示与重试入口。 */
export function ErrorState({
  error,
  onRetry,
  onBack,
  backLabel = '返回计划',
  title = '页面出错了',
  testId = 'error-state',
}: ErrorStateProps): JSX.Element {
  return (
    <div className="ta-error-state" role="alert" data-testid={testId}>
      <h1 className="ta-pagehead__title">{title}</h1>
      <div className="ta-notice ta-notice--danger ta-notice--stack">
        <div className="ta-notice__body">
          <p className="ta-error-state__message">{errorMessage(error)}</p>
          <p className="ta-error-state__hint">可以重试当前页面；若问题持续出现，请返回上一页或刷新页面。</p>
        </div>
        <div className="ta-notice__actions">
          <Button variant="contained" onClick={onRetry} data-testid="error-retry">
            重试
          </Button>
          {onBack ? (
            <Button variant="outlined" onClick={onBack} data-testid="error-back">
              {backLabel}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

interface OnlineErrorBoundaryProps {
  children: ReactNode;
  /** 静态节点或按 (error, reset) 渲染的函数。 */
  fallback: ReactNode | ((error: unknown, reset: () => void) => ReactNode);
  /** 这些值变化时自动重置错误并重挂子树（例如路由 pathname）。 */
  resetKeys?: ReadonlyArray<unknown>;
  /** 捕获异常时的附加回调（用于诊断记录，不替代界面提示）。 */
  onError?: (error: unknown, info: ErrorInfo) => void;
}

interface OnlineErrorBoundaryState {
  error: unknown;
  hasError: boolean;
  resetVersion: number;
}

function resetKeysEqual(
  prev: ReadonlyArray<unknown> | undefined,
  next: ReadonlyArray<unknown> | undefined,
): boolean {
  const a = prev ?? [];
  const b = next ?? [];
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!Object.is(a[index], b[index])) return false;
  }
  return true;
}

/** 渲染异常边界：捕获子树错误并展示 fallback，重试时重新挂载子树。 */
export class OnlineErrorBoundary extends Component<OnlineErrorBoundaryProps, OnlineErrorBoundaryState> {
  override state: OnlineErrorBoundaryState = { error: null, hasError: false, resetVersion: 0 };

  static getDerivedStateFromError(error: unknown): Partial<OnlineErrorBoundaryState> {
    return { error, hasError: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  override componentDidUpdate(prevProps: OnlineErrorBoundaryProps): void {
    if (this.state.hasError && !resetKeysEqual(prevProps.resetKeys, this.props.resetKeys)) {
      this.reset();
    }
  }

  /** 重置错误并递增版本号，强制子树重新挂载。 */
  reset = (): void => {
    this.setState((prev) => ({
      error: null,
      hasError: false,
      resetVersion: prev.resetVersion + 1,
    }));
  };

  override render(): ReactNode {
    const { fallback, children } = this.props;
    if (this.state.hasError) {
      return typeof fallback === 'function' ? fallback(this.state.error, this.reset) : fallback;
    }
    return <Fragment key={this.state.resetVersion}>{children}</Fragment>;
  }
}

/** 路由级错误页（React Router errorElement）：展示错误并提供重试与返回入口。 */
export function RouteErrorPage({ reload }: { reload?: () => void } = {}): JSX.Element {
  const error = useRouteError();
  const navigate = useNavigate();
  return (
    <div className="ta-shell ta-focus-shell" data-testid="route-error-shell">
      <main className="ta-content">
        <div className="ta-page ta-page--pad ta-plan-state">
          <ErrorState
            error={error}
            title="页面加载失败"
            testId="route-error"
            onRetry={reload ?? (() => getHostPort().reloadApp?.())}
            onBack={() => navigate('/plans', { replace: true })}
            backLabel="返回我的计划"
          />
        </div>
      </main>
    </div>
  );
}
