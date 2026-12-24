import { AppError } from '../errors.js';
import type {
  DraftApplyOptions,
  DraftApplyPreview,
  DraftApplyResult,
  DraftRecord,
  ItineraryVersionDetail,
  Plan,
} from '../domain/types.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import type { Clock } from '../ports/clock.js';
import type { ItineraryService } from './itineraryService.js';
import { computeDraftPlanSync } from './draftPlanSync.js';
import { DRAFT_TTL_DAYS, isDraftExpired } from './draftRules.js';
import { mergeTripDraft, tripValuesEqual, unresolvedMergeConflicts } from '../edit/merge.js';
import { prepareStoredTrip } from '../trip/stored.js';
import { planDayCount } from './draftPlanSync.js';

export interface DraftService {
  list(planId: string, status?: DraftRecord['status'] | 'all'): Promise<DraftRecord[]>;
  get(draftId: string): Promise<DraftRecord>;
  /** 保存草稿工作台里的修改（只写草稿，不触碰当前行程）。 */
  update(draftId: string, trip: DraftRecord['trip']): Promise<DraftRecord>;
  adopt(draftId: string): Promise<ItineraryVersionDetail>;
  /** 预览应用结果：三方合并与冲突列表，不写数据。 */
  previewApply(draftId: string, options?: DraftApplyOptions): Promise<DraftApplyPreview>;
  /** 应用草稿：校验冲突、自动存档当前内容、原子替换当前行程并更新草稿状态。 */
  apply(draftId: string, options?: DraftApplyOptions): Promise<DraftApplyResult>;
  reject(draftId: string): Promise<DraftRecord>;
  discard(draftId: string): Promise<DraftRecord>;
}

const DRAFT_TTL_MS = DRAFT_TTL_DAYS * 24 * 60 * 60 * 1000;

export function createDraftService(deps: {
  store: WorkspaceStore;
  itinerary: ItineraryService;
  clock?: Clock;
}): DraftService {
  const { store, itinerary } = deps;
  const nowIso = (): string => deps.clock?.nowIso() ?? new Date().toISOString();

  async function requireDraft(draftId: string, source: WorkspaceStore = store): Promise<DraftRecord> {
    const draft = await source.drafts.findById(draftId);
    if (!draft) throw new AppError('NOT_FOUND', '草稿不存在');
    return draft;
  }

  function draftExpired(draft: DraftRecord, now: string): boolean {
    const expiresAt =
      draft.expiresAt ?? new Date(Date.parse(draft.createdAt) + DRAFT_TTL_MS).toISOString();
    return isDraftExpired(draft.status, expiresAt, now);
  }

  async function computeMerge(
    source: WorkspaceStore,
    draft: DraftRecord,
    options?: DraftApplyOptions,
  ): Promise<{
    current: ItineraryVersionDetail | null;
    base: ItineraryVersionDetail | null;
    merged: DraftRecord['trip'];
    conflicts: DraftApplyPreview['conflicts'];
    unresolvedPaths: string[];
    identicalToCurrent: boolean;
    noBase: boolean;
  }> {
    const current = (await source.itinerary.findActive(draft.planId)) ?? null;
    let base: ItineraryVersionDetail | null = null;
    if (draft.baseVersionId) {
      base = (await source.itinerary.findById(draft.planId, draft.baseVersionId)) ?? null;
      if (!base) throw new AppError('CONFLICT', '草稿的基准内容已不可用，无法合并；可选择用草稿覆盖当前');
    }
    const currentTrip = current?.trip;
    const resolutions = options?.resolutions ?? {};
    const overwrite = options?.overwrite === true;
    const noBase = base === null;
    if (!currentTrip) {
      return {
        current,
        base,
        merged: draft.trip,
        conflicts: [],
        unresolvedPaths: [],
        identicalToCurrent: false,
        noBase,
      };
    }
    if (overwrite || noBase) {
      const conflicts =
        base && !overwrite
          ? mergeTripDraft({ base: base.trip, current: currentTrip, draft: draft.trip, resolutions }).conflicts
          : [];
      return {
        current,
        base,
        merged: draft.trip,
        conflicts,
        unresolvedPaths: [],
        identicalToCurrent: tripValuesEqual(currentTrip, draft.trip),
        noBase,
      };
    }
    const result = mergeTripDraft({
      base: base!.trip,
      current: currentTrip,
      draft: draft.trip,
      resolutions,
    });
    return {
      current,
      base,
      merged: result.merged,
      conflicts: result.conflicts,
      unresolvedPaths: unresolvedMergeConflicts(result.conflicts, resolutions).map((item) => item.path),
      identicalToCurrent: result.identicalToCurrent,
      noBase: false,
    };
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

    async update(draftId: string, trip: DraftRecord['trip']): Promise<DraftRecord> {
      return store.transaction(async (tx) => {
        const draft = await requireDraft(draftId, tx);
        const now = nowIso();
        if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理，不能再修改');
        if (draftExpired(draft, now)) throw new AppError('CONFLICT', '草稿已过期，不能继续修改');
        const plan = await tx.plans.findById(draft.planId);
        if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
        let prepared;
        try {
          prepared = prepareStoredTrip(trip, plan);
        } catch (error) {
          throw new AppError('VALIDATION', error instanceof Error ? error.message : '草稿内容不是有效的行程数据');
        }
        const updated: DraftRecord = {
          ...draft,
          trip: prepared.trip,
          payload: prepared.view,
          issues: prepared.diagnostics.issues,
          updatedAt: now,
          expiresAt: new Date(Date.parse(now) + DRAFT_TTL_MS).toISOString(),
        };
        await tx.drafts.update(updated);
        return updated;
      });
    },

    async adopt(draftId: string): Promise<ItineraryVersionDetail> {
      // 兼容旧采纳入口：整份落编号版本；新的界面使用 apply 实现安全合并与自动存档。
      const draftBefore = await requireDraft(draftId);
      const activeBefore = await itinerary.getActive(draftBefore.planId);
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
              updated_at: nowIso(),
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
            skipAutoArchive: true,
          },
          tx,
        );
        const adopted: DraftRecord = { ...draft, status: 'adopted', adoptedVersionId: version.id, updatedAt: nowIso() };
        await tx.drafts.update(adopted);
        return version;
      });
    },

    async previewApply(draftId: string, options?: DraftApplyOptions): Promise<DraftApplyPreview> {
      const draft = await requireDraft(draftId);
      // 读取权限校验走当前行程读取。
      await itinerary.getActive(draft.planId);
      const now = nowIso();
      if (draft.status === 'pending' && draftExpired(draft, now)) {
        throw new AppError('CONFLICT', '草稿已过期，不能应用');
      }
      const merged = await computeMerge(store, draft, options);
      return {
        draftId,
        baseVersionId: draft.baseVersionId,
        currentVersionId: merged.current?.id ?? null,
        mergedTrip: merged.merged,
        identicalToCurrent: merged.identicalToCurrent,
        conflicts: merged.conflicts,
        unresolvedPaths: merged.unresolvedPaths,
        noBase: merged.noBase,
      };
    },

    async apply(draftId: string, options?: DraftApplyOptions): Promise<DraftApplyResult> {
      return store.transaction(async (tx) => {
        const draft = await requireDraft(draftId, tx);
        if (draft.status === 'adopted' && draft.adoptedVersionId) {
          const existing = await tx.itinerary.findById(draft.planId, draft.adoptedVersionId);
          if (existing) {
            return {
              draft,
              version: existing,
              autoArchiveId: null,
              conflicts: [],
              identicalToCurrent: false,
            };
          }
        }
        const now = nowIso();
        if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理，不能重复应用');
        if (draftExpired(draft, now)) throw new AppError('CONFLICT', '草稿已过期，不能应用');
        const merged = await computeMerge(tx, draft, options);
        if (merged.unresolvedPaths.length > 0) {
          throw new AppError('CONFLICT', '草稿与当前行程有冲突，请先选择保留草稿还是当前内容', {
            conflicts: merged.conflicts,
            unresolvedPaths: merged.unresolvedPaths,
          });
        }
        if (merged.identicalToCurrent) {
          throw new AppError('VALIDATION', '草稿与当前行程没有差异');
        }
        let autoArchiveId: string | null = null;
        if (merged.current) {
          const autoArchive = await itinerary.createAutoArchive(draft.planId, 'draft_apply', tx);
          autoArchiveId = autoArchive?.id ?? null;
        }
        const version = await itinerary.saveVersion(
          draft.planId,
          {
            trip: merged.merged,
            source: 'ai',
            note: '应用草稿',
            mode: 'snapshot',
            skipAutoArchive: true,
            ...(draft.baseVersionId ? { baseVersionId: draft.baseVersionId } : {}),
          },
          tx,
        );
        const plan = await tx.plans.findById(draft.planId);
        if (plan) {
          const daysBefore = merged.current
            ? merged.current.trip.days.length
            : (await tx.itinerary.findActive(draft.planId))?.trip.days.length ?? draft.trip.days.length;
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
              updated_at: now,
            } as Plan);
          }
        }
        const adopted: DraftRecord = {
          ...draft,
          status: 'adopted',
          adoptedVersionId: version.id,
          updatedAt: now,
        };
        await tx.drafts.update(adopted);
        return {
          draft: adopted,
          version,
          autoArchiveId,
          conflicts: merged.conflicts,
          identicalToCurrent: false,
        };
      });
    },

    async reject(draftId: string): Promise<DraftRecord> {
      return store.transaction(async (tx) => {
        const draft = await requireDraft(draftId, tx);
        if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理');
        const rejected: DraftRecord = { ...draft, status: 'rejected', updatedAt: nowIso() };
        await tx.drafts.update(rejected);
        return rejected;
      });
    },

    async discard(draftId: string): Promise<DraftRecord> {
      return store.transaction(async (tx) => {
        const draft = await requireDraft(draftId, tx);
        if (draft.status !== 'pending') throw new AppError('CONFLICT', '该草稿已处理，不能放弃');
        const discarded: DraftRecord = { ...draft, status: 'discarded', updatedAt: nowIso() };
        await tx.drafts.update(discarded);
        return discarded;
      });
    },
  };
}
