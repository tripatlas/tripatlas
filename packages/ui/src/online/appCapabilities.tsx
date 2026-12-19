/**
 * 应用能力上下文。
 *
 * 宿主通过 `CapabilityProfile` 声明当前端具备哪些在线/本地能力；
 * 路由表、导航与页面入口据此裁剪，能力缺失时入口不出现，
 * 而不是渲染后再由服务端报错。
 */

import { createContext, useContext, type ReactNode } from 'react';
import {
  createCapabilityProfile,
  hasFeature,
  type AppFeature,
  type CapabilityProfile,
} from '@tripatlas/core';

/** 默认在线能力（未注入能力上下文时用于既有在线页面与测试）。 */
export const CLOUD_CAPABILITIES: CapabilityProfile = createCapabilityProfile('cloud');

const CapabilityContext = createContext<CapabilityProfile>(CLOUD_CAPABILITIES);

/** 注入能力档案。 */
export function CapabilityProvider({
  capabilities,
  children,
}: {
  capabilities: CapabilityProfile;
  children: ReactNode;
}): JSX.Element {
  return <CapabilityContext.Provider value={capabilities}>{children}</CapabilityContext.Provider>;
}

/** 读取当前能力档案。 */
export function useCapabilityProfile(): CapabilityProfile {
  return useContext(CapabilityContext);
}

/** 判断当前端是否具备某能力。 */
export function useAppFeature(feature: AppFeature): boolean {
  return hasFeature(useContext(CapabilityContext), feature);
}
