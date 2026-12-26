/**
 * 草稿工作台卸载时的可重试保存交接。
 *
 * 组件卸载/切换草稿时若仍有未保存修改，不在 cleanup 里发无法跟踪的请求；
 * 而是把最新行程放入模块级交接表，等下次挂载同一草稿时先重试保存并清除。
 * 重试失败时保留条目并把错误显示在编辑区，用户点“重试”可继续保存。
 */
import type { Trip } from '@tripatlas/core';
import type { DraftView } from '../types/drafts.js';

export interface DraftSaveHandoffService {
  updateDraft(draftId: string, trip: Trip): Promise<DraftView>;
}

export interface DraftSaveHandoffResult {
  ok: boolean;
  trip: Trip;
  updated?: DraftView;
  error?: unknown;
}

const pendingDraftSaves = new Map<string, Trip>();

/** 登记一次未落盘的草稿保存交接；同一草稿以最新内容覆盖旧交接。 */
export function queueDraftSaveHandoff(draftId: string, trip: Trip): void {
  pendingDraftSaves.set(draftId, trip);
}

/** 读取当前待重试的草稿内容。 */
export function peekDraftSaveHandoff(draftId: string): Trip | null {
  return pendingDraftSaves.get(draftId) ?? null;
}

/** 清除指定草稿的交接条目；传入 trip 时仅在仍是同一份内容时清除。 */
export function clearDraftSaveHandoff(draftId: string, trip?: Trip): void {
  if (trip === undefined || pendingDraftSaves.get(draftId) === trip) {
    pendingDraftSaves.delete(draftId);
  }
}

/**
 * 尝试把交接的草稿写回服务端。
 *
 * @returns 无待保存内容时返回 null；否则返回成功/失败与对应 trip。
 */
export async function flushDraftSaveHandoff(
  draftId: string,
  drafts: DraftSaveHandoffService,
): Promise<DraftSaveHandoffResult | null> {
  const trip = pendingDraftSaves.get(draftId);
  if (!trip) return null;
  try {
    const updated = await drafts.updateDraft(draftId, trip);
    if (pendingDraftSaves.get(draftId) === trip) pendingDraftSaves.delete(draftId);
    return { ok: true, trip, updated };
  } catch (error) {
    return { ok: false, trip, error };
  }
}
