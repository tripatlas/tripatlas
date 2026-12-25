/**
 * 草稿待确认角标共享判定：pending、未过期且 expires_at 未到。
 * 工作区底栏、移动端与测试统一使用，不各自复制条件。
 */
export interface ActionablePendingDraftLike {
  status?: string | null;
  expired?: boolean | null;
  expires_at?: string | null;
}

export function isActionablePending(draft: ActionablePendingDraftLike, nowMs: number): boolean {
  if (draft.status !== 'pending') return false;
  if (draft.expired === true) return false;
  if (typeof draft.expires_at === 'string' && draft.expires_at.length > 0) {
    const expires = Date.parse(draft.expires_at);
    if (Number.isFinite(expires) && expires <= nowMs) return false;
  }
  return true;
}

export function actionablePendingCount(
  drafts: readonly ActionablePendingDraftLike[],
  nowMs: number,
): number {
  let count = 0;
  for (const draft of drafts) if (isActionablePending(draft, nowMs)) count += 1;
  return count;
}

/** 最近的未来到期时间（毫秒时间戳）；没有则返回 null。 */
export function nearestPendingExpiry(
  drafts: readonly ActionablePendingDraftLike[],
  nowMs: number,
): number | null {
  let nearest: number | null = null;
  for (const draft of drafts) {
    if (draft.status !== 'pending' || draft.expired === true) continue;
    if (typeof draft.expires_at !== 'string' || draft.expires_at.length === 0) continue;
    const expires = Date.parse(draft.expires_at);
    if (!Number.isFinite(expires) || expires <= nowMs) continue;
    if (nearest === null || expires < nearest) nearest = expires;
  }
  return nearest;
}
