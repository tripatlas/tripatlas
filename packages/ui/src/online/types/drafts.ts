/** 草稿接口视图类型。 */
import type { TripDiff } from '@tripatlas/shared/edit';
import type { TripData } from '@tripatlas/shared/types';
import type { ItineraryVersion } from './domain.js';

export type DraftStatus = 'pending' | 'adopted' | 'rejected' | 'expired';

export type DraftSourceChannel =
  | 'inbox_html'
  | 'inbox_json'
  | 'inbox_text'
  | 'ai_mcp'
  | 'platform_ai'
  | 'manual';

export interface DraftIssue {
  code: string;
  message: string;
  fields?: string[];
}

export interface DraftConflict {
  base_version_no: number;
  current_version_no: number;
}

export interface DraftSummary {
  id: string;
  plan_id: string;
  base_version_no: number;
  status: DraftStatus;
  source_channel: DraftSourceChannel;
  created_at: string;
  expires_at: string;
  expired: boolean;
  adopted_version_id: string | null;
  issues_count: number;
}

export interface DraftView extends DraftSummary {
  payload: TripData;
  issues: DraftIssue[];
  reply: string | null;
  created_by: string | null;
  conflict: DraftConflict | null;
  diff: TripDiff | null;
  conflict_diff: TripDiff | null;
}

export interface CreateDraftInput {
  payload: TripData;
  source_channel: DraftSourceChannel;
  base_version_no?: number;
  issues?: DraftIssue[];
  client_mutation_id?: string;
}

export type CreatedDraft = Omit<
  DraftView,
  'payload' | 'issues' | 'reply' | 'created_by' | 'diff' | 'conflict_diff'
>;

export interface InvitationResult {
  url: string;
  token: string;
  expires_at: string;
}
