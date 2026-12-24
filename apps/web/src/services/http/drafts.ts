/**
 * 草稿接口。
 * ---------------------------------------------------------------
 * 口径与服务端 `modules/drafts` 严格对齐：
 * - **草稿不进版本列表**，只有 `adopt` 才落版本；
 * - 采纳粒度 = **整份**（不做逐天采纳）；
 * - 过期的草稿读取仍返回 200（带 `expired`），写操作才 410。
 */

import { request } from './client';
import type { ItineraryVersionDetail } from '@tripatlas/ui/online';
import type { TripDiff } from '@tripatlas/core/edit';
import type { TripData } from '@tripatlas/core/types';
import type { Trip } from '@tripatlas/core';
import type {
  DraftApplyInput,
  DraftApplyPreview,
  DraftApplyResult,
  DraftGeometryInput,
  DraftGeometryResult,
} from '@tripatlas/core/contracts';
import { fromVersionDetailWire } from './itinerary';

/** 界面可见的三档（与服务端 `tier` 无关，这里只用于文案）。 */
export type DraftStatus = 'pending' | 'adopted' | 'rejected' | 'discarded' | 'expired';

/** 草稿来源通道。 */
export type DraftSourceChannel = 'ai_mcp' | 'platform_ai' | 'manual';

/** 一条草稿提示（与核心 `TripIssue` 同构）。 */
export interface DraftIssue {
  severity: 'blocking' | 'warn';
  code: string;
  path: string;
  message: string;
}

/** 基准版本冲突；版本 ID 用于定位，版本号仅用于展示。 */
export interface DraftConflict {
  base_version_id: string;
  current_version_id: string;
  base_version_no: number;
  current_version_no: number;
}

/** 草稿摘要。 */
export interface DraftSummary {
  id: string;
  plan_id: string;
  title?: string;
  /** 草稿基准版本 ID；首版草稿为 null。 */
  base_version_id: string | null;
  /** 基准版本号（仅用于展示）。 */
  base_version_no: number;
  status: DraftStatus;
  source_channel: DraftSourceChannel;
  created_at: string;
  expires_at: string;
  expired: boolean;
  /** 最近一次更新 / 编辑时间（草稿自动保存与过期判断用）。 */
  updated_at?: string;
  /** 最近一次处理回复（打回说明等）。 */
  reply?: string | null;
  adopted_version_id: string | null;
  /** 评审页可见的留意项条数（不含坐标解析类提示）。 */
  issues_count: number;
  /** 行程内容摘要（列表卡片展示用）。 */
  trip_summary?: { days: number; places: number; budget_items: number };
}

/** 草稿详情。 */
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
  /** 与基准版本的结构化差异；首版草稿（base_version_id 为 null）或基准缺失时为 null。 */
  diff: TripDiff | null;
  /** 基准版本落后当前版本时，当前版本与草稿的差异；无冲突时为 null。 */
  conflict_diff: TripDiff | null;
}

/** 新建草稿入参（行程作者态）。 */
export interface CreateDraftInput {
  trip: Trip;
  source_channel: DraftSourceChannel;
  /** 基准版本 ID；省略或 null 时默认当前生效版本（无版本时为首版草稿）。 */
  base_version_id?: string | null;
  issues?: DraftIssue[];
  /** AI 提交草稿时附带的修改说明。 */
  ai_reply?: string;
  client_mutation_id?: string;
  /** 是否把模型坐标作为可用坐标保留并标记 source:'ai'。 */
  model_coords?: boolean;
  /** 是否暂不调用地理编码服务。 */
  defer_geocoding?: boolean;
}

/** 草稿接口。 */
export const draftsApi = {
  /** 新建草稿（**不落版本**）。 */
  create: (planId: string, body: CreateDraftInput) =>
    request<Omit<DraftView, 'payload' | 'trip' | 'issues' | 'reply' | 'created_by' | 'diff' | 'conflict_diff'>>(
      `/api/plans/${encodeURIComponent(planId)}/drafts`,
      { method: 'POST', body },
    ),
  /** 列出草稿（默认只列待处理）。 */
  list: (planId: string, status?: DraftStatus | 'all') =>
    request<DraftSummary[]>(
      `/api/plans/${encodeURIComponent(planId)}/drafts${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),
  /** 读草稿详情。 */
  get: (draftId: string) => request<DraftView>(`/api/drafts/${encodeURIComponent(draftId)}`),
  /** 采纳（落一个新版本，`source = 'ai'`）。 */
  adopt: (draftId: string) =>
    request<{ draft: DraftView; version: ItineraryVersionDetail }>(
      `/api/drafts/${encodeURIComponent(draftId)}/adopt`,
      { method: 'POST', body: {} },
    ),
  /** 打回（草稿保留，可附一句回话）。 */
  reject: (draftId: string, reply?: string) =>
    request<DraftView>(`/api/drafts/${encodeURIComponent(draftId)}/reject`, {
      method: 'POST',
      body: reply ? { reply } : {},
    }),
  /** 放弃待确认草稿（仅 pending 可放弃，不落版本）。 */
  discard: (draftId: string) =>
    request<DraftView>(`/api/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' }),
  /** 补全坐标 / 重新解析坐标（仅 pending 草稿）。 */
  geocode: (draftId: string, input: DraftGeometryInput) =>
    request<DraftGeometryResult>(`/api/drafts/${encodeURIComponent(draftId)}/geocode`, {
      method: 'POST',
      body: input,
    }),
  /** 保存草稿工作台修改（只写草稿，不影响当前行程）。 */
  update: (draftId: string, trip: Trip) =>
    request<DraftView>(`/api/drafts/${encodeURIComponent(draftId)}`, {
      method: 'PATCH',
      body: { trip },
    }),
  /** 预览应用结果（三方合并 + 冲突），不写数据。 */
  applyPreview: (draftId: string, input?: DraftApplyInput) =>
    request<DraftApplyPreview>(`/api/drafts/${encodeURIComponent(draftId)}/apply-preview`, {
      method: 'POST',
      body: input ?? {},
    }),
  /** 应用草稿到当前行程（自动存档 + 原子替换 + 更新状态）。 */
  apply: (draftId: string, input?: DraftApplyInput) =>
    request<Omit<DraftApplyResult, 'version'> & { version: unknown }>(
      `/api/drafts/${encodeURIComponent(draftId)}/apply`,
      { method: 'POST', body: input ?? {} },
    ).then(
      (raw): DraftApplyResult => ({
        ...raw,
        version: fromVersionDetailWire(raw.version),
      }),
    ),
};
