/**
 * 导入页的临时会话缓存（仅内存，不写浏览器存储）。
 * ---------------------------------------------------------------
 * 导入页建完草稿进入确认页时会清空本地表单；从确认页返回时用这份快照恢复
 * 粘贴内容、文件名与逐条处理选择，避免用户回到一个空白导入页。
 */
import type { AutoFixActionId } from '@tripatlas/core/parser';

/** 一次导入表单的快照。 */
export interface ImportSessionSnapshot {
  text: string;
  fileName: string;
  decisions: Record<string, AutoFixActionId>;
  savedAt: number;
}

const TTL_MS = 30 * 60 * 1000;
const sessions = new Map<string, ImportSessionSnapshot>();

/** 保存某个计划最近一次导入表单快照。 */
export function saveImportSession(planId: string, snapshot: Omit<ImportSessionSnapshot, 'savedAt'>): void {
  sessions.set(planId, { ...snapshot, savedAt: Date.now() });
}

/** 读取快照（不移除，供 StrictMode 下初始化器安全复用）。 */
export function peekImportSession(planId: string): ImportSessionSnapshot | null {
  const snapshot = sessions.get(planId);
  if (!snapshot) return null;
  if (Date.now() - snapshot.savedAt > TTL_MS) {
    sessions.delete(planId);
    return null;
  }
  return snapshot;
}

/** 清除某个计划的导入表单快照。 */
export function clearImportSession(planId: string | undefined): void {
  if (planId) sessions.delete(planId);
}
