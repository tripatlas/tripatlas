/**
 * 本地与双端设备冒烟共用的 DOM 选择器。
 *
 * 选择器必须与 `packages/ui/src/local/` 中的真实 `data-testid` / aria-label /
 * class 保持一致；脚本测试会校验这些选择器被冒烟脚本实际使用。
 */
export const SMOKE_SELECTORS = {
  planTitle: '.ta-plan-title',
  backupPreview: 'textarea[aria-label="备份内容预览"]',
  restoreInput: 'textarea[aria-label="恢复备份内容"]',
  settingsSyncEntry: '[data-testid="settings-sync-entry"]',
  syncCenter: '[data-testid="sync-center"]',
  syncCenterBack: '[data-testid="sync-center-back"]',
  syncConnectForm: '[data-testid="sync-connect-form"]',
  syncLoginForm: '[data-testid="sync-login-form"]',
  syncSignout: '[data-testid="sync-signout"]',
  syncBindBegin: '[data-testid="sync-bind-begin"]',
  syncBindPreviewToken: '[data-testid="sync-bind-preview-token"]',
  syncRebindWarning: '[data-testid="sync-rebind-warning"]',
  syncBindConfirm: '[data-testid="sync-bind-confirm"]',
  syncBindResult: '[data-testid="sync-bind-result"]',
  syncBindCancel: '[data-testid="sync-bind-cancel"]',
  syncStatusSummary: '[data-testid="sync-status-summary"]',
  syncNow: '[data-testid="sync-now"]',
  syncOpenConflicts: '[data-testid="sync-open-conflicts"]',
  syncPassResult: '[data-testid="sync-pass-result"]',
  syncError: '[data-testid="sync-error"]',
  syncUnbindStart: '[data-testid="sync-unbind-start"]',
  syncUnbindConfirm: '[data-testid="sync-unbind-confirm"]',
  syncUnbindResult: '[data-testid="sync-unbind-result"]',
  syncMaintenanceNotice: '[data-testid="sync-maintenance-notice"]',
  syncConflictsView: '[data-testid="sync-conflicts-view"]',
  syncConflictsBack: '[data-testid="sync-conflicts-back"]',
  syncConflictsEmpty: '[data-testid="sync-conflicts-empty"]',
  syncConflictsNotice: '[data-testid="sync-conflicts-notice"]',
  planSyncStatus: '[data-testid="plan-sync-status"]',
  conflictItem: '.ta-sync-conflict',
  conflictCandidate: '.ta-sync-candidate',
};
