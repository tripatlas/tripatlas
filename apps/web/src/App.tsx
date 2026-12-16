/**
 * 应用根组件：共享在线应用壳 + Web 宿主认证/服务/路由适配器。
 */

import { OnlineApp } from '@tripatlas/ui/online';
import { webOnlineServices } from './services/onlineServices';
import { webAuthPort } from './hooks/useSession';
import { router } from './router';

/** 应用根组件。 */
export function App(): JSX.Element {
  return <OnlineApp auth={webAuthPort} services={webOnlineServices} router={router} />;
}

export default App;
