/**
 * Web 测试装配工具：与生产一致的共享 UI Provider 栈（认证端口 + 在线服务 + 会话上下文），
 * 测试不再依赖 apps/web/src 下的兼容包装。
 */
import type { ComponentType, ReactNode } from 'react';
import {
  OnlineAuthProvider,
  OnlineServicesProvider,
  SessionProvider,
} from '@tripatlas/ui/online';
import { webOnlineServices } from '../../src/services/onlineServices';
import { webAuthPort } from '../../src/auth';

export { webOnlineServices, webAuthPort };

/** 仅注入在线服务（用于不依赖会话上下文的页面/组件测试）。 */
export function TestServices({ children }: { children: ReactNode }): JSX.Element {
  return <OnlineServicesProvider services={webOnlineServices}>{children}</OnlineServicesProvider>;
}

/** 注入 Web 认证端口与会话上下文（用于 useSession/usePermissions 相关测试）。 */
export function TestSession({ children }: { children: ReactNode }): JSX.Element {
  return (
    <OnlineAuthProvider auth={webAuthPort}>
      <SessionProvider>{children}</SessionProvider>
    </OnlineAuthProvider>
  );
}

/** 把共享组件包装为自带在线服务注入的测试组件（替代已删除的 Web 兼容包装）。 */
export function withTestServices<P extends object>(
  Component: ComponentType<P>,
): ComponentType<P> {
  function WithTestServices(props: P): JSX.Element {
    return (
      <TestServices>
        <Component {...props} />
      </TestServices>
    );
  }
  WithTestServices.displayName = `WithTestServices(${Component.displayName ?? Component.name ?? 'Component'})`;
  return WithTestServices;
}

/** 完整共享 UI Provider 栈（会话 + 在线服务）。 */
export function TestAppProviders({ children }: { children: ReactNode }): JSX.Element {
  return (
    <TestSession>
      <TestServices>{children}</TestServices>
    </TestSession>
  );
}
