import { dismissPlanNotice, getPlanUiSnapshot, pushPlanNotice, type WorkspaceNotice } from './planUiStore.js';

const VERSION_CHANGE_ID = 'version-change';

export function restoreNotice(label: string, autoArchiveId: string | null): WorkspaceNotice {
  if (!autoArchiveId) {
    return { id: 'archive-unchanged', versionChange: 'unchanged', tone: 'info', text: '当前行程与该存档一致，无需恢复', autoHideMs: 3000 };
  }
  return {
    id: VERSION_CHANGE_ID,
    versionChange: 'restore',
    tone: 'success',
    text: `已恢复为存档「${label}」· 恢复前的当前行程已自动存档`,
    autoHideMs: 0,
    undoAutoArchiveId: autoArchiveId,
    testId: 'itinerary-apply-notice',
    closeTestId: 'itinerary-apply-notice-close',
  };
}

export function applyNotice(autoArchiveId: string | null, identical: boolean): WorkspaceNotice {
  return {
    id: identical ? 'draft-unchanged' : VERSION_CHANGE_ID,
    versionChange: identical ? 'unchanged' : 'apply',
    tone: 'success',
    text: identical ? '草稿与当前行程一致，无需更新' : autoArchiveId
      ? '已应用到当前行程 · 已自动存档应用前内容' : '已应用到当前行程',
    autoHideMs: autoArchiveId ? 0 : 3000,
    undoAutoArchiveId: autoArchiveId,
    testId: 'itinerary-apply-notice',
    closeTestId: 'itinerary-apply-notice-close',
  };
}

export const RESTORE_UNDONE = '已撤销恢复，回到操作前的当前行程';

/** 迟到的撤销结果不能替换用户已关闭或已被新操作取代的提示。 */
export function finishVersionUndo(userId: string, planId: string, notice: WorkspaceNotice, result: 'panel' | 'workspace' | { error: string }): void {
  if (!getPlanUiSnapshot().notices[`${userId}::${planId}`]?.includes(notice)) return;
  if (result === 'panel') {
    dismissPlanNotice(userId, planId, notice.id);
    return;
  }
  pushPlanNotice(userId, planId, typeof result === 'object' ? {
    id: notice.id, versionChange: notice.versionChange, undoAutoArchiveId: notice.undoAutoArchiveId,
    tone: 'danger', text: result.error, autoHideMs: 0,
  } : {
    id: notice.id, versionChange: 'undone', tone: 'success', autoHideMs: 3000,
    text: notice.versionChange === 'restore' ? RESTORE_UNDONE : '已撤销应用，当前行程已恢复到应用前内容',
  });
}
