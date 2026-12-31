import { dismissPlanNotice, getPlanUiSnapshot, type WorkspaceNotice } from './planUiStore.js';
import type { ArchiveRestoreResult } from '@tripatlas/core/contracts/drafts';

export const VERSION_NOTICE_ID = 'version-change';

export const AUTO_ARCHIVE_RECOVERY = '当前行程会先自动存档，之后可在「存档 → 自动存档」中找回。';

export function restoreNotice(label: string, result: ArchiveRestoreResult, currentVersionId?: string | null): WorkspaceNotice {
  const restored = Boolean(result.auto_archive_id) || (currentVersionId !== undefined && currentVersionId !== result.version.id);
  if (!restored) return versionNotice('当前行程与该存档一致，无需恢复', 'info');
  const saved = result.auto_archive_id ? ' · 恢复前的当前行程已自动存档' : '';
  return versionNotice(`已恢复为存档「${label}」${saved}`, 'success');
}

export function applyNotice(autoArchiveId: string | null, identical: boolean): WorkspaceNotice {
  return versionNotice(identical ? '草稿与当前行程一致，无需更新' : autoArchiveId
    ? '已应用到当前行程 · 已自动存档应用前内容' : '已应用到当前行程', identical ? 'info' : 'success');
}

function versionNotice(text: string, tone: 'success' | 'info'): WorkspaceNotice {
  return {
    id: VERSION_NOTICE_ID,
    tone,
    text,
    autoHideMs: 3000,
    testId: 'itinerary-apply-notice',
    closeTestId: 'itinerary-apply-notice-close',
  };
}

/** 离开提示时只消费本次结果，不误删随后交接到行程页的结果。 */
export function dismissVersionNotice(userId: string, planId: string, notice: WorkspaceNotice): void {
  const snapshot = getPlanUiSnapshot();
  if (snapshot.identity === userId && snapshot.notices[`${userId}::${planId}`]?.includes(notice)) {
    dismissPlanNotice(userId, planId, notice.id);
  }
}
