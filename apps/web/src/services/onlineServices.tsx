/**
 * Web 宿主在线服务适配：把共享 UI 的 `OnlineServices` 端口接到在线 HTTP 适配器
 * （`services/http/*`：统一传输、鉴权头、错误映射与请求取消）。
 */
import {
  type OnlinePlanForm,
  type OnlinePlanUpdateOptions,
  type OnlinePublicPlanDTO,
  type OnlineServices,
} from '@tripatlas/ui/online';
import { getAiChannels } from './http/ai';
import { draftsApi } from './http/drafts';
import { archivesApi } from './http/archives';
import { setSharePassword } from './http/client';
import * as onlineApi from './http/onlineApi';
import { createDefaultWebClientDownloadService } from '../clientDownload';
import { resolveWebClientDownloadConfig } from '../clientDownloadConfig';

/** Web 宿主客户端下载服务（仅注入 Web 能力档案启用时展示）。 */
export const webClientDownloadService = createDefaultWebClientDownloadService(
  resolveWebClientDownloadConfig(),
);

async function guarded<T>(action: () => Promise<T>): Promise<T> {
  return action();
}

/** Web 端在线服务实现（HTTP 适配器；方法调用时访问 onlineApi，保持测试桩生效）。 */
export const webOnlineServices: OnlineServices = {
  plans: {
    createPlan: async (form: OnlinePlanForm) =>
      guarded(async () => {
        const created = await onlineApi.createPlan(form);
        return { id: created.id };
      }),
    createFromRoute: (input) =>
      guarded(async () => {
        const created = await onlineApi.createPlanFromRoute(input);
        return { id: created.id };
      }),
    listPlans: (sort = 'created_at') =>
      guarded(() => onlineApi.listPlans(sort)),
    listDeletedPlans: () => guarded(() => onlineApi.listDeletedPlans()),
    getPlan: (planId: string) => guarded(() => onlineApi.getPlan(planId)),
    getPlanRecord: (planId: string) => guarded(() => onlineApi.getPlan(planId)),
    getPlanSyncBaseline: (planId: string) =>
      guarded(() => onlineApi.getPlanSyncBaseline(planId)),
    updatePlan: (
      planId: string,
      patch: Partial<OnlinePlanForm>,
      options?: OnlinePlanUpdateOptions,
    ) => guarded(() => onlineApi.updatePlan(planId, patch, options)),
    deletePlan: (planId: string) => guarded(() => onlineApi.deletePlan(planId)),
    restorePlan: (planId: string) => guarded(() => onlineApi.restorePlan(planId)),
    transferOwnership: (planId: string, toMemberId: string) =>
      guarded(() => onlineApi.transferPlanOwnership(planId, toMemberId)),
    listSyncConflicts: (planId: string) =>
      guarded(async () =>
        (await onlineApi.listSyncConflicts(planId)).map((raw) => ({
          conflictId: raw.conflict_id,
          planId: raw.plan_id ?? planId,
          register: raw.register,
          candidates: raw.candidates.map((candidate) => ({
            opId: candidate.opId,
            origin: candidate.origin,
            value: candidate.value,
            ...(candidate.valueHash !== undefined ? { valueHash: candidate.valueHash } : {}),
          })),
          ...(raw.resolution_endpoint !== undefined
            ? { resolutionEndpoint: raw.resolution_endpoint }
            : {}),
          ...(raw.resolvable !== undefined ? { resolvable: raw.resolvable } : {}),
          ...(raw.unresolvable_reason !== undefined
            ? { unresolvableReason: raw.unresolvable_reason }
            : {}),
          ...(raw.unresolvable_reason_text !== undefined
            ? { unresolvableReasonText: raw.unresolvable_reason_text }
            : {}),
        })),
      ),
    resolveSyncConflict: (
      planId: string,
      conflictId: string,
      resolution: { candidateId?: string; value?: unknown },
      idempotencyKey?: string,
    ) =>
      guarded(async () => {
        await onlineApi.resolveSyncConflict(planId, conflictId, resolution, idempotencyKey);
      }),
  },
  members: {
    listMembers: (planId: string) => guarded(() => onlineApi.listMembers(planId)),
    inviteMember: (planId, role) => guarded(() => onlineApi.inviteMember(planId, role)),
    previewInvitation: (token) => guarded(() => onlineApi.previewInvitation(token)),
    acceptInvitation: (token: string) =>
      guarded(() => onlineApi.acceptInvitation(token)),
    updateMemberRole: (planId, memberId, role) =>
      guarded(() => onlineApi.updateMemberRole(planId, memberId, role)),
    removeMember: (planId, memberId, confirm) =>
      guarded(() => onlineApi.removeMember(planId, memberId, confirm)),
    leavePlan: (planId, confirm) => guarded(() => onlineApi.leavePlan(planId, confirm)),
    unlinkMember: (planId, memberId) => guarded(() => onlineApi.unlinkMember(planId, memberId)),
    addAnonymousMember: (planId, input) =>
      guarded(() => onlineApi.addAnonymousMember(planId, input)),
    updateAnonymousMember: (planId, memberId, patch) =>
      guarded(() => onlineApi.updateAnonymousMember(planId, memberId, patch)),
    removeAnonymousMember: (planId, memberId) =>
      guarded(() => onlineApi.removeAnonymousMember(planId, memberId)),
  },
  itinerary: {
    listVersions: (planId: string) => guarded(() => onlineApi.listVersions(planId)),
    getItineraryBundle: (planId: string) => guarded(() => onlineApi.getItineraryBundle(planId)),
    getVersionDetail: (planId: string, versionId: string) =>
      guarded(() => onlineApi.getVersionDetail(planId, versionId)),
    getActiveItinerary: (planId: string) => guarded(() => onlineApi.getActiveItinerary(planId)),
    saveItineraryVersion: (input) => guarded(() => onlineApi.saveItineraryVersion(input)),
    listArchives: (planId) => guarded(() => archivesApi.list(planId)),
    createArchive: (planId, input) => guarded(() => onlineApi.createArchive(planId, input)),
    promoteArchive: (planId, archiveId, name) =>
      guarded(() => onlineApi.promoteArchive(planId, archiveId, name)),
    restoreArchive: (planId, archiveId) => guarded(() => onlineApi.restoreArchive(planId, archiveId)),
    deleteArchive: (planId, archiveId) => guarded(() => onlineApi.deleteArchive(planId, archiveId)),
    restoreItineraryVersion: (planId, from) =>
      guarded(() => onlineApi.restoreItineraryVersion(planId, from)),
    saveItineraryPhases: (planId, input) => guarded(() => onlineApi.saveItineraryPhases(planId, input)),
    activateItineraryVersion: (planId, versionId) =>
      guarded(() => onlineApi.activateItineraryVersion(planId, versionId)),
    deleteItineraryVersion: (planId, versionId) =>
      guarded(() => onlineApi.deleteItineraryVersion(planId, versionId)),
  },
  expenses: {
    listExpenses: (planId, query) => guarded(() => onlineApi.listExpenses(planId, query)),
    listExpensesAll: (planId, query) => guarded(() => onlineApi.listExpensesAll(planId, query)),
    getSettlementBalances: (planId: string) =>
      guarded(() => onlineApi.getSettlementBalances(planId)),
    getSettlementSnapshot: (planId: string) =>
      guarded(() => onlineApi.getSettlementSnapshot(planId)),
    createExpense: (planId, expense, mutationId) =>
      guarded(() => onlineApi.createExpense(planId, expense, mutationId)),
    updateExpense: (planId, expenseId, patch) =>
      guarded(() => onlineApi.updateExpense(planId, expenseId, patch)),
    deleteExpense: (planId, expenseId) =>
      guarded(() => onlineApi.deleteExpense(planId, expenseId)),
    restoreExpense: (planId, expenseId) =>
      guarded(() => onlineApi.restoreExpense(planId, expenseId)),
    uploadReceipt: (planId, expenseId, files) =>
      guarded(() => onlineApi.uploadReceipt(planId, expenseId, files)),
    downloadReceipt: (receiptId, planId, options) =>
      guarded(() => onlineApi.downloadReceipt(receiptId, planId, options)),
    deleteReceipt: (planId, expenseId, attachmentId) =>
      guarded(() => onlineApi.deleteAttachment(planId, expenseId, attachmentId)),
  },
  drafts: {
    listDrafts: (planId, status) => guarded(() => onlineApi.listDrafts(planId, status)),
    getDraft: (draftId: string) => guarded(() => draftsApi.get(draftId)),
    createDraft: (planId, body) => guarded(() => draftsApi.create(planId, body)),
    adoptDraft: (draftId: string) => guarded(() => onlineApi.adoptDraft(draftId)),
    updateDraft: (draftId, trip) => guarded(() => draftsApi.update(draftId, trip)),
    previewDraftApply: (draftId, input) => guarded(() => draftsApi.applyPreview(draftId, input)),
    applyDraft: (draftId, input) => guarded(() => onlineApi.applyDraft(draftId, input)),
    rejectDraft: (draftId, reply) => guarded(() => draftsApi.reject(draftId, reply)),
    discardDraft: (draftId) => guarded(() => draftsApi.discard(draftId)),
    geocodeDraft: (draftId, input) => guarded(() => draftsApi.geocode(draftId, input)),
  },
  admin: {
    planDetail: (planId: string) => guarded(() => onlineApi.adminPlanDetail(planId)),
    grantPlanBreakGlass: (planId, input) =>
      guarded(() => onlineApi.adminGrantPlanBreakGlass(planId, input)),
    planContent: (planId, grantId) =>
      guarded(() => onlineApi.adminPlanContent(planId, grantId)),
    revokePlanBreakGlass: (grantId) =>
      guarded(() => onlineApi.adminRevokePlanBreakGlass(grantId)),
    listPlans: (query) => guarded(() => onlineApi.adminListPlans(query)),
    listUsers: (query) => guarded(() => onlineApi.adminListUsers(query)),
    listAuditLogs: (query) => guarded(() => onlineApi.adminListAuditLogs(query)),
    banUser: (userId, reason, bannedUntil) =>
      guarded(() => onlineApi.adminBanUser(userId, reason, bannedUntil)),
    unbanUser: (userId: string) => guarded(() => onlineApi.adminUnbanUser(userId)),
    resetPassword: (userId: string) => guarded(() => onlineApi.adminResetPassword(userId)),
    grantSuperadmin: (userId, reason) =>
      guarded(() => onlineApi.adminGrantSuperadmin(userId, reason)),
    revokeSuperadmin: (userId, reason) =>
      guarded(() => onlineApi.adminRevokeSuperadmin(userId, reason)),
    getAiConfigs: () => guarded(() => onlineApi.adminGetAiConfigs()),
    createAiConfig: (input) => guarded(() => onlineApi.adminCreateAiConfig(input)),
    updateAiConfig: (id, input) => guarded(() => onlineApi.adminUpdateAiConfig(id, input)),
    deleteAiConfig: (id) => guarded(() => onlineApi.adminDeleteAiConfig(id)),
    enableAiConfig: (id) => guarded(() => onlineApi.adminEnableAiConfig(id)),
    disableAiConfig: (id) => guarded(() => onlineApi.adminDisableAiConfig(id)),
    getAiSettings: () => guarded(() => onlineApi.adminGetAiSettings()),
    saveAiSettings: (input) => guarded(() => onlineApi.adminSaveAiSettings(input)),
    testAiConfig: (input) => guarded(() => onlineApi.adminTestAiConfig(input)),
    listAiModels: (input) => guarded(() => onlineApi.adminListAiModels(input)),
    refreshAiCatalog: () => guarded(() => onlineApi.adminRefreshAiCatalog()),
    saveAiCatalogAutoRefresh: (input) => guarded(() => onlineApi.adminSaveAiCatalogAutoRefresh(input)),
    getRegistrationPolicy: () => guarded(() => onlineApi.adminGetRegistrationPolicy()),
    saveRegistrationPolicy: (input) =>
      guarded(() => onlineApi.adminSaveRegistrationPolicy(input)),
    getMailConfig: () => guarded(() => onlineApi.adminGetMailConfig()),
    saveMailConfig: (input) => guarded(() => onlineApi.adminSaveMailConfig(input)),
    testMailConfig: (to) => guarded(() => onlineApi.adminTestMailConfig(to)),
    listInviteLinks: (query) => guarded(() => onlineApi.adminListInviteLinks(query)),
    createInviteLink: (input) => guarded(() => onlineApi.adminCreateInviteLink(input)),
    revokeInviteLink: (id) => guarded(() => onlineApi.adminRevokeInviteLink(id)),
    listInviteLinkUsers: (id, query) =>
      guarded(() => onlineApi.adminListInviteLinkUsers(id, query)),
  },
  share: {
    getPublicPlan: (token: string) =>
      guarded<OnlinePublicPlanDTO | null>(() => onlineApi.getPublicPlan(token)),
    setSharePassword: (password: string | undefined) => setSharePassword(password),
    listShareLinks: (planId: string) => guarded(() => onlineApi.listShareLinks(planId)),
    createShareLink: (planId, options) =>
      guarded(() => onlineApi.createShareLink(planId, options)),
    revokeShareLink: (planId, linkId) =>
      guarded(() => onlineApi.revokeShareLink(planId, linkId)),
  },
  ai: {
    getMyAiConfigs: () => guarded(() => onlineApi.getMyAiConfigs()),
    createMyAiConfig: (input) => guarded(() => onlineApi.createMyAiConfig(input)),
    updateMyAiConfig: (id, input) => guarded(() => onlineApi.updateMyAiConfig(id, input)),
    deleteMyAiConfig: (id) => guarded(() => onlineApi.deleteMyAiConfig(id)),
    enableMyAiConfig: (id) => guarded(() => onlineApi.enableMyAiConfig(id)),
    disableMyAiConfig: (id) => guarded(() => onlineApi.disableMyAiConfig(id)),
    testMyAiConfig: (input) => guarded(() => onlineApi.testMyAiConfig(input)),
    listMyAiModels: (input) => guarded(() => onlineApi.listMyAiModels(input)),
    getAiCatalog: () => guarded(() => onlineApi.getAiCatalog()),
    getChannels: (planId: string) => guarded(() => getAiChannels(planId)),
    getGenerationOptions: (planId: string) =>
      guarded(() => onlineApi.getAiGenerationOptions(planId)),
    getActiveGeneration: (planId: string) =>
      guarded(() => onlineApi.getAiGenerationActive(planId)),
    startGeneration: (planId, input) =>
      guarded(() => onlineApi.startAiGeneration(planId, input)),
    getGeneration: (jobId: string) => guarded(() => onlineApi.getAiGeneration(jobId)),
    cancelGeneration: (jobId: string) => guarded(() => onlineApi.cancelAiGeneration(jobId)),
  },
  mcp: {
    getMcpAccess: () => guarded(() => onlineApi.getMcpAccess()),
    rotateMcpToken: () => guarded(() => onlineApi.rotateMcpToken()),
    revokeMcpToken: () => guarded(() => onlineApi.revokeMcpToken()),
    adminGetConfig: () => guarded(() => onlineApi.adminGetMcpConfig()),
    adminSaveConfig: (input) => guarded(() => onlineApi.adminSaveMcpConfig(input)),
  },
  account: {
    getStatus: () => guarded(() => onlineApi.getAccountDeletionStatus()),
    request: () => guarded(() => onlineApi.requestAccountDeletion()),
    cancel: () => guarded(() => onlineApi.cancelAccountDeletion()),
  },
  clientDownload: webClientDownloadService,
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
