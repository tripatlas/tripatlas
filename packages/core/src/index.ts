export { encodeBase64, decodeBase64 } from './base64.js';
export { AppError, type AppErrorCode } from './errors.js';
export type { ActorContext, PlatformRole } from './context.js';
export {
  createCapabilityProfile,
  hasFeature,
  type AppFeature,
  type AppMode,
  type CapabilityProfile,
} from './capabilities.js';
export type { Clock, IdGenerator } from './ports/clock.js';
export type { ProbeRecord, ProbeStore } from './ports/probe.js';
export type { AiHttpRequest, AiHttpResponse, AiTransport } from './ports/ai.js';
export type { PlatformAdapter, PlatformFile, SecretStore } from './ports/platform.js';
export {
  MAX_ATTACHMENT_BYTES,
  type AttachmentFileStore,
} from './ports/attachments.js';
export type {
  AiProbeResult,
  CheckResult,
  ContractReport,
  DiagnosticsPort,
  DriverDiagnostics,
} from './diagnostics.js';
export * from './domain/types.js';
export type {
  WorkspaceStore,
  PlanRepository,
  MemberRepository,
  ItineraryRepository,
  ExpenseRepository,
  DraftRepository,
  TemplateRepository,
  AiRepository,
  AttachmentRepository,
  MetaRepository,
} from './ports/workspace.js';
export type {
  LocalSyncBindingSnapshot,
  LocalSyncMaintenanceSnapshot,
  LocalSyncCursorSnapshot,
  LocalSyncConflictCandidate,
  LocalSyncConflictSummary,
  LocalSyncPlanSummary,
  LocalSyncStatus,
  LocalSyncReadModel,
  LocalSyncReadModelPort,
} from './ports/sync.js';
export { createProbeService, type ProbeService, type ProbeServiceDeps } from './services/probe.js';
export { createWorkspaceApp, type WorkspaceApp, type WorkspaceAppDeps } from './services/workspaceApp.js';
export {
  summarizePlanMetrics,
  type PlanSummaryMetricsInput,
  type PlanSummaryMetrics,
} from './services/planSummary.js';
export { normalizePlanForm, type PlanService } from './services/planService.js';
export {
  PLAN_OPERATOR_ACTIONS,
  PLAN_OPERATOR_READ_ACTIONS,
  loadWorkspaceOperatorBinding,
  resolvePlanOperator,
  resolvePlanOperatorForBinding,
  planOperatorCan,
  isPlanOperatorReadOnly,
  type PlanOperatorAction,
  type PlanOperatorAccess,
  type PlanOperatorBindingState,
  type PlanOperatorSource,
  type WorkspaceOperatorBinding,
  type OperatorBindingProvider,
} from './services/operatorContext.js';
export {
  isValidDateString,
  optionalTrimmed,
  planDaysFromDates,
  requireNonEmpty,
  requireNonNegativeNumber,
  requireSafeInteger,
  validateBudgetRange,
  validatePlanDateRange,
} from './services/validation.js';
export {
  prepareTripPayload,
  validateTripShape,
  type PrepareTripPayloadOptions,
  type PreparedTripPayload,
} from './services/itineraryRules.js';
export { fingerprintTripData } from './contract/index.js';
export type { MemberService, AddMemberInput, UpdateMemberInput } from './services/memberService.js';
export {
  MEMBER_DISPLAY_NAME_MAX_LENGTH,
  normalizeMemberDisplayName,
  normalizeMemberContact,
  type AssignableMemberRole,
} from './services/memberRules.js';
export type { ItineraryService } from './services/itineraryService.js';
export {
  validateExpenseBaseFields,
  type ExpenseService,
  type ExpenseQuery,
  type ExpenseSettlementView,
  type ExpenseSummaryView,
  type ExpenseSummaryGroup,
} from './services/expenseService.js';
export type { DraftService } from './services/draftService.js';
export {
  DRAFT_TTL_DAYS,
  DRAFT_STATUSES,
  DRAFT_SOURCE_CHANNELS,
  IMPORT_DRAFT_NOT_ADOPTABLE_CODE,
  buildDraftConflict,
  isDraftExpired,
  ledgerStrippedIssue,
  type DraftStatus,
  type DraftEffectiveStatus,
  type DraftSourceChannel,
  type DraftIssue,
  type DraftConflict,
} from './services/draftRules.js';
export type { AttachmentService } from './services/attachmentService.js';
export {
  cleanApiKey,
  isAiProtocol,
  keyHintOf,
  parseModel,
  parseProtocol,
} from './services/aiRules.js';
export type { AiService, AiTestInput } from './services/aiService.js';
export {
  buildAiGenerateRequest,
  extractAiProviderText,
  type AiProtocolConfig,
  type AiProtocolRequest,
  type AiGenerateRequestOptions,
  type ExtractedAiProviderText,
} from './services/aiProtocol.js';
export { renderAiTxt } from './services/aiTxt.js';
export type {
  WorkspaceService,
  TemplateService,
  DataService,
  ImportIntoPlanOptions,
  ImportIntoPlanResult,
  MaintenancePort,
} from './services/workspaceAdminServices.js';
export type { AppServices } from './services/appServices.js';

export * from './trip-domain.js';
