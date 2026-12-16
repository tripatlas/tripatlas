import { AppError } from '../errors.js';
import type { DraftRecord, ItineraryVersionDetail } from '../domain/types.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import type { ItineraryService } from './itineraryService.js';

export interface DraftService {
  list(planId: string, status?: DraftRecord['status'] | 'all'): Promise<DraftRecord[]>;
  get(draftId: string): Promise<DraftRecord>;
  adopt(draftId: string): Promise<ItineraryVersionDetail>;
  reject(draftId: string): Promise<DraftRecord>;
}

export function createDraftService(deps: {
  store: WorkspaceStore;
  itinerary: ItineraryService;
}): DraftService {
  const { store, itinerary } = deps;

  async function requireDraft(draftId: string): Promise<DraftRecord> {
    const draft = await store.drafts.findById(draftId);
    if (!draft) throw new AppError('NOT_FOUND', '草稿不存在');
    return draft;
  }

  return {
    async list(planId: string, status: DraftRecord['status'] | 'all' = 'all'): Promise<DraftRecord[]> {
      const list = await store.drafts.listByPlan(planId);
      const filtered = status === 'all' ? list : list.filter((draft) => draft.status === status);
      return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async get(draftId: string): Promise<DraftRecord> {
      return requireDraft(draftId);
    },

    async adopt(draftId: string): Promise<ItineraryVersionDetail> {
      const draft = await requireDraft(draftId);
      if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理，不能重复采纳');
      const version = await itinerary.saveVersion(draft.planId, {
        trip: draft.payload,
        source: 'ai',
        note: draft.sourceChannel === 'local_ai_edit' ? '采纳 AI 编辑草稿' : '采纳 AI 生成草稿',
      });
      const adopted: DraftRecord = { ...draft, status: 'adopted', adoptedVersionId: version.id };
      await store.drafts.update(adopted);
      return version;
    },

    async reject(draftId: string): Promise<DraftRecord> {
      const draft = await requireDraft(draftId);
      if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理');
      const rejected: DraftRecord = { ...draft, status: 'rejected' };
      await store.drafts.update(rejected);
      return rejected;
    },
  };
}
