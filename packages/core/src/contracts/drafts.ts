/** 草稿接口视图类型。 */
import type { TripDiff } from '../edit/index.js';
import type { TripData } from '../types/index.js';
import type { Trip } from '../trip/types.js';

export type DraftStatus = 'pending' | 'adopted' | 'rejected' | 'discarded' | 'expired';

export type DraftSourceChannel = 'ai_mcp' | 'platform_ai' | 'manual';

export interface DraftIssue {
  code: string;
  message: string;
  fields?: string[];
  kept?: boolean;
}

export interface DraftConflict {
  base_version_id: string;
  current_version_id: string;
  base_version_no: number;
  current_version_no: number;
}

export interface DraftSummary {
  id: string;
  plan_id: string;
  /** 草稿行程标题（列表辨认用；旧接口可能缺省）。 */
  title?: string;
  /** 草稿基准版本 ID；首版草稿为 null。基线、冲突与 diff 的唯一依据。 */
  base_version_id: string | null;
  /** 基准版本号（仅用于展示）。 */
  base_version_no: number;
  status: DraftStatus;
  source_channel: DraftSourceChannel;
  created_at: string;
  expires_at: string;
  expired: boolean;
  adopted_version_id: string | null;
  issues_count: number;
  /** 行程内容摘要（列表卡片展示用）。 */
  trip_summary?: { days: number; places: number; budget_items: number };
}

export interface DraftView extends DraftSummary {
  /** 编译后的只读视图（渲染 / 对比用）。 */
  payload: TripData;
  /** Trip v1 作者态（唯一真源）。 */
  trip: Trip;
  issues: DraftIssue[];
  reply: string | null;
  /** AI 提交草稿时附带的修改说明（评审页展示）。 */
  ai_reply?: string | null;
  created_by: string | null;
  conflict: DraftConflict | null;
  diff: TripDiff | null;
  conflict_diff: TripDiff | null;
}

export interface CreateDraftInput {
  /** Trip v1 作者态。 */
  trip: Trip;
  source_channel: DraftSourceChannel;
  /** 基准版本 ID；省略或 null 时默认当前生效版本（无版本时为首版草稿）。 */
  base_version_id?: string | null;
  issues?: DraftIssue[];
  /** AI 提交草稿时附带的修改说明（最多 2000 字）。 */
  ai_reply?: string;
  client_mutation_id?: string;
}

export type CreatedDraft = Omit<
  DraftView,
  'payload' | 'trip' | 'issues' | 'reply' | 'created_by' | 'diff' | 'conflict_diff'
>;

export interface InvitationResult {
  url: string;
  token: string;
  expires_at: string;
}
