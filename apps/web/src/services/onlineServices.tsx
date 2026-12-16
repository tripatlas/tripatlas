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
import { getAiChannels, getAiTxt } from '../api/ai';
import { draftsApi } from '../api/drafts';
import { expenseApi } from '../api/expenses';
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
    getPlanRecord: (planId: string) => guarded(() => repository.getPlan(planId)),
    updatePlan: (planId: string, patch: Partial<OnlinePlanForm>) =>
      guarded(() => repository.updatePlan(planId, patch as unknown as Partial<PlanForm>)),
    deletePlan: (planId: string) => guarded(() => repository.deletePlan(planId)),
    restorePlan: (planId: string) => guarded(() => repository.restorePlan(planId)),
    transferOwnership: (planId: string, toMemberId: string) =>
      guarded(() => repository.transferPlanOwnership(planId, toMemberId)),
  },
  members: {
    listMembers: (planId: string) => guarded(() => repository.listMembers(planId)),
    inviteMember: (planId, role) => guarded(() => repository.inviteMember(planId, role)),
    acceptInvitation: (token: string) =>
      guarded(() => repository.acceptInvitation(token)),
    updateMemberRole: (planId, memberId, role) =>
      guarded(() => repository.updateMemberRole(planId, memberId, role)),
    removeMember: (planId, memberId, confirm) =>
      guarded(() => repository.removeMember(planId, memberId, confirm)),
  },
  itinerary: {
    listVersions: (planId: string) => guarded(() => repository.listVersions(planId)),
    getItineraryBundle: (planId: string) => guarded(() => repository.getItineraryBundle(planId)),
    getVersionDetail: (planId: string, versionId: string) =>
      guarded(() => repository.getVersionDetail(planId, versionId)),
    getActiveItinerary: (planId: string) => guarded(() => repository.getActiveItinerary(planId)),
    saveItineraryVersion: (input) => guarded(() => repository.saveItineraryVersion(input)),
    restoreItineraryVersion: (planId, from) =>
      guarded(() => repository.restoreItineraryVersion(planId, from)),
  },
  expenses: {
    listExpenses: (planId, query) => guarded(() => repository.listExpenses(planId, query)),
    listExpensesAll: (planId, query) => guarded(() => repository.listExpensesAll(planId, query)),
    getSettlementBalances: (planId: string) =>
      guarded(() => repository.getSettlementBalances(planId)),
    createExpense: (planId, expense) => guarded(() => repository.createExpense(planId, expense)),
    updateExpense: (planId, expenseId, patch) =>
      guarded(() => repository.updateExpense(planId, expenseId, patch)),
    deleteExpense: (planId, expenseId) =>
      guarded(() => repository.deleteExpense(planId, expenseId)),
    restoreExpense: (planId, expenseId) =>
      guarded(() => repository.restoreExpense(planId, expenseId)),
    uploadReceipt: (planId, expenseId, files) =>
      guarded(() => repository.uploadReceipt(planId, expenseId, files)),
    downloadReceipt: (receiptId) => guarded(() => expenseApi.downloadReceipt(receiptId)),
  },
  drafts: {
    listDrafts: (planId, status) => guarded(() => repository.listDrafts(planId, status)),
    getDraft: (draftId: string) => guarded(() => draftsApi.get(draftId)),
    createDraft: (planId, body) => guarded(() => draftsApi.create(planId, body)),
    adoptDraft: (draftId: string) => guarded(() => draftsApi.adopt(draftId)),
    rejectDraft: (draftId, reply) => guarded(() => draftsApi.reject(draftId, reply)),
  },
  admin: {
    planDetail: (planId: string) => guarded(() => repository.adminPlanDetail(planId)),
    listPlans: (query) => guarded(() => repository.adminListPlans(query)),
    listUsers: (query) => guarded(() => repository.adminListUsers(query)),
    listAuditLogs: (query) => guarded(() => repository.adminListAuditLogs(query)),
    banUser: (userId, reason, bannedUntil) =>
      guarded(() => repository.adminBanUser(userId, reason, bannedUntil)),
    unbanUser: (userId: string) => guarded(() => repository.adminUnbanUser(userId)),
    resetPassword: (userId: string) => guarded(() => repository.adminResetPassword(userId)),
    grantSuperadmin: (userId, reason) =>
      guarded(() => repository.adminGrantSuperadmin(userId, reason)),
    revokeSuperadmin: (userId, reason) =>
      guarded(() => repository.adminRevokeSuperadmin(userId, reason)),
    getAiConfig: () => guarded(() => repository.adminGetAiConfig()),
    saveAiConfig: (input) => guarded(() => repository.adminSaveAiConfig(input)),
    removeAiConfig: () => guarded(() => repository.adminRemoveAiConfig()),
    testAiConfig: (input) => guarded(() => repository.adminTestAiConfig(input)),
    listAiModels: (input) => guarded(() => repository.adminListAiModels(input)),
  },
  share: {
    getPublicPlan: (token: string) =>
      guarded<OnlinePublicPlanDTO | null>(() => repository.getPublicPlan(token)),
    setSharePassword: (password: string | undefined) => setSharePassword(password),
    listShareLinks: (planId: string) => guarded(() => repository.listShareLinks(planId)),
    createShareLink: (planId, options) =>
      guarded(() => repository.createShareLink(planId, options)),
    revokeShareLink: (planId, linkId) =>
      guarded(() => repository.revokeShareLink(planId, linkId)),
  },
  ai: {
    getMyAiConfig: () => guarded(() => repository.getMyAiConfig()),
    saveMyAiConfig: (input) => guarded(() => repository.saveMyAiConfig(input)),
    removeMyAiConfig: () => guarded(() => repository.removeMyAiConfig()),
    testMyAiConfig: (input) => guarded(() => repository.testMyAiConfig(input)),
    listMyAiModels: (input) => guarded(() => repository.listMyAiModels(input)),
    getChannels: (planId: string) => guarded(() => getAiChannels(planId)),
    getTxt: (planId: string) => guarded(() => getAiTxt(planId)),
    getGenerationOptions: (planId: string) =>
      guarded(() => repository.getAiGenerationOptions(planId)),
    startGeneration: (planId, input) =>
      guarded(() => repository.startAiGeneration(planId, input)),
    getGeneration: (jobId: string) => guarded(() => repository.getAiGeneration(jobId)),
    cancelGeneration: (jobId: string) => guarded(() => repository.cancelAiGeneration(jobId)),
  },
  mcp: {
    getMcpAccess: () => guarded(() => repository.getMcpAccess()),
    rotateMcpToken: () => guarded(() => repository.rotateMcpToken()),
    revokeMcpToken: () => guarded(() => repository.revokeMcpToken()),
    adminGetConfig: () => guarded(() => repository.adminGetMcpConfig()),
    adminSaveConfig: (input) => guarded(() => repository.adminSaveMcpConfig(input)),
  },
  storage: {
    local: {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
      removeItem: (key) => window.localStorage.removeItem(key),
    },
    session: {
      getItem: (key) => window.sessionStorage.getItem(key),
      setItem: (key, value) => window.sessionStorage.setItem(key, value),
      removeItem: (key) => window.sessionStorage.removeItem(key),
    },
  },
};

/** 为子树注入 Web 在线服务。 */
export function WebOnlineServices({ children }: { children: ReactNode }): JSX.Element {
  return <OnlineServicesProvider services={webOnlineServices}>{children}</OnlineServicesProvider>;
}
