/**
 * 本地与双端设备冒烟共用的 DOM 选择器。
 *
 * 选择器必须与 `packages/ui/src/online/` 共享 UI 中真实的 `data-testid` /
 * aria-label / class 保持一致；脚本测试会校验这些选择器被冒烟脚本实际使用。
 */
export const SMOKE_SELECTORS = {
  // 计划列表与计划资料
  planTitle: '.ta-plancard__title',
  pageTitle: '.ta-pagehead__title',
  tabbar: '.ta-tabbar',
  createPlan: '[data-testid="create-plan-button"]',
  wizardTitle: '[data-testid="wizard-title"]',
  wizardSubmit: '[data-testid="wizard-submit"]',
  profileTitle: '[data-testid="profile-title"]',
  profileSave: '[data-testid="profile-save"]',
  profileSkip: '[data-testid="profile-skip"]',
  planMore: '[data-testid="plan-more"]',
  planEditProfile: '[data-testid="plan-edit-profile"]',
  openItinerary: '[data-testid="open-itinerary"]',
  // 生成行程页（宿主剪贴板端口）
  generateModeTemplate: '[data-testid="generate-mode-template"]',
  promptText: '[data-testid="prompt-text"]',
  copyPrompt: '[data-testid="copy-prompt"]',
  // 设置页：备份导出/恢复与同步中心
  settingsPage: '[data-testid="settings-page"]',
  backupExport: '[data-testid="backup-export"]',
  backupRestore: '[data-testid="backup-restore"]',
  restoreInput: '[data-testid="backup-restore-input"]',
  backupNotice: '[data-testid="backup-notice"]',
  backupError: '[data-testid="backup-error"]',
  syncPanel: '[data-testid="sync-panel"]',
  syncConnectForm: '[data-testid="sync-connect-form"]',
  syncServerUrl: '[data-testid="sync-server-url"]',
  syncConnectSubmit: '[data-testid="sync-connect-submit"]',
  syncLoginForm: '[data-testid="sync-signin-form"]',
  syncEmail: '[data-testid="sync-email"]',
  syncPassword: '[data-testid="sync-password"]',
  syncSigninSubmit: '[data-testid="sync-signin-submit"]',
  syncBindBegin: '[data-testid="sync-bind-begin"]',
  syncBindPreview: '[data-testid="sync-bind-preview"]',
  syncBindPreviewStats: '[data-testid="sync-bind-preview-stats"]',
  syncBindConfirm: '[data-testid="sync-bind-confirm"]',
  syncBindResult: '[data-testid="sync-bind-result"]',
  syncConnectionSummary: '[data-testid="sync-connection-summary"]',
  syncNow: '[data-testid="sync-now"]',
  syncPassResult: '[data-testid="sync-pass-result"]',
  syncError: '[data-testid="sync-error"]',
  syncNotice: '[data-testid="sync-notice"]',
  syncUnbind: '[data-testid="sync-unbind"]',
  syncUnbindConfirm: '[data-testid="sync-unbind-confirm"]',
  syncDevices: '[data-testid="sync-devices"]',
  syncRemoveLocal: '[data-testid="sync-remove-local"]',
  syncRemoveLocalConfirm: '[data-testid="sync-remove-local-confirm"]',
  // 同步冲突页
  syncConflictsPage: '[data-testid="sync-conflicts-page"]',
  syncConflictsRefresh: '[data-testid="sync-conflicts-refresh"]',
  syncConflictsError: '[data-testid="sync-conflicts-error"]',
  syncConflictsEmpty: '[data-testid="sync-conflicts-empty"]',
  conflictItem: '.MuiPaper-root[data-testid^="sync-conflict-"]',
  conflictCandidate: '[data-testid^="sync-conflict-candidate-"]',
  syncConflictUnresolvable: '[data-testid="sync-conflict-unresolvable"]',
};
