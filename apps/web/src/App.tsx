/**
 * 应用根组件：共享在线应用壳 + Web 宿主认证/服务/路由适配器。
 */

import { createCapabilityProfile } from '@tripatlas/core';
import { OnlineApp, createOnlineRouter } from '@tripatlas/ui/online';
import { webOnlineServices } from './services/onlineServices';
import { webAuthPort } from './auth';

/** 浏览器路由实例。 */
export const router = createOnlineRouter();

/** Web 能力档案：云模式 + 宿主支持的客户端下载入口（不改动服务端 /api/capabilities）。 */
const WEB_CAPABILITIES = createCapabilityProfile('cloud', { clientDownload: true });

/** 应用根组件。 */
export function App(): JSX.Element {
  return (
    <OnlineApp
      auth={webAuthPort}
      services={webOnlineServices}
      capabilities={WEB_CAPABILITIES}
      router={router}
    />
  );
}

export default App;
