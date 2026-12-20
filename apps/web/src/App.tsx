/**
 * 应用根组件：共享在线应用壳 + Web 宿主认证/服务/路由适配器。
 */

import { OnlineApp, createOnlineRouter } from '@tripatlas/ui/online';
import { webOnlineServices } from './services/onlineServices';
import { webAuthPort } from './auth';

/** 浏览器路由实例。 */
export const router = createOnlineRouter();

/** 应用根组件。 */
export function App(): JSX.Element {
  return <OnlineApp auth={webAuthPort} services={webOnlineServices} router={router} />;
}

export default App;
