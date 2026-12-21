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
    },
    existing?: WorkspaceStore,
  ): Promise<ItineraryVersionDetail> {
    const activeStore = existing ?? store;
    const { plan, access } = await requireAccess(planId, 'itinerary:write', activeStore);
    if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能保存行程，请先恢复');

    const hasOps = Array.isArray(options.ops);
    if (hasOps === (options.trip !== undefined)) {
      throw new AppError('VALIDATION', '保存行程必须且只能提供 ops 或 trip 之一');
    }

    let rawTrip: Trip;
    if (hasOps) {
      const baseVersionId = options.baseVersionId ?? null;
      const base = baseVersionId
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
    }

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
    const now = clock.nowIso();
    const versionId = ids.newId();
    const note = options.note?.trim();
    const detail: ItineraryVersionDetail = {
      id: versionId,
      planId,
      versionNo: 0,
      source: options.source ?? 'manual',
      ...(options.importLevel ? { importLevel: options.importLevel } : {}),
      fingerprint: fingerprintTripData(view),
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
      ...(options.baseVersionId ? { derivedFromVersionId: options.baseVersionId } : {}),
    };

    const saved = await activeStore.transaction(async (tx) => {
      const currentPlan = await tx.plans.findById(planId);
      if (!currentPlan) throw new AppError('NOT_FOUND', '计划不存在');
      const maxNo = await tx.itinerary.maxVersionNo(planId);
      const versionNo = maxNo + 1;
      // created_by 统一为计划内成员 ID（未绑定空间为本地 owner 成员），不再写账号占位串。
      const ownerMember = (await tx.members.listByPlan(planId)).find(
        (member) => member.role === 'owner' && member.status === 'active',
      );
      const toInsert: ItineraryVersionDetail = {
        ...detail,
        versionNo,
        // 创建者统一为操作者对应的成员 ID；未绑定空间为本地 owner 成员。
        createdBy: access.memberId ?? ownerMember?.id ?? 'local-owner',
      };
      await tx.itinerary.insert(toInsert);
      await tx.itinerary.setActiveVersion(planId, versionId);
      await tx.plans.update({
        ...currentPlan,
        ...(prepared.origin_coords ? { origin_coords: prepared.origin_coords } : {}),
        updated_at: now,
        revision: currentPlan.revision + 1,
      });
      return toInsert;
    });
    return saved;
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
      const activeDetail = details.find((detail) => detail.isActive) ?? null;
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
        },
        existing,
      );
    },

    async restoreVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail> {
      await requireAccess(planId, 'itinerary:write');
      const existing = await requireDetail(planId, versionId);
      return createVersion(planId, {
        trip: existing.trip,
        source: 'restore',
        note: `恢复自 v${existing.versionNo}`,
      });
    },

    async deleteVersion(planId: string, versionId: string): Promise<void> {
      const { plan } = await requireAccess(planId, 'itinerary:delete');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能删除行程版本，请先恢复');
      const existing = await requireDetail(planId, versionId);
      if (existing.isActive) throw new AppError('CONFLICT', '当前生效版本不能删除，请先切换到其他版本');
      const all = await store.itinerary.listByPlan(planId);
      if (all.length <= 1) throw new AppError('CONFLICT', '至少需要保留一个行程版本');
      await store.itinerary.deleteById(planId, versionId);
    },
  };
}
