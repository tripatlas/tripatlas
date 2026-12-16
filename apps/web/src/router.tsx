/** 在线路由兼容入口：路由表由 `@tripatlas/ui/online` 统一创建。 */
import { createOnlineRouter, OnlineRouterProvider } from '@tripatlas/ui/online';

/** 浏览器路由实例。 */
export const router = createOnlineRouter();

/** 路由 Provider。 */
export function AppRouter(): JSX.Element {
  return <OnlineRouterProvider router={router} />;
}
