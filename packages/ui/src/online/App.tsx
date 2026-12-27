/**
 * 共享应用根组件（共享 UI + 宿主注入的认证、服务、能力与路由适配器）。
 */

import { useInsertionEffect, useMemo } from 'react';
import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider } from '@mui/material/styles';
import type { CapabilityProfile } from '@tripatlas/core';
import { appTheme, ensureTokensInjected } from './theme.js';
// 基础样式必须先于路由页面装配：页面模块（如草稿页）会带自己的补充样式，保持后加载覆盖基础规则。
import './styles/global.css';
import {
  OnlineAuthProvider,
  SessionProvider,
  createLocalAuthPort,
  type OnlineSession,
  type AuthPort,
} from './session.js';
import { OnlineServicesProvider, type OnlineServices } from './services.js';
import { OnlineRouterProvider } from './AppRouter.js';
import { CapabilityProvider, CLOUD_CAPABILITIES } from './appCapabilities.js';
import { AppHandoffPrompt } from './components/AppHandoffPrompt.js';
import { SyncChangeNotice } from './components/SyncChangeNotice.js';
import { AiGenerationProvider } from './aiGenerationTracker.js';
import { GlobalAppUpdateNotice } from './components/GlobalAppUpdateNotice.js';

/** 共享应用根组件属性。 */
export interface OnlineAppProps {
  /** 宿主认证端口；本地无账号模式可省略（使用固定本地所有者会话）。 */
  auth?: AuthPort;
  /** 宿主应用服务端口。 */
  services: OnlineServices;
  /** 端侧能力档案；缺省为完整在线能力。 */
  capabilities?: CapabilityProfile;
  /** 可选自定义路由（测试或宿主扩展）。 */
  router?: Parameters<typeof OnlineRouterProvider>[0]['router'];
  /** 数据版本变化时仅重建路由内容（保留根组件与全局提示，不丢失同步提示）。 */
  contentKey?: string | number;
  /** 宿主已知的当前会话；变化时更新会话上下文，不重建整棵应用。 */
  session?: OnlineSession | null;
}

/** 共享应用根组件。 */
export function OnlineApp({
  auth,
  services,
  capabilities = CLOUD_CAPABILITIES,
  router,
  contentKey,
  session,
}: OnlineAppProps): JSX.Element {
  // 首帧绘制前注入共享 CSS 变量，所有宿主与视觉回归夹具共用同一份令牌真源。
  useInsertionEffect(() => {
    ensureTokensInjected();
  }, []);
  const localAuth = useMemo(() => createLocalAuthPort(), []);
  const authPort = auth ?? localAuth;
  return (
    <ThemeProvider theme={appTheme}>
      <CssBaseline />
      <CapabilityProvider capabilities={capabilities}>
        <OnlineAuthProvider auth={authPort}>
            <SessionProvider {...(session !== undefined ? { initialSession: session } : {})}>
            <OnlineServicesProvider services={services}>
              <AiGenerationProvider>
                <OnlineRouterProvider key={contentKey} {...(router ? { router } : {})} />
                <SyncChangeNotice />
                <AppHandoffPrompt />
                <GlobalAppUpdateNotice />
              </AiGenerationProvider>
            </OnlineServicesProvider>
          </SessionProvider>
        </OnlineAuthProvider>
      </CapabilityProvider>
    </ThemeProvider>
  );
}

export default OnlineApp;
