/**
 * 一键复制含预算分享链接的纯复用判定。
 * ---------------------------------------------------------------
 * 只有同时满足：未撤销、有令牌、frozen 且冻结在当前生效版本、含预算、
 * 无密码、未过期、未达到访问上限，才可复用既有链接；否则新建一条。
 */
import type { ShareLinkMeta } from '@tripatlas/core/contracts/domain';

export const COPY_BUDGET_SHARE_LABEL = '复制分享链接';
/** 一键复制的说明：预算范围在分享管理页（链接配置标签）里展示，不再堆在按钮和提示里。 */
export const COPY_BUDGET_SHARE_EXPLANATION =
  '固定当前生效版本，任何持链接者可查看；无可用链接时会新建公开链接。';

export function isReusableBudgetShareLink(
  link: ShareLinkMeta,
  activeVersionId: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!activeVersionId) return false;
  if (link.revoked) return false;
  if (typeof link.token !== 'string' || link.token.length === 0) return false;
  if (link.mode !== 'frozen') return false;
  if (link.frozen_version_id !== activeVersionId) return false;
  if (link.include_budget !== true) return false;
  if (link.has_password) return false;
  if (typeof link.expires_at === 'string' && link.expires_at.length > 0) {
    const expires = Date.parse(link.expires_at);
    if (Number.isFinite(expires) && expires <= nowMs) return false;
    if (!Number.isFinite(expires)) return false;
  }
  if (
    typeof link.max_views === 'number' &&
    Number.isFinite(link.max_views) &&
    link.max_views > 0 &&
    link.view_count >= link.max_views
  ) {
    return false;
  }
  return true;
}

/** 从分享列表中挑选可复用的唯一链接（列表按创建时间倒序，取最近符合条件的）。 */
export function pickReusableBudgetShareLink(
  links: readonly ShareLinkMeta[],
  activeVersionId: string | null | undefined,
  nowMs: number = Date.now(),
): ShareLinkMeta | null {
  for (const link of links) {
    if (isReusableBudgetShareLink(link, activeVersionId, nowMs)) return link;
  }
  return null;
}
