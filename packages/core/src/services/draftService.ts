import { AppError } from '../errors.js';
import type { DraftRecord, ItineraryVersionDetail } from '../domain/types.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import type { ItineraryService } from './itineraryService.js';
import { computeDraftPlanSync, planDayCount } from './draftPlanSync.js';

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

  async function requireDraft(draftId: string, source: WorkspaceStore = store): Promise<DraftRecord> {
    const draft = await source.drafts.findById(draftId);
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
      // 采纳草稿：校验、落版本、计划日期同步与回写草稿状态必须处于同一事务。
      const activeBefore = await itinerary.getActive((await requireDraft(draftId)).planId);
      return store.transaction(async (tx) => {
        const draft = await requireDraft(draftId, tx);
        if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理，不能重复采纳');
        const plan = await tx.plans.findById(draft.planId);
        if (plan) {
          const daysBefore = activeBefore
            ? activeBefore.trip.days.length
            : planDayCount({ start_date: plan.date_from, end_date: plan.date_to });
          const { patch } = computeDraftPlanSync(
            { start_date: plan.date_from, end_date: plan.date_to },
            daysBefore,
            draft.trip.days.length,
          );
          if (patch.end_date !== undefined) {
            await tx.plans.update({
              ...plan,
              date_to: patch.end_date,
              revision: plan.revision + 1,
              updated_at: new Date().toISOString(),
            });
          }
        }
        const version = await itinerary.saveVersion(
          draft.planId,
          {
            trip: draft.trip,
            source: 'ai',
            baseVersionId: draft.baseVersionId,
            note: draft.sourceChannel === 'local_ai_edit' ? '采纳 AI 编辑草稿' : '采纳 AI 生成草稿',
          },
          tx,
        );
        const adopted: DraftRecord = { ...draft, status: 'adopted', adoptedVersionId: version.id };
        await tx.drafts.update(adopted);
        return version;
      });
    },

    async reject(draftId: string): Promise<DraftRecord> {
      return store.transaction(async (tx) => {
        const draft = await requireDraft(draftId, tx);
        if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理');
        const rejected: DraftRecord = { ...draft, status: 'rejected' };
        await tx.drafts.update(rejected);
        return rejected;
      });
    },
  };
}
