/**
 * 在线应用根组件（共享 UI + 宿主注入适配器）。
 */

import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider } from '@mui/material/styles';
import { appTheme } from './theme.js';
import {
  OnlineAuthProvider,
  SessionProvider,
  type AuthPort,
} from './session.js';
import { OnlineServicesProvider, type OnlineServices } from './services.js';
import { OnlineRouterProvider } from './AppRouter.js';
import './styles/global.css';

/** 在线应用根组件属性。 */
export interface OnlineAppProps {
  /** 宿主认证端口。 */
  auth: AuthPort;
  /** 宿主应用服务端口。 */
  services: OnlineServices;
  /** 可选自定义路由（测试或宿主扩展）。 */
  router?: Parameters<typeof OnlineRouterProvider>[0]['router'];
}

/** 在线应用根组件。 */
export function OnlineApp({ auth, services, router }: OnlineAppProps): JSX.Element {
  return (
    <ThemeProvider theme={appTheme}>
      <CssBaseline />
      <OnlineAuthProvider auth={auth}>
        <SessionProvider>
          <OnlineServicesProvider services={services}>
            <OnlineRouterProvider {...(router ? { router } : {})} />
          </OnlineServicesProvider>
        </SessionProvider>
      </OnlineAuthProvider>
    </ThemeProvider>
  );
}

export default OnlineApp;
