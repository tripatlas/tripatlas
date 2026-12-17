/**
 * Express 请求上下文的类型增强。
 *
 * 这里承载的三个字段是「服务端强制的权限判定」的输入：
 * - `user` —— 由 `requireAuth` 填充（来自 sessions 表）；
 * - `planRole` —— 由 `requirePlanRole` 填充（来自 plan_members.role）；
 * - `isSuperAdmin`—— 由 `requireSuperAdmin` 填充（来自 users.platform_role）。
 *
 * 平台级角色与计划级角色**分表正交**（平台级角色与计划级角色分表正交）：`user.platform_role` 与 `planRole` 互不推导。
 */
import type { PlatformRole } from '@tripatlas/core';

import type { PlanRole } from '../lib/capabilities.js';

declare global {
  namespace Express {
    interface Request {
      /** 当前登录用户；未登录时为 undefined。 */
      user?: {
        id: string;
        email: string;
        display_name: string;
        platform_role: PlatformRole;
        status: 'active' | 'banned';
      };
      /** 本次请求的唯一追踪 id（贯穿日志与审计）。 */
      requestId: string;
      /** 本次请求内的计划级角色（若经过 requirePlanRole）。 */
      planRole?: PlanRole;
      /** 设备凭证认证通过后的上下文（仅同步协议端点设置）。 */
      deviceCredential?: { id: string; userId: string; label: string };
      /** 本次请求是否以超级管理员身份通过平台级守卫。 */
      isSuperAdmin?: boolean;
    }
  }
}

export {};
