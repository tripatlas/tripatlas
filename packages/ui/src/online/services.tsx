/**
 * 在线模式应用服务上下文（由宿主注入实现）。
 * ---------------------------------------------------------------
 * 页面/组件只通过 `useOnlineServices()` 调用用例，不直接 import HTTP 客户端、
 * 不拼接 URL、不读取鉴权令牌；Web 宿主把端口接到现有 repository/api，
 * 后续可逐步替换为接入 `@tripatlas/core` 的 HTTP 适配器。
 */

import { createContext, useContext, type ReactNode } from 'react';
import type {
  AiConfigInput,
  AiConnectionTestView,
  AiModelOption,
  AiModelsInput,
  McpAccessView,
  UserAiConfigView,
} from './types/ai.js';
import type { OnlinePublicPlanDTO } from './types/share.js';

/** 在线创建计划所需的最小表单（与 Web PlanForm 结构兼容）。 */
export interface OnlinePlanForm {
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  preferences: unknown;
  accommodation_standard?: string;
  member_roles?: string[];
  notes?: string;
}

/** 计划摘要（创建后仅需 id 用于跳转）。 */
export interface OnlineCreatedPlan {
  id: string;
}

/** 计划摘要（列表卡片所需字段）。 */
export interface OnlinePlanSummary {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  my_role: 'owner' | 'admin' | 'participant';
  latest_version_no: number;
  expense_total_cents: number;
  budget_estimate_yuan: number;
}

/** 计划详情/资料（资料页编辑所需字段）。 */
export interface OnlinePlanDetail {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  date_from?: string;
  date_to?: string;
  travelers: number;
  budget_min?: number;
  budget_max?: number;
  preferences: string[];
  accommodation_standard: string;
  member_roles: string[];
  notes: string;
}

/** 计划内成员（邀请接受后返回）。 */
export interface OnlineMember {
  id: string;
  plan_id: string;
  display_name: string;
  role: string;
}

/** 平台治理标记（只读）。 */
export interface OnlineAdminPlanFlag {
  flag: string;
  reason: string;
  created_by: string;
  created_at: string;
}

/** 平台计划只读详情（不含账单明细与成员联系方式）。 */
export interface OnlineAdminPlanDetail {
  id: string;
  title: string;
  origin: string;
  destinations: string[];
  start_date: string;
  end_date: string;
  owner_user_id: string;
  owner_display_name: string;
  owner_email_masked: string;
  created_at: string;
  updated_at: string;
  member_count: number;
  itinerary_version_count: number;
  has_expenses: boolean;
  status: 'active' | 'archived' | 'banned_owner';
  notes: string | null;
  flags: OnlineAdminPlanFlag[];
}

/** 跨边界错误：宿主把 HTTP 客户端错误规整成状态码 + 业务码 + 消息。 */
export class OnlineApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'OnlineApiError';
    this.status = status;
    this.code = code;
  }
}

/** 在线应用服务端口（按域分组，后续页面迁移按需扩展）。 */
export interface OnlineServices {
  plans: {
    createPlan(form: OnlinePlanForm): Promise<OnlineCreatedPlan>;
    listPlans(sort?: 'created_at' | 'start_date'): Promise<OnlinePlanSummary[]>;
    getPlan(planId: string): Promise<OnlinePlanDetail | undefined>;
    updatePlan(planId: string, patch: Partial<OnlinePlanForm>): Promise<void>;
    deletePlan(planId: string): Promise<void>;
    restorePlan(planId: string): Promise<void>;
  };
  members: {
    acceptInvitation(token: string): Promise<OnlineMember>;
  };
  admin: {
    planDetail(planId: string): Promise<OnlineAdminPlanDetail>;
  };
  share: {
    /** 拉取公开分享（404/撤销/过期由宿主返回 null，需要密码抛 401/423）。 */
    getPublicPlan(token: string): Promise<OnlinePublicPlanDTO | null>;
    /** 设置或清除公开分享访问密码（宿主保管请求状态）。 */
    setSharePassword(password: string | undefined): void;
  };
  ai: {
    getMyAiConfig(): Promise<UserAiConfigView>;
    saveMyAiConfig(input: AiConfigInput): Promise<UserAiConfigView>;
    removeMyAiConfig(): Promise<void>;
    testMyAiConfig(input: AiConfigInput): Promise<AiConnectionTestView>;
    listMyAiModels(input: AiModelsInput): Promise<AiModelOption[]>;
  };
  mcp: {
    getMcpAccess(): Promise<McpAccessView>;
    rotateMcpToken(): Promise<McpAccessView>;
    revokeMcpToken(): Promise<McpAccessView>;
  };
}

const OnlineServicesContext = createContext<OnlineServices | null>(null);

/** 注入在线应用服务。 */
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

/** 获取在线应用服务；未注入时抛出明确错误。 */
export function useOnlineServices(): OnlineServices {
  const services = useContext(OnlineServicesContext);
  if (!services) throw new Error('在线页面缺少应用服务，请先挂载 <OnlineServicesProvider>');
  return services;
}
