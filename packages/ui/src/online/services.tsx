/**
 * 共享 UI 应用服务上下文（由宿主注入实现）。
 * ---------------------------------------------------------------
 * 服务契约定义在 `@tripatlas/core/contracts`（共享领域端口 + 在线扩展端口）；
 * 页面/组件只通过 `useOnlineServices()` 调用用例，不直接 import HTTP 客户端，
 * 不拼接 URL、不读取鉴权令牌；Web 宿主把端口接到 HTTP 适配器，Android 宿主把
 * 共享领域端口接到本地数据适配器，页面不感知实现。
 */

import { createContext, useContext, type ReactNode } from 'react';
import type { OnlineServices, SharedAppServices } from '@tripatlas/core/contracts/services';

export * from '@tripatlas/core/contracts/services';

const OnlineServicesContext = createContext<OnlineServices | null>(null);

/** 注入应用服务。 */
export function OnlineServicesProvider({
  services,
  children,
}: {
  services: OnlineServices;
  children: ReactNode;
}): JSX.Element {
  return (
    <OnlineServicesContext.Provider value={services}>{children}</OnlineServicesContext.Provider>
  );
}

/** 获取应用服务；未注入时抛出明确错误。 */
export function useOnlineServices(): OnlineServices {
  const services = useContext(OnlineServicesContext);
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  return services;
}

/** 获取应用服务；未注入时返回 null（供内部 hook 的可选显式覆盖）。 */
export function useOptionalOnlineServices(): OnlineServices | null {
  return useContext(OnlineServicesContext);
}

/** 兼容别名：共享领域端口类型。 */
export type AppServicesContract = SharedAppServices;
