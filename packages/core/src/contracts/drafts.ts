/** 草稿接口视图类型。 */
import type { TripDiff } from '../edit/index.js';
import type { TripData } from '../types/index.js';
import type { TripCoordsSource } from '../trip/types.js';
import type { Trip } from '../trip/types.js';
import type { TripIssue } from '../trip/validate.js';
import type { DraftPlanSync } from '../services/draftPlanSync.js';

export type DraftStatus = 'pending' | 'adopted' | 'rejected' | 'discarded' | 'expired';

export type DraftSourceChannel = 'ai_mcp' | 'platform_ai' | 'manual';

/** 草稿提示项与核心 `TripIssue` 同构（校验/编译诊断统一格式）。 */
export type DraftIssue = TripIssue;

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
  /** 评审页可见的留意项条数（不含坐标解析类提示）。 */
  issues_count: number;
  /** 行程内容摘要（列表卡片展示用）。 */
  trip_summary?: { days: number; places: number; budget_items: number };
}

export interface DraftView extends DraftSummary {
  /** 编译后的只读视图（渲染 / 对比用）。 */
  payload: TripData;
  /** 行程作者态（唯一真源）。 */
  trip: Trip;
  issues: DraftIssue[];
  reply: string | null;
  /** AI 提交草稿时附带的修改说明（评审页展示）。 */
  ai_reply?: string | null;
  created_by: string | null;
  conflict: DraftConflict | null;
  diff: TripDiff | null;
  conflict_diff: TripDiff | null;
  /** 采纳后计划返回日期/天数将如何同步；无需同步或旧接口缺省时为 null/undefined。 */
  plan_sync?: DraftPlanSync | null;
}

export interface CreateDraftInput {
  /** 行程作者态。 */
  trip: Trip;
  source_channel: DraftSourceChannel;
  /** 基准版本 ID；省略或 null 时默认当前生效版本（无版本时为首版草稿）。 */
  base_version_id?: string | null;
  issues?: DraftIssue[];
  /** AI 提交草稿时附带的修改说明（最多 2000 字）。 */
  ai_reply?: string;
  client_mutation_id?: string;
  /** 是否把输入里的模型坐标作为可用坐标保留并标记 source:'ai'（AI 生成草稿传 true）。 */
  model_coords?: boolean;
  /** 是否暂不调用地理编码服务（AI 生成草稿传 true，由用户之后按需解析缺失坐标）。 */
  defer_geocoding?: boolean;
}

/** 草稿坐标补全 / 重新解析入参：手动标点、清除坐标、重新解析缺失坐标、重新解析近似坐标，或只重新解析单个地点。 */
export type DraftGeometryInput =
  | { action: 'resolve' }
  | { action: 'resolve_approximate' }
  | { action: 'resolve_place'; place_key: string }
  | { action: 'set_coords'; place_key: string; lat: number; lng: number }
  | { action: 'clear_coords'; place_key: string };

export type DraftGeometryOutcome =
  | 'resolved'
  | 'approximate'
  | 'unresolved'
  | 'ambiguous'
  | 'failed'
  | 'kept'
  | 'manual'
  | 'cleared';

export interface DraftGeometryCandidate {
  name: string;
  lat: number;
  lng: number;
  precision: 'exact' | 'approximate';
  confidence?: number;
  formatted_address?: string;
}

export interface DraftGeometryPlaceResult {
  place_key: string;
  place_name: string;
  outcome: DraftGeometryOutcome;
  /** 本次操作是否真的请求了地理编码（手动标点/清除坐标/保留已有坐标为 false）。 */
  attempted: boolean;
  lat?: number;
  lng?: number;
  precision?: 'exact' | 'approximate';
  source?: TripCoordsSource;
  formatted_address?: string;
  confidence?: number;
  candidate_count?: number;
  candidates?: DraftGeometryCandidate[];
}

export interface DraftGeometryReport {
  action: DraftGeometryInput['action'];
  place_key?: string;
  places: DraftGeometryPlaceResult[];
  summary: Record<DraftGeometryOutcome, number>;
}

export interface DraftGeometryResult extends DraftView {
  geometry_report: DraftGeometryReport;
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
