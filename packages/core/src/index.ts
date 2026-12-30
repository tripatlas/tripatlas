export { encodeBase64, decodeBase64 } from './base64.js';
export {
  WORKSPACE_BACKUP_TABLE_NAMES,
  validateWorkspaceBackupTables,
} from './backupSchema.js';
export { AppError, workspaceCommittedPending, type AppErrorCode } from './errors.js';
export type { ActorContext, PlatformRole } from './context.js';
export {
  createCapabilityProfile,
  hasFeature,
  withServerCapabilities,
  type AppFeature,
  type AppMode,
  type CapabilityOptions,
  type CapabilityProfile,
  type CapabilityAccount,
  type CapabilityPlanGrant,
  type ServerCapabilityManifest,
} from './capabilities.js';
export * from './clientDownload.js';
export * from './appUpdate.js';
export type {
  AppUpdateAppInfo,
  AppUpdateProbeResult,
  AppUpdateDownloadResult,
  AppUpdatePort,
} from './ports/appUpdate.js';
export type { Clock, IdGenerator } from './ports/clock.js';
export type { ProbeRecord, ProbeStore } from './ports/probe.js';
export type { AiHttpRequest, AiHttpResponse, AiTransport } from './ports/ai.js';
export type { PlatformAdapter, PlatformFile, SecretStore } from './ports/platform.js';
export {
  MAX_ATTACHMENT_BYTES,
  withAttachmentFileLock,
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
  WorkspaceResetPort,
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
  LocalSyncRuntimeSnapshot,
  LocalSyncStatus,
  LocalSyncReadModel,
  LocalSyncReadModelPort,
} from './ports/sync.js';
export {
  SyncTransportError,
  type SyncBinaryBody,
  type SyncAuthMode,
  type SyncTransportRequest,
  type SyncTransportResponse,
  type SyncTransportErrorOptions,
  type SyncBlobDownloadResult,
  type SyncTransport,
} from './ports/syncTransport.js';
export type {
  SyncCredentialScope,
  SyncDeviceCredentialState,
  SyncDeviceCredentialRecord,
  SyncSessionRecord,
  SyncCredentialStore,
} from './ports/syncCredentials.js';
export type {
  SyncVersionIssueView,
  SyncConnectionPhase,
  SyncConnectionAccountView,
  SyncConnectionDeviceView,
  SyncConnectionFailureView,
  SyncConnectionView,
  SyncRuntimeView,
  SyncStatusFailureView,
  SyncStatusView,
  SyncBindPreviewStatsView,
  SyncBindConfirmationView,
  SyncBindPreviewView,
  SyncBindResultView,
  SyncPassOutcome,
  SyncPassFailureView,
  SyncPassResultView,
  SyncDeviceView,
  SyncResolveResultView,
  SyncUnbindResultView,
  SyncChangeEvent,
  SyncNowReason,
  SyncResolveConflictInput,
  SyncPort,
} from './ports/syncPort.js';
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
  planOperatorCanActOnExpense,
  isPlanOperatorReadOnly,
  type PlanOperatorAction,
  type PlanOperatorExpenseAction,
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
export { validateTripShape } from './services/itineraryRules.js';
export { fingerprintTripData } from './contract/index.js';
export type { MemberService, AddMemberInput, UpdateMemberInput } from './services/memberService.js';
export {
  MEMBER_DISPLAY_NAME_MAX_LENGTH,
  normalizeMemberDisplayName,
  normalizeMemberContact,
  canViewMemberContact,
  buildMemberDirectoryView,
  type AssignableMemberRole,
  type MemberDirectoryView,
  type MemberDirectoryViewInput,
} from './services/memberRules.js';
export {
  buildItineraryVersionSummary,
  type ItineraryVersionSummaryInput,
  type ItineraryVersionSummaryWire,
} from './services/itineraryVersionRules.js';
export {
  buildPublicPlanDTO,
  type BuildPublicPlanDTOInput,
  type PublicPlanDTO,
  type PublicStay,
} from './services/publicPlanDto.js';
export type { ItineraryService } from './services/itineraryService.js';
export {
  validateExpenseBaseFields,
  type ExpenseService,
  type ExpenseQuery,
  type ExpenseSettlementView,
  type ExpenseSummaryView,
  type ExpenseSummaryGroup,
} from './services/expenseService.js';
export { createDraftService, type DraftService } from './services/draftService.js';
export {
  addDaysToIsoDate,
  computeDraftPlanSync,
  describeDraftPlanSync,
  planDayCount,
  planDaysFromRange,
  type DraftPlanSync,
  type DraftPlanSyncResult,
  type PlanDaySyncInput,
  type PlanDaySyncPatch,
} from './services/draftPlanSync.js';
export type {
  DraftGeometryCandidate,
  DraftGeometryInput,
  DraftGeometryOutcome,
  DraftGeometryPlaceResult,
  DraftGeometryReport,
  DraftGeometryResult,
} from './contracts/drafts.js';
export {
  DRAFT_TTL_DAYS,
  DRAFT_STATUSES,
  DRAFT_SOURCE_CHANNELS,
  buildDraftConflict,
  isDraftExpired,
  isDraftReviewIssue,
  draftReviewIssues,
  countDraftReviewIssues,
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
  extractOpenAiSseText,
  flattenAiPrompt,
  type AiProtocolConfig,
  type AiProtocolRequest,
  type AiGenerateRequestOptions,
  type ExtractedAiProviderText,
  type AiProviderUsage,
  type AiPromptMessage,
  type AiLayeredPrompt,
  type AiPromptInput,
} from './services/aiProtocol.js';
export { aiReasoningDefaultLabel } from './services/aiReasoningDefaults.js';
export {
  aiReasoningEffortLabel,
  normalizeAiReasoningEffort,
  resolveAiReasoningCapability,
  type AiReasoningCapability,
  type AiReasoningCapabilityInput,
  type AiReasoningCapabilityState,
  type AiReasoningEffortOption,
} from './services/aiReasoning.js';
export {
  createAiCatalog,
  getBundledAiCatalog,
  lookupAiCatalogModel,
  type AiCatalog,
  type AiCatalogLookupResult,
} from './services/aiCatalog.js';
export {
  AI_CATALOG_SOURCE_URL,
  buildAiCatalogPayload,
  buildAiCatalogSnapshot,
  type AiCatalogSnapshot,
  type AiCatalogSnapshotModel,
  type AiCatalogSnapshotProvider,
} from './services/aiCatalogSource.js';
export {
  getAiProviderTransportMetadata,
  resolveAiProviderTransportMetadata,
  type AiCatalogModelCatalogRule,
  type AiCatalogModelSurface,
  type AiCatalogSessionHeaderRule,
  type AiProviderTransportMetadata,
} from './services/aiProviderMetadata.js';
export {
  AI_MAX_TOKENS_LIMIT,
  AI_MAX_TOKENS_MIN,
  AI_REASONING_RESERVES,
  AI_REASONING_RESERVE_DEFAULT,
  AI_TIMEOUT_SECONDS_LIMIT,
  AI_TIMEOUT_SECONDS_MIN,
  DEFAULT_AI_GENERATION_PARAMS,
  aiReasoningReserve,
  isAiMaxTokensMode,
  isAiReasoningEffort,
  isAiTimeoutMode,
  normalizeAiGenerationParams,
  resolveAiGenerationLimits,
  type ResolvedAiGenerationLimits,
} from './services/aiLimits.js';
export type {
  WorkspaceService,
  TemplateService,
  DataService,
  ImportIntoPlanOptions,
  ImportIntoPlanResult,
  MaintenancePort,
} from './services/workspaceAdminServices.js';
export type { AppServices } from './services/appServices.js';

export {
  SYNC_API_PREFIX,
  SYNC_ENDPOINTS,
  SYNC_DEFAULTS,
} from './sync/endpoints.js';
export {
  classifySyncFailure,
  type SyncFailureAction,
  type SyncFailureClassificationInput,
  type SyncFailureClassification,
} from './sync/failurePolicy.js';
export {
  computeSyncBackoff,
  SYNC_BACKOFF_BASE_MS,
  SYNC_BACKOFF_FACTOR,
  SYNC_BACKOFF_CAP_MS,
  SYNC_BACKOFF_JITTER_RATIO,
  SYNC_RETRY_AFTER_MIN_MS,
  SYNC_RETRY_AFTER_MAX_MS,
  type SyncBackoffInput,
  type SyncBackoffResult,
} from './sync/backoff.js';

export * from './trip-domain.js';
export type {
  GeocodeQuery,
  GeocodeCandidate,
  GeocodeResolveOptions,
  PlaceGeocoderPort,
} from './ports/geocoder.js';
