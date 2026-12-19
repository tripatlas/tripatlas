/**
 * 本地/移动壳同步界面的纯视图模型（不依赖 React / MUI / 浏览器）。
 *
 * 把 SyncPort 返回的只读视图整理成稳定的中文标签与提示，供本地壳渲染；
 * 错误文案统一来自 `errorCopy.ts`，绑定、退出、解绑、重绑确认文案来自 `userCopy.ts`。
 */
import type {
  SyncBindPreviewView,
  SyncConnectionPhase,
  SyncConnectionView,
  SyncPassResultView,
  SyncRuntimeView,
  SyncStatusView,
  SyncUnbindResultView,
} from '../ports/syncPort.js';
import { describeSyncError, describeSyncErrorFromUnknown } from './errorCopy.js';
import {
  SYNC_BIND_CONFIRM_CANCEL_NOTE,
  SYNC_DEVICE_REVOKED_NOTE,
  SYNC_LOGIN_NOTE,
  SYNC_LOGOUT_NOTE,
  SYNC_REBIND_OTHER_ACCOUNT_WARNING,
  SYNC_SWITCH_ACCOUNT_NOTE,
  buildSyncBindConfirmationCopy,
  formatSyncByteSize,
} from './userCopy.js';

export function localSyncPhaseLabel(phase: SyncConnectionPhase): string {
  switch (phase) {
    case 'disconnected': return '未连接同步服务器';
    case 'connected_signed_out': return '已连接，尚未登录';
    case 'connected_signed_in': return '已登录';
    case 'connected_paused': return '登录状态已暂停';
  }
}

export function localSyncRuntimeLabel(state: SyncRuntimeView['state']): string {
  switch (state) {
    case 'idle': return '空闲';
    case 'syncing': return '正在同步';
    case 'backoff': return '等待重试（不会自动重试）';
    case 'needs_relogin': return '需要重新登录';
    case 'blocked': return '同步已阻止';
    case 'repairing': return '需要重新预览合并';
    case 'unbound': return '尚未绑定';
  }
}

export function localSyncDeviceStateLabel(state: 'active' | 'revoked' | 'missing'): string {
  switch (state) {
    case 'active': return '有效';
    case 'revoked': return '已撤销';
    case 'missing': return '缺失';
    default: return state;
  }
}

export interface LocalSyncConnectionView {
  readonly phaseLabel: string;
  readonly serverText: string;
  readonly accountText: string;
  readonly deviceText: string;
  readonly protocolText: string;
  readonly compatible: boolean;
  readonly requiresRelogin: boolean;
  readonly failureText: string | null;
  readonly note: string | null;
}

/** 连接与登录状态文案；登录本身不上传、下载或开启同步。 */
export function buildLocalSyncConnectionView(view: SyncConnectionView): LocalSyncConnectionView {
  const copy = view.failure ? describeSyncError(view.failure.code) : null;
  let note: string | null = null;
  if (view.phase === 'connected_signed_out') note = SYNC_LOGIN_NOTE;
  else if (view.requiresRelogin) {
    note =
      view.failure?.code === 'DEVICE_REVOKED'
        ? SYNC_DEVICE_REVOKED_NOTE
        : SYNC_LOGOUT_NOTE;
  } else if (view.phase === 'connected_signed_in') note = SYNC_LOGOUT_NOTE;
  else if (view.phase === 'connected_paused') note = SYNC_SWITCH_ACCOUNT_NOTE;

  return {
    phaseLabel: localSyncPhaseLabel(view.phase),
    serverText: view.serverUrl ?? '未连接',
    accountText: view.account
      ? `${view.account.displayName || '账号'}（${view.account.email || view.account.accountId}）`
      : '未登录',
    deviceText: view.deviceCredential
      ? `${view.deviceCredential.label} · ${localSyncDeviceStateLabel(view.deviceCredential.state)}`
      : '无设备凭证',
    protocolText:
      view.protocolVersion === null
        ? '尚未协商'
        : `协议 v${view.protocolVersion} · 合并规则 v${view.mergeRulesVersion ?? '?'} · 最低客户端 ${view.minClientVersion ?? '?'}`,
    compatible: view.clientCompatible,
    requiresRelogin: view.requiresRelogin,
    failureText: copy ? `${copy.title}：${copy.message}` : null,
    note,
  };
}

export interface LocalSyncStatusView {
  readonly bindingLabel: string;
  readonly runtimeLabel: string;
  readonly pendingText: string;
  readonly conflictText: string;
  readonly cursorText: string;
  readonly libraryText: string;
  readonly readOnlyNotice: string | null;
  readonly failureText: string | null;
  readonly lastErrorText: string | null;
}

/** 绑定与同步状态概览；维护窗口只读时给出明确提示。 */
export function buildLocalSyncStatusView(status: SyncStatusView): LocalSyncStatusView {
  const bound = status.binding === 'bound';
  const copy = status.failure ? describeSyncError(status.failure.code) : null;
  const readOnlyNotice = status.maintenance.active
    ? `本地工作空间正在维护${status.maintenance.reason ? `（${status.maintenance.reason}）` : ''}：当前只读，备份、恢复或清空完成后再同步。`
    : status.readOnly
      ? '当前同步状态为只读：本地数据仍保留，请先处理同步提示。'
      : null;
  const runtimeCode = status.runtime?.lastErrorCode ?? null;
  const lastErrorCopy = runtimeCode && runtimeCode !== 'DEVICE_REVOKED' ? describeSyncError(runtimeCode) : null;
  return {
    bindingLabel: bound ? '已绑定账号计划库' : '未绑定（独立本地空间）',
    runtimeLabel: status.runtime ? localSyncRuntimeLabel(status.runtime.state) : '无同步运行状态',
    pendingText: `待发送修改 ${status.pendingCount} 条`,
    conflictText: `未解决冲突 ${status.openConflictCount} 个`,
    cursorText: `同步进度 ${status.cursorLibrarySeq}`,
    libraryText: status.libraryId
      ? `计划库 ${status.libraryId}${status.epoch !== null ? ` · 第 ${status.epoch} 代` : ''}`
      : '尚无账号计划库',
    readOnlyNotice,
    failureText: copy ? `${copy.title}：${copy.message}（${copy.action}）` : null,
    lastErrorText:
      lastErrorCopy && status.runtime && status.runtime.state !== 'idle' && status.runtime.state !== 'unbound'
        ? `上次同步错误：${lastErrorCopy.title} — ${lastErrorCopy.message}`
        : null,
  };
}

export interface LocalSyncBindPreviewSummary {
  readonly title: string;
  readonly tokenText: string;
  readonly previewHash: string;
  readonly manifestHash: string;
  readonly statsText: string;
  readonly quotaText: string;
  readonly uploadText: string;
  readonly expiresAt: string;
  readonly confirmationTitle: string;
  readonly confirmationPoints: readonly string[];
  readonly cancelNote: string;
}

/** 绑定预览必须展示预览令牌、配额、合并统计、预计上传与确认要点。 */
export function buildLocalSyncBindPreviewSummary(preview: SyncBindPreviewView): LocalSyncBindPreviewSummary {
  const confirmation = buildSyncBindConfirmationCopy({
    estimatedBytes: preview.estimatedUploadBytes,
    quotaBytes: preview.quota.maxStorageBytes,
  });
  return {
    title: `绑定预览 · 本地 ${preview.localPlanCount} 个计划`,
    tokenText: preview.previewToken,
    previewHash: preview.previewHash,
    manifestHash: preview.manifestHash,
    statsText: [
      `本地计划 ${preview.stats.localPlans}`,
      `远端独有 ${preview.stats.remoteOnlyPlans}`,
      `本地独有 ${preview.stats.localOnlyPlans}`,
      `相同 ID ${preview.stats.sameIdPlans}`,
      `基线操作 ${preview.stats.baselineOps}`,
      `一致寄存器 ${preview.stats.equalRegisters}`,
      `本地独有寄存器 ${preview.stats.localOnlyRegisters}`,
      `并发寄存器 ${preview.stats.concurrentRegisters}`,
      `可能引入冲突 ${preview.conflictsIntroduced}`,
    ].join(' · '),
    quotaText: `存储配额 ${formatSyncByteSize(preview.quota.maxStorageBytes)} · 最多 ${preview.quota.maxBlobs} 个 blob`,
    uploadText: `预计上传 ${formatSyncByteSize(preview.estimatedUploadBytes)} · 暂存 blob ${preview.stagedBlobCount} 个`,
    expiresAt: preview.expiresAt,
    confirmationTitle: confirmation.title,
    confirmationPoints: confirmation.points.map((point) => point.text),
    cancelNote: SYNC_BIND_CONFIRM_CANCEL_NOTE,
  };
}

export function localSyncRebindOtherAccountWarning(rebindOtherAccount: boolean): string | null {
  return rebindOtherAccount ? SYNC_REBIND_OTHER_ACCOUNT_WARNING : null;
}

export interface LocalSyncPassSummary {
  readonly outcomeLabel: string;
  readonly detailText: string;
  readonly degradedText: string | null;
  readonly failureText: string | null;
}

/** 一次手动/触发同步的结果摘要；降级与失败都保留本地数据与发件箱。 */
export function buildLocalSyncPassSummary(result: SyncPassResultView): LocalSyncPassSummary {
  const failureCopy = result.failure ? describeSyncError(result.failure.code) : null;
  return {
    outcomeLabel: result.outcome,
    detailText: `推送 ${result.pushedOps} 条 · 确认 ${result.acceptedAcks} 条 · 拉取 ${result.pulledOps} 条 · 本地进度 ${result.cursorLibrarySeq}`,
    degradedText:
      result.degraded === true
        ? `服务端拒绝了自动重新绑定预览，已保留待发送修改：${result.degradedReason ?? '需要重新预览合并'}`
        : null,
    failureText: failureCopy ? `${failureCopy.title}：${failureCopy.message}` : null,
  };
}

export interface LocalSyncUnbindSummary {
  readonly modeLabel: string;
  readonly clearedText: string;
  readonly retainedText: string;
  readonly note: string | null;
}

/** 解绑结果：在线/离线模式与未发送操作去向。 */
export function buildLocalSyncUnbindSummary(result: SyncUnbindResultView): LocalSyncUnbindSummary {
  if (result.mode === 'offline_clear_pending') {
    return {
      modeLabel: '离线解除绑定未执行',
      clearedText: `仍有 ${result.clearedPendingOps} 条未发送修改保留在本机，绑定关系、游标与同步元数据均未清除`,
      retainedText: '本地业务数据与远端账号计划库均已保留',
      note: result.note,
    };
  }
  return {
    modeLabel: '在线解除绑定',
    clearedText: `已清理 ${result.clearedPendingOps} 条待发送修改、游标、快照、冲突与绑定关系`,
    retainedText: '本地业务数据与远端账号计划库均已保留',
    note: result.note,
  };
}

export function describeLocalSyncError(error: unknown): string {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null;
  if (code === 'ACCOUNT_SWITCH_BLOCKED') {
    const message =
      error instanceof Error
        ? error.message
        : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : String(error);
    return `${message}。${SYNC_SWITCH_ACCOUNT_NOTE}`;
  }
  return describeSyncErrorFromUnknown(error);
}
