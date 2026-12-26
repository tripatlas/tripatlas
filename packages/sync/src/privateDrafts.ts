/**
 * 私有草稿（仅作者本人及其同账号设备可见）的共享规则。
 *
 * 草稿不属于计划寄存器，也不进入操作日志：每条草稿只属于「计划 × 作者账号」，
 * 由设备端私有草稿通道按 LWW 在作者自己的设备之间收敛，其他协作者看不到。
 * 本文件是客户端与服务端共用的纯规则：终态集合、覆盖顺序与服务端序号/时间戳推进。
 */

/** 私有草稿同步状态（含服务端撤回终态 `revoked`）。 */
export const PRIVATE_DRAFT_STATUSES = ['pending', 'adopted', 'rejected', 'discarded', 'revoked'] as const;

/** 私有草稿同步状态。 */
export type PrivateDraftSyncStatus = (typeof PRIVATE_DRAFT_STATUSES)[number];

/** 终态：采纳、放弃与撤回一经写入不可被非终态覆盖。 */
export const PRIVATE_DRAFT_TERMINAL_STATUSES = ['adopted', 'discarded', 'revoked'] as const;

/** 撤回原因。 */
export const PRIVATE_DRAFT_REVOKE_REASONS = [
  'plan_purged',
  'member_removed',
  'member_left',
  'plan_cleared',
  'account_deleted',
] as const;

/** 撤回原因。 */
export type PrivateDraftRevokeReason = (typeof PRIVATE_DRAFT_REVOKE_REASONS)[number];

/** ISO 8601 UTC 毫秒时间戳格式（`toISOString()` 的固定输出）。 */
export const PRIVATE_DRAFT_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** LWW 比较所需的最小草稿版本印记。 */
export interface PrivateDraftStamp {
  status: PrivateDraftSyncStatus;
  updatedAt: string;
  writerId: string;
  /** 服务端账号内单调序号；两端都有时优先按它比较，不再依赖客户端时钟与写入者。 */
  syncSeq?: number;
}

/** LWW 覆盖结果：`apply` 写入来稿；`stale` 保留现有；`identical` 两者一致无需写入。 */
export type PrivateDraftMergeVerdict = 'apply' | 'stale' | 'identical';

/** 判断状态是否为终态。 */
export function isPrivateDraftTerminal(status: string): boolean {
  return (PRIVATE_DRAFT_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** 状态优先级：撤回 > 采纳 > 放弃 > 待确认/打回。 */
const PRIVATE_DRAFT_STATUS_RANK: Record<PrivateDraftSyncStatus, number> = {
  pending: 0,
  rejected: 0,
  discarded: 1,
  adopted: 2,
  revoked: 3,
};

/** 读取状态优先级数值（仅共享规则内部与推送基线校验使用）。 */
export function privateDraftStatusRank(status: PrivateDraftSyncStatus): number {
  return PRIVATE_DRAFT_STATUS_RANK[status];
}

/**
 * 比较两份草稿版本的新鲜度：返回值大于 0 表示 `a` 更新。
 *
 * 规则：撤回 > 采纳 > 放弃 > 待确认/打回（采纳已落成版本、撤回由服务端发起，均不可被
 * 其他设备的并发状态覆盖）；同优先级优先按服务端分配的 `syncSeq` 比较（越大越新），
 * 两者都有序号且相同时视为同一版本；缺省序号时兼容旧规则按 `updatedAt` 新者胜、
 * 平局按 `writerId` 字典序大者胜。
 */
export function comparePrivateDraftFreshness(a: PrivateDraftStamp, b: PrivateDraftStamp): number {
  const rankA = PRIVATE_DRAFT_STATUS_RANK[a.status];
  const rankB = PRIVATE_DRAFT_STATUS_RANK[b.status];
  if (rankA !== rankB) return rankA - rankB;
  if (typeof a.syncSeq === 'number' && typeof b.syncSeq === 'number') {
    if (a.syncSeq !== b.syncSeq) return a.syncSeq > b.syncSeq ? 1 : -1;
    return 0;
  }
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? 1 : -1;
  if (a.writerId !== b.writerId) return a.writerId > b.writerId ? 1 : -1;
  return 0;
}

/**
 * 决定来稿是否应覆盖现有版本；`existing` 为空表示新建。
 */
export function reconcilePrivateDraft(
  incoming: PrivateDraftStamp,
  existing: PrivateDraftStamp | null | undefined,
): PrivateDraftMergeVerdict {
  if (!existing) return 'apply';
  const order = comparePrivateDraftFreshness(incoming, existing);
  if (order > 0) return 'apply';
  if (order < 0) return 'stale';
  return 'identical';
}

/**
 * 推进服务端草稿时间戳：保证同一草稿每次写入都严格晚于上一版，避免同毫秒写入退化为平局。
 * 仅服务端与在线草稿路由使用；客户端 LWW 以服务端分配的 `syncSeq` 为准。
 */
export function bumpPrivateDraftTimestamp(now: string, previous: string | null | undefined): string {
  if (!previous || now > previous) return now;
  const previousMs = Date.parse(previous);
  if (!Number.isFinite(previousMs)) return now;
  return new Date(previousMs + 1).toISOString();
}

/** 私有草稿推送到服务端时的文档。 */
export interface PrivateDraftWireDocument {
  id: string;
  planId: string;
  baseVersionId: string | null;
  versionNo: number;
  /** 草稿载荷（JSON 文本）；撤回墓碑为空。 */
  payload: string | null;
  issues: string | null;
  sourceChannel: string;
  status: PrivateDraftSyncStatus;
  reply: string | null;
  aiReply: string | null;
  createdAt: string;
  updatedAt: string;
  writerId: string;
  /** 推送时携带的本地账本服务端序号（并发基线）；新建草稿为 0。 */
  baseSyncSeq?: number;
  expiresAt: string;
  adoptedVersionId: string | null;
  revokedReason: PrivateDraftRevokeReason | null;
}

/** 服务端已有的草稿行（拉取结果，带账号内单调序号）。 */
export interface PrivateDraftWireRecord extends PrivateDraftWireDocument {
  syncSeq: number;
}

/** `POST /api/sync/v1/private-drafts/push` 请求体。 */
export interface PrivateDraftPushRequest {
  drafts: PrivateDraftWireDocument[];
}

/** 单条推送结果：`applied` 已写入；`stale` 被服务端更新版本或终态压过；`rejected` 不可接收。 */
export interface PrivateDraftPushResult {
  id: string;
  outcome: 'applied' | 'stale' | 'rejected';
  code?: string;
  syncSeq?: number;
  /** 服务端分配或现有的权威更新时间（秒级毫秒 ISO）；客户端据此回写本地与账本。 */
  updatedAt?: string;
}

/** `POST /api/sync/v1/private-drafts/push` 响应体。 */
export interface PrivateDraftPushResponse {
  results: PrivateDraftPushResult[];
}

/** `GET /api/sync/v1/private-drafts/pull` 响应体。 */
export interface PrivateDraftPullResponse {
  drafts: PrivateDraftWireRecord[];
  nextCursor: number;
  hasMore: boolean;
}
