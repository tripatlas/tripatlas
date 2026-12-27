export * from './appCapabilities.js';
export {
  OnlineAuthProvider,
  SessionProvider,
  useSession,
  createLocalAuthPort,
  LOCAL_OWNER_USER,
  OnlineAccountBannedError,
  isOnlineAccountBannedError,
  type AuthPort,
  type OnlinePlatformRole,
  type OnlineSession,
  type OnlineSignUpInput,
  type OnlineUser,
  type OnlineUserStatus,
  type SessionContextValue,
} from './session.js';
export { LoginPage } from './LoginPage.js';
export { JoinPage } from './JoinPage.js';
export * from './theme.js';
export { AppShell, type AppShellProps } from './components/AppShell.js';
export { OnlineApp, type OnlineAppProps } from './App.js';
export {
  createOnlineRoutes,
  createOnlineRouter,
  OnlineRouterProvider,
  type OnlineRouterOptions,
} from './AppRouter.js';
export { SharePage } from './pages/SharePage.js';
export {
  TripSurface,
  hasTripFilter,
  segmentsForFilter,
} from './components/TripSurface.js';
export type {
  TripFilterDetail,
  TripNodeDetail,
  TripRenderState,
  TripSurfaceProps,
} from './components/TripSurface.js';
export { MapView, positionMapPopup } from './components/MapView.js';
export type { MapViewProps, PopupPosition } from './components/MapView.js';
export { SketchMap, filterSketchPayload, sketchAnchorPoint } from './components/SketchMap.js';
export type { SketchMapFilter, SketchMapProps } from './components/SketchMap.js';
export * from './lib/mapAdapter.js';
export * from './lib/tripRender.js';
export * from './lib/publicDto.js';
export type { OnlinePublicPlanDTO } from './types/share.js';
export * from './types/domain.js';
export * from './types/drafts.js';
export * from './hooks/usePermissions.js';
export { NotFoundPage } from './NotFoundPage.js';
export { PlanFormPage } from './PlanFormPage.js';
export { PlanListPage } from './PlanListPage.js';
export { PlanProfilePage } from './PlanProfilePage.js';
export { PlanDetailPage, PlanWorkspaceLayout, setPlanActionsWidthForTests } from './pages/PlanDetailPage.js';
export { SyncConflictsPage } from './pages/SyncConflictsPage.js';
export {
  SyncConflictEntry,
  SyncConflictBadge,
  type SyncConflictBadgeProps,
  type SyncConflictEntryProps,
} from './components/SyncConflictEntry.js';
export {
  SyncChangeNotice,
  SYNC_CHANGE_NOTICE_AUTO_HIDE_MS,
} from './components/SyncChangeNotice.js';
export { DraftsTab } from './pages/DraftsTab.js';
export { ExpenseTab, type ExpenseTabProps } from './pages/ExpenseTab.js';
export { ItineraryTab, type ItineraryTabProps } from './pages/ItineraryTab.js';
export {
  ItineraryCanvas,
  tripWithAddedPlace,
  type ItineraryCanvasProps,
  type ItineraryApply,
} from './components/ItineraryCanvas.js';
export { AiDrawer, type AiDrawerProps } from './components/AiDrawer.js';
export { ImportPage } from './pages/ImportPage.js';
export { DraftWorkspacePage } from './pages/DraftWorkspacePage.js';
export { ArchivePreviewPage } from './pages/ArchivePreviewPage.js';
export { AdminPlanDetailPage } from './pages/AdminPlanDetailPage.js';
export { AccountPage } from './pages/AccountPage.js';
export { SettingsPage } from './pages/SettingsPage.js';
export { SyncPanel } from './pages/SyncPanel.js';
export { AdminPage } from './pages/AdminPage.js';
export { TemplatePage } from './pages/TemplatePage.js';
export { PlatformAiGeneratePanel, type PlatformAiGeneratePanelProps } from './components/PlatformAiGeneratePanel.js';
export * from './lib/emptyTrip.js';
export { ExpenseForm, type ExpenseFormProps } from './components/ExpenseForm.js';
export { PlatformDatePicker, type PlatformDatePickerProps } from './components/PlatformDatePicker.js';
export { ReceiptDialog, type ReceiptDialogProps } from './components/ReceiptDialog.js';
export {
  AddPlaceSheet,
  ADD_PLACE_PERIOD_OPTIONS,
  type AddPlaceInput,
  type AddPlacePeriod,
  type AddPlaceSheetProps,
} from './components/AddPlaceSheet.js';
export { PlaceDetailPanel, type PlaceDetailPanelProps } from './components/PlaceDetailPanel.js';
export { SegmentDetailPanel, type SegmentDetailPanelProps } from './components/SegmentDetailPanel.js';
export {
  segmentEditFields,
  segmentTransitDetail,
  toSegmentMovePatch,
  type SegmentEditField,
  type SegmentEditFieldKey,
} from './lib/segmentEditFields.js';
export {
  CoordinateStatus,
  CoordinatePinIcon,
  coordinateSourceLabel,
  coordinateStatusLabel,
  coordinateGeoStatusOf,
  readCoordinateSource,
  type CoordinateStatusProps,
  type CoordinateSource,
  type CoordinateGeoStatus,
} from './components/coords/CoordinateStatus.js';
export {
  CoordinatePickerDialog,
  type CoordinatePickerDialogProps,
  type CoordinatePickerTarget,
  type CoordinatePoint,
} from './components/coords/CoordinatePickerDialog.js';
export {
  CoordinateOverlay,
  COORD_OVERLAY_BUTTON_TESTID,
  type CoordinateOverlayProps,
  type CoordinateOverlayPlace,
  type CoordinateOverlaySegment,
} from './components/coords/CoordinateOverlay.js';
export {
  CoordinatePickBar,
  type CoordinatePickBarProps,
} from './components/coords/CoordinatePickBar.js';
export {
  useCoordinatePick,
  type CoordinatePickSession,
  type CoordinatePickController,
  type CoordinateSaveResult,
} from './components/coords/useCoordinatePick.js';
export {
  coordinateTargetFromPlace,
  coordinateTargetsFromTripData,
  resolveSpotCoordinateTarget,
  resolveSegmentCoordinateTarget,
  buildCoordinatePickTargets,
  type CoordinatePlaceLike,
  type CoordinatePickTargetInfo,
} from './components/coords/coordinateTargets.js';
export * from './hooks/useIsNarrowViewport.js';
export * from './hooks/useTabSlide.js';
export { SlidingTabList, type SlidingTabListProps } from './components/SlidingTabs.js';
export * from './lib/expenseShares.js';
export * from './lib/inlineEdit.js';
export * from './lib/placeEditFields.js';
export * from './hooks/useTripShell.js';
export * from './hooks/useItineraryEditing.js';
export * from './hooks/useLiveRecord.js';
export {
  RecordOverlay,
  RECORD_BUTTON_TESTID,
  RECORD_DAY_BUTTON_TESTID,
  RECORD_DAY_SPEND_TESTID,
  RECORD_PANEL_TESTID,
  RECORD_SPEND_TESTID,
  type RecordOverlayProps,
} from './components/RecordOverlay.js';
export { TeamTab, type TeamTabProps } from './pages/TeamTab.js';
export { SettlementPanel, type SettlementPanelProps } from './components/SettlementPanel.js';
export { Timeline, type TimelineProps } from './components/Timeline.js';
export { AdminAiSettings } from './components/AdminAiSettings.js';
export { AiConfigProfiles, type AiConfigProfilesAdapter } from './components/AiConfigProfiles.js';
export { AdminMcpSettings } from './components/AdminMcpSettings.js';
export { AdminAccessSettings } from './components/AdminAccessSettings.js';
export { McpConnectionPanel, type McpConnectionPanelProps } from './components/McpConnectionPanel.js';
export { McpPromptBlock, type McpPromptBlockProps } from './components/McpPromptBlock.js';
export { InviteAcceptPage } from './InviteAcceptPage.js';
export { McpAccessCard } from './components/McpAccessCard.js';
export * from './components/AiConfigFields.js';
export * from './types/ai.js';
export * from './lib/date.js';
export * from './lib/format.js';
export * from './lib/capabilities.js';
export * from './lib/aiAccess.js';
export * from './lib/clipboard.js';
export {
  createBackHandlerController,
  getBackHandlerPort,
  getHostPort,
  resolveShareUrl,
  setHostPort,
  type BackHandlerController,
  type BackHandlerControllerOptions,
  type BackHandlerPort,
  type BackRouteResolver,
  type OverlayHistoryPort,
  type UiHostPort,
} from './host.js';
export * from './lib/planUiStore.js';
export * from './lib/navigation.js';
export * from './lib/navigationGuard.js';
export * from './lib/planAccess.js';
export * from './lib/shareCopy.js';
export * from './lib/draftBadge.js';
export * from './lib/workspaceContext.js';
export { useManualPlanSync } from './hooks/useManualPlanSync.js';
export { RouteLeaveGuard } from './components/RouteLeaveGuard.js';
export { BackDialog, BackDrawer, BackMenu, BackPopover, useBackOverlay } from './components/BackOverlays.js';
export { FocusShell, usePlanShellDocument, usePlanBottomNavHeight } from './components/PlanShell.js';
export { RouteStackRecorder } from './components/RouteStackRecorder.js';
export { TaskReturnBar } from './components/TaskReturnBar.js';
export * from './hooks/useAsyncData.js';
export * from './hooks/useMcpAccess.js';
export { EmptyState } from './components/EmptyState.js';
export { Icon } from './components/Icon.js';
export type { IconName } from './components/Icon.js';
export { BrandMark, type BrandMarkProps } from './components/BrandMark.js';
export { AppHandoffPrompt } from './components/AppHandoffPrompt.js';
export {
  OnlineApiError,
  OnlineServicesProvider,
  useOnlineServices,
  type AppHandoffServices,
  type AppHandoffView,
  type OnlineAccountDeletionBlocker,
  type OnlineAccountDeletionServices,
  type OnlineAccountDeletionStatus,
  type ClientDownloadServices,
  type ClientDownloadView,
  type OnlineAdminBreakGlassGrant,
  type OnlineAdminPlanContent,
  type OnlineAdminPlanDetail,
  type OnlineAdminPlanFlag,
  type OnlineAdminQuery,
  type OnlineCreateShareLinkOptions,
  type OnlineCreatedPlan,
  type OnlineCreateInviteLinkInput,
  type OnlineCreatedInviteLink,
  type OnlineEmailCodeSendResult,
  type OnlineInviteLinkStatus,
  type OnlineInviteLinkUserView,
  type OnlineInviteLinkView,
  type OnlineItineraryBundle,
  type OnlineKeyValueStorage,
  type OnlineMailConfigInput,
  type OnlineMailConfigView,
  type OnlineMailSecureMode,
  type OnlineMember,
  type OnlinePagedResult,
  type OnlineDeletedPlanSummary,
  type OnlinePlanDetail,
  type OnlinePlanForm,
  type OnlinePlanSummary,
  type OnlinePlanSyncBaseline,
  type OnlinePlanUpdateOptions,
  type OnlinePublicInviteLinkInfo,
  type OnlinePublicInviteLinkStatus,
  type OnlinePublicRegistrationPolicy,
  type OnlineRegistrationMode,
  type OnlineRegistrationPolicyView,
  type OnlineSaveItineraryVersionInput,
  type OnlineServices,
  type OnlineSyncConflict,
  type OnlineSyncConflictCandidate,
  type OnlineSyncConflictResolution,
  type OnlineAdminPageQuery,
} from './services.js';
export type {
  ExpenseQuery,
  ExpenseSummaryGroup,
  MyExpenseResponse,
  Receipt,
  SettlementResponse,
} from './types/expenses.js';
