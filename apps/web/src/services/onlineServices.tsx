/**
 * Web 宿主在线服务适配：把共享 UI 的 `OnlineServices` 端口接到现有 repository/api。
 */
import type { ReactNode } from 'react';
import {
  OnlineApiError,
  OnlineServicesProvider,
  type OnlinePlanForm,
  type OnlinePublicPlanDTO,
  type OnlineServices,
} from '@tripatlas/ui/online';
import { ApiError, setSharePassword } from '../api/client';
import * as repository from '../data/repository';
import type { PlanForm } from '../data/types';

function mapError(cause: unknown): unknown {
  if (cause instanceof ApiError) return new OnlineApiError(cause.status, cause.message, cause.code);
  return cause;
}

async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw mapError(cause);
  }
}

/** Web 端在线服务实现（方法调用时再访问 repository，保持测试 vi.mock 生效）。 */
export const webOnlineServices: OnlineServices = {
  plans: {
    createPlan: async (form: OnlinePlanForm) =>
      guarded(async () => {
        const created = await repository.createPlan(form as unknown as PlanForm);
        return { id: created.id };
      }),
    listPlans: (sort = 'created_at') =>
      guarded(() => repository.listPlans(sort)),
    getPlan: (planId: string) => guarded(() => repository.getPlan(planId)),
    updatePlan: (planId: string, patch: Partial<OnlinePlanForm>) =>
      guarded(() => repository.updatePlan(planId, patch as unknown as Partial<PlanForm>)),
    deletePlan: (planId: string) => guarded(() => repository.deletePlan(planId)),
    restorePlan: (planId: string) => guarded(() => repository.restorePlan(planId)),
  },
  members: {
    acceptInvitation: (token: string) =>
      guarded(() => repository.acceptInvitation(token)),
  },
  admin: {
    planDetail: (planId: string) => guarded(() => repository.adminPlanDetail(planId)),
  },
  share: {
    getPublicPlan: (token: string) =>
      guarded<OnlinePublicPlanDTO | null>(() => repository.getPublicPlan(token)),
    setSharePassword: (password: string | undefined) => setSharePassword(password),
  },
  ai: {
    getMyAiConfig: () => guarded(() => repository.getMyAiConfig()),
    saveMyAiConfig: (input) => guarded(() => repository.saveMyAiConfig(input)),
    removeMyAiConfig: () => guarded(() => repository.removeMyAiConfig()),
    testMyAiConfig: (input) => guarded(() => repository.testMyAiConfig(input)),
    listMyAiModels: (input) => guarded(() => repository.listMyAiModels(input)),
  },
  mcp: {
    getMcpAccess: () => guarded(() => repository.getMcpAccess()),
    rotateMcpToken: () => guarded(() => repository.rotateMcpToken()),
    revokeMcpToken: () => guarded(() => repository.revokeMcpToken()),
  },
};

/** 为子树注入 Web 在线服务。 */
export function WebOnlineServices({ children }: { children: ReactNode }): JSX.Element {
  return <OnlineServicesProvider services={webOnlineServices}>{children}</OnlineServicesProvider>;
}
