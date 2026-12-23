import { CONTRACT_VERSION, RENDERER_VERSION, fingerprintTripData } from '@tripatlas/core/contract';
import { applyTripOps, prepareStoredTripWithGeometry, TripOpError, type Trip, type TripOp } from '../trip/index.js';

import { AppError } from '../errors.js';
import type {
  ItineraryBundle,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  SaveItineraryVersionInput,
} from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { PlaceGeocoderPort } from '../ports/geocoder.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import type { Plan } from '../domain/types.js';
import {
  planOperatorCan,
  resolvePlanOperator,
  type OperatorBindingProvider,
  type PlanOperatorAccess,
  type PlanOperatorAction,
} from './operatorContext.js';

export interface ItineraryService {
  listVersions(planId: string): Promise<ItineraryVersionSummary[]>;
  getBundle(planId: string): Promise<ItineraryBundle>;
  getVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail>;
  getActive(planId: string): Promise<ItineraryVersionDetail | null>;
  saveVersion(
    planId: string,
    input: SaveItineraryVersionInput,
    existing?: WorkspaceStore,
  ): Promise<ItineraryVersionDetail>;
  restoreVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail>;
  deleteVersion(planId: string, versionId: string): Promise<void>;
}

function toSummary(detail: ItineraryVersionDetail): ItineraryVersionSummary {
  const { data: _data, trip: _trip, phases: _phases, importReport: _report, ...summary } = detail;
  return summary;
}

export function createItineraryService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  operatorBinding?: OperatorBindingProvider;
  placeGeocoder?: PlaceGeocoderPort | null;
  geocodingMinConfidence?: number;
}): ItineraryService {
  const { store, clock, ids } = deps;

  async function requireDetail(
    planId: string,
    versionId: string,
    source: WorkspaceStore = store,
  ): Promise<ItineraryVersionDetail> {
    const detail = await source.itinerary.findById(planId, versionId);
    if (!detail) throw new AppError('NOT_FOUND', '行程版本不存在');
    return detail;
  }

  async function requireAccess(
    planId: string,
    action?: PlanOperatorAction,
    source: WorkspaceStore = store,
  ): Promise<{ plan: Plan; access: PlanOperatorAccess }> {
    const plan = await source.plans.findById(planId);
    if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
    const members = await source.members.listByPlan(planId);
    const access = await resolvePlanOperator(planId, members, source.operatorBinding ?? deps.operatorBinding);
    if (!access.canRead) {
      throw new AppError('FORBIDDEN', '当前账号没有访问该计划的权限', {
        reason: 'plan_not_visible',
        bindingState: access.bindingState,
      });
    }
    if (action && !planOperatorCan(access, action)) {
      throw new AppError('FORBIDDEN', '当前角色或只读状态不能执行该操作', {
        reason: 'operator_action_denied',
        action,
        role: access.role,
        bindingState: access.bindingState,
        readOnly: access.readOnly,
      });
    }
    return { plan, access };
  }

  type SnapshotStore = WorkspaceStore;

  /** 保留当前生效快照与最新 1 条未被引用的快照；被草稿或派生关系引用的快照一并保留。 */
  async function gcSnapshots(tx: SnapshotStore, planId: string, activeId: string): Promise<void> {
    const snapshots = (await tx.itinerary.listSnapshots(planId)).sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    if (snapshots.length === 0) return;
    const referenced = new Set<string>();
    for (const draft of await tx.drafts.listByPlan(planId)) {
      if (draft.baseVersionId) referenced.add(draft.baseVersionId);
      if (draft.adoptedVersionId) referenced.add(draft.adoptedVersionId);
    }
    for (const version of await tx.itinerary.listByPlan(planId)) {
      if (version.derivedFromVersionId) referenced.add(version.derivedFromVersionId);
    }
    for (const snapshot of snapshots) {
      if (snapshot.derivedFromVersionId) referenced.add(snapshot.derivedFromVersionId);
    }
    let keptUnreferenced = false;
    for (const snapshot of snapshots) {
      if (snapshot.id === activeId) continue;
      if (referenced.has(snapshot.id)) continue;
      if (!keptUnreferenced) {
        keptUnreferenced = true;
        continue;
      }
      await tx.itinerary.deleteById(planId, snapshot.id);
    }
  }

  async function createVersion(
    planId: string,
    options: {
      trip?: Trip;
      ops?: TripOp[];
      source: SaveItineraryVersionInput['source'];
      importLevel?: SaveItineraryVersionInput['importLevel'];
      note?: string;
      importReport?: unknown;
      baseVersionId?: string | null;
      kind?: 'version' | 'snapshot';
      expectedActiveVersionId?: string | null;
    },
    existing?: WorkspaceStore,
  ): Promise<ItineraryVersionDetail> {
    const activeStore = existing ?? store;
    const { plan, access } = await requireAccess(planId, 'itinerary:write', activeStore);
    if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能保存行程，请先恢复');
    const kind = options.kind ?? 'version';

    const hasOps = Array.isArray(options.ops);
    if (hasOps === (options.trip !== undefined)) {
      throw new AppError('VALIDATION', '保存行程必须且只能提供 ops 或 trip 之一');
    }

    let rawTrip: Trip;
    let base: ItineraryVersionDetail | undefined;
    if (hasOps) {
      const baseVersionId = options.baseVersionId ?? null;
      base = baseVersionId
        ? await requireDetail(planId, baseVersionId, activeStore)
        : await activeStore.itinerary.findActive(planId);
      if (!base) {
        throw new AppError('VALIDATION', '当前计划还没有行程版本，无法应用编辑操作');
      }
      try {
        rawTrip = applyTripOps(base.trip, options.ops as TripOp[]);
      } catch (error) {
        if (error instanceof TripOpError) throw new AppError('VALIDATION', error.message);
        throw error;
      }
    } else {
      rawTrip = options.trip as Trip;
      if (options.baseVersionId) {
        base = await requireDetail(planId, options.baseVersionId, activeStore);
      }
    }

    // 派生关系只指向编号版本：基于快照的编辑归一到该快照的基线版本。
    const normalizeBaselineId = (source: ItineraryVersionDetail | undefined): string | null => {
      if (!source) return null;
      return source.kind === 'snapshot' ? (source.derivedFromVersionId ?? null) : source.id;
    };
    const baselineId = normalizeBaselineId(base);

    let prepared: Awaited<ReturnType<typeof prepareStoredTripWithGeometry>>;
    try {
      prepared = await prepareStoredTripWithGeometry(rawTrip, plan, {
        geocoder: deps.placeGeocoder ?? null,
        ...(deps.geocodingMinConfidence !== undefined
          ? { minConfidence: deps.geocodingMinConfidence }
          : {}),
      });
    } catch (error) {
      throw new AppError('VALIDATION', error instanceof Error ? error.message : '行程数据未通过校验');
    }
    const trip = prepared.trip;
    const view = prepared.view;
    const phases = prepared.phases;
    const fingerprint = fingerprintTripData(view);
    const now = clock.nowIso();
    const newId = ids.newId();
    const note = options.note?.trim();

    const baseDetail: ItineraryVersionDetail = {
      id: newId,
      planId,
      kind,
      versionNo: 0,
      source: options.source ?? 'manual',
      ...(options.importLevel ? { importLevel: options.importLevel } : {}),
      fingerprint,
      contractVersion: view.contract_version ?? CONTRACT_VERSION,
      rendererVersion: view.renderer_version ?? RENDERER_VERSION,
      isActive: true,
      createdBy: 'local-owner',
      ...(note ? { note } : {}),
      createdAt: now,
      title: trip.title || plan.title,
      dayCount: trip.days.length,
      trip,
      data: view,
      phases,
      ...(options.importReport !== undefined ? { importReport: options.importReport } : {}),
      ...(baselineId ? { derivedFromVersionId: baselineId } : {}),
    };

    return activeStore.transaction(async (tx) => {
      const currentPlan = await tx.plans.findById(planId);
      if (!currentPlan) throw new AppError('NOT_FOUND', '计划不存在');
      const currentActive = await tx.itinerary.findActive(planId);
      if (options.expectedActiveVersionId !== undefined) {
        const expected = options.expectedActiveVersionId ?? null;
        const actual = currentActive?.id ?? null;
        if (expected !== actual) {
          throw new AppError('CONFLICT', '行程已被其他修改更新，请刷新后重试');
        }
      }

      const bumpPlan = async (): Promise<void> => {
        await tx.plans.update({
          ...currentPlan,
          ...(prepared.origin_coords ? { origin_coords: prepared.origin_coords } : {}),
          updated_at: now,
          revision: currentPlan.revision + 1,
        });
      };

      if (kind === 'snapshot') {
        if (!baselineId) {
          throw new AppError('VALIDATION', '当前还没有编号版本，无法保存未封存的修改');
        }
        const baseline = await tx.itinerary.findById(planId, baselineId);
        if (!baseline) throw new AppError('VALIDATION', '基线版本不存在，无法保存未封存的修改');
        // 改回基线内容：不新增快照，直接回到基线版本。
        if (fingerprint === baseline.fingerprint) {
          await tx.itinerary.setActiveVersion(planId, baselineId);
          await bumpPlan();
          await gcSnapshots(tx, planId, baselineId);
          const restored = await tx.itinerary.findActive(planId);
          return restored ?? { ...baseline, isActive: true };
        }
        if (currentActive?.kind === 'snapshot' && currentActive.fingerprint === fingerprint) {
          return currentActive;
        }
        const ownerMember = (await tx.members.listByPlan(planId)).find(
          (member) => member.role === 'owner' && member.status === 'active',
        );
        const toInsert: ItineraryVersionDetail = {
          ...baseDetail,
          versionNo: 0,
          displayOrder: 0,
          createdBy: access.memberId ?? ownerMember?.id ?? 'local-owner',
        };
        await tx.itinerary.insert(toInsert);
        await tx.itinerary.setActiveVersion(planId, newId);
        await bumpPlan();
        await gcSnapshots(tx, planId, newId);
        return toInsert;
      }

      // 编号版本：当前生效的已是同内容的编号版本时视为无变化，不生成新版本。
      if (currentActive?.kind !== 'snapshot' && currentActive?.fingerprint === fingerprint) {
        return currentActive;
      }
      const maxNo = await tx.itinerary.maxVersionNo(planId);
      const versionNo = maxNo + 1;
      const ownerMember = (await tx.members.listByPlan(planId)).find(
        (member) => member.role === 'owner' && member.status === 'active',
      );
      const toInsert: ItineraryVersionDetail = {
        ...baseDetail,
        versionNo,
        displayOrder: versionNo,
        createdBy: access.memberId ?? ownerMember?.id ?? 'local-owner',
      };
      await tx.itinerary.insert(toInsert);
      await tx.itinerary.setActiveVersion(planId, newId);
      await bumpPlan();
      await gcSnapshots(tx, planId, newId);
      return toInsert;
    });
  }

  return {
    async listVersions(planId: string): Promise<ItineraryVersionSummary[]> {
      await requireAccess(planId);
      const versions = await store.itinerary.listByPlan(planId);
      return versions
        .sort((a, b) => b.versionNo - a.versionNo)
        .map(toSummary);
    },

    async getBundle(planId: string): Promise<ItineraryBundle> {
      await requireAccess(planId);
      const details = (await store.itinerary.listByPlan(planId)).sort((a, b) => b.versionNo - a.versionNo);
      const versions = details.map(toSummary);
      const activeDetail = (await store.itinerary.findActive(planId)) ?? null;
      return {
        planId,
        versions,
        active: activeDetail ? toSummary(activeDetail) : null,
        activeDetail,
      };
    },

    async getVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail> {
      await requireAccess(planId);
      return requireDetail(planId, versionId);
    },

    async getActive(planId: string): Promise<ItineraryVersionDetail | null> {
      await requireAccess(planId);
      return (await store.itinerary.findActive(planId)) ?? null;
    },

    async saveVersion(
      planId: string,
      input: SaveItineraryVersionInput,
      existing?: WorkspaceStore,
    ): Promise<ItineraryVersionDetail> {
      return createVersion(
        planId,
        {
          ...(input.trip !== undefined ? { trip: input.trip } : {}),
          ...(input.ops !== undefined ? { ops: input.ops } : {}),
          source: input.source ?? 'manual',
          ...(input.importLevel ? { importLevel: input.importLevel } : {}),
          ...(input.note ? { note: input.note } : {}),
          ...(input.importReport !== undefined ? { importReport: input.importReport } : {}),
          ...(input.baseVersionId !== undefined ? { baseVersionId: input.baseVersionId } : {}),
          ...(input.mode ? { kind: input.mode } : {}),
          ...(input.expectedActiveVersionId !== undefined
            ? { expectedActiveVersionId: input.expectedActiveVersionId }
            : {}),
        },
        existing,
      );
    },

    async restoreVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail> {
      await requireAccess(planId, 'itinerary:write');
      const existing = await requireDetail(planId, versionId);
      if (existing.kind === 'snapshot') {
        throw new AppError('VALIDATION', '未封存的当前内容不能作为历史版本恢复');
      }
      return createVersion(planId, {
        trip: existing.trip,
        source: 'restore',
        note: `恢复自 v${existing.versionNo}`,
        baseVersionId: existing.id,
      });
    },

    async deleteVersion(planId: string, versionId: string): Promise<void> {
      const { plan } = await requireAccess(planId, 'itinerary:delete');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能删除行程版本，请先恢复');
      const existing = await requireDetail(planId, versionId);
      if (existing.kind === 'snapshot') {
        throw new AppError('VALIDATION', '未封存的当前内容不是历史版本，不能删除');
      }
      if (existing.isActive) throw new AppError('CONFLICT', '当前生效版本不能删除，请先切换到其他版本');
      const active = await store.itinerary.findActive(planId);
      if (active?.kind === 'snapshot' && active.derivedFromVersionId === existing.id) {
        throw new AppError('CONFLICT', '当前未封存内容基于该版本，不能删除');
      }
      const all = await store.itinerary.listByPlan(planId);
      if (all.length <= 1) throw new AppError('CONFLICT', '至少需要保留一个行程版本');
      await store.itinerary.deleteById(planId, versionId);
    },
  };
}
