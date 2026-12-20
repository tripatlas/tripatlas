/**
 * 草稿域共享规则：状态、来源通道、保留期、过期推导与基准冲突。
 * 本地核心与服务端共用这些定义，不各自维护一份阈值或状态集合。
 */
import type { DraftRecord } from '../domain/types.js';

/** 草稿保留期（天）。 */
export const DRAFT_TTL_DAYS = 30;

/** 草稿持久化状态；过期由 `expires_at` 时间推导，不单独落库。 */
export const DRAFT_STATUSES = ['pending', 'adopted', 'rejected', 'discarded'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/** 对外可见状态（含由时间推导出的 `expired`）。 */
export type DraftEffectiveStatus = DraftStatus | 'expired';

/** 草稿来源通道。 */
export const DRAFT_SOURCE_CHANNELS = [
  'inbox_html',
  'inbox_json',
  'inbox_text',
  'ai_mcp',
  'platform_ai',
  'manual',
] as const;
export type DraftSourceChannel = (typeof DRAFT_SOURCE_CHANNELS)[number];

/**
 * 导入草稿里“内容不完整、只能查看不能采纳”的标记问题码。
 * 由导入页写入草稿提示项，服务端采纳时据此拒绝（例如只认出文字日程、空行程）。
 */
export const IMPORT_DRAFT_NOT_ADOPTABLE_CODE = 'IMPORT_DRAFT_NOT_ADOPTABLE';

/** 草稿提示项（导入 / 接入侧说明）。 */
export interface DraftIssue {
  code: string;
  message: string;
  fields?: string[];
  /** 导入时用户明确选择“原样保留”的项；确认页单独列出。 */
  kept?: boolean;
}

/** 基准版本落后当前版本时的冲突提示；版本 ID 用于定位，版本号仅用于展示。 */
export interface DraftConflict {
  base_version_id: string;
  current_version_id: string;
  base_version_no: number;
  current_version_no: number;
}

/** 仅在基准版本 ID 与当前版本 ID 不一致时返回冲突。 */
export function buildDraftConflict(
  baseVersionId: string | null,
  currentVersionId: string | null,
  baseVersionNo: number,
  currentVersionNo: number,
): DraftConflict | null {
  return baseVersionId !== null && currentVersionId !== null && baseVersionId !== currentVersionId
    ? {
        base_version_id: baseVersionId,
        current_version_id: currentVersionId,
        base_version_no: baseVersionNo,
        current_version_no: currentVersionNo,
      }
    : null;
}

/** 只有待处理草稿会随时间过期；已采纳 / 已打回保持终态。 */
export function isDraftExpired(
  status: DraftRecord['status'] | string,
  expiresAt: string,
  at: string,
): boolean {
  if (status !== 'pending') return false;
  return Date.parse(expiresAt) <= Date.parse(at);
}

/** 记账域字段被剥离时写入草稿提示项。 */
export function ledgerStrippedIssue(fields: readonly string[]): DraftIssue {
  return {
    code: 'LEDGER_FIELD_STRIPPED',
    message: `已忽略记账域字段（${fields.join('、')}）：账单永不被行程草稿影响`,
    fields: [...fields],
  };
}
