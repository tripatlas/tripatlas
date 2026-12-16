import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/shared/contract';
import { normalizeTripPayloadCrs, sanitizeTripPayload } from '@tripatlas/shared/itinerary';
import { derivePhasesForTrip } from '@tripatlas/shared/parser';
import type { Phase, TripData } from '@tripatlas/shared/types';

import { AppError } from '../errors.js';
import type {
  ItineraryBundle,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
  SaveItineraryVersionInput,
} from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';

export interface ItineraryService {
  listVersions(planId: string): Promise<ItineraryVersionSummary[]>;
  getBundle(planId: string): Promise<ItineraryBundle>;
  getVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail>;
  getActive(planId: string): Promise<ItineraryVersionDetail | null>;
  saveVersion(planId: string, input: SaveItineraryVersionInput): Promise<ItineraryVersionDetail>;
  restoreVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail>;
  deleteVersion(planId: string, versionId: string): Promise<void>;
}

function assertTripShape(trip: unknown): asserts trip is TripData {
  if (!trip || typeof trip !== 'object') throw new AppError('VALIDATION', '行程数据格式不正确');
  const data = trip as Partial<TripData>;
  if (typeof data.title !== 'string') throw new AppError('VALIDATION', '行程数据缺少标题');
  if (!Array.isArray(data.days)) throw new AppError('VALIDATION', '行程数据缺少每日安排');
  if (!Array.isArray(data.places)) throw new AppError('VALIDATION', '行程数据缺少地点列表');
  if (data.days.length > 60) throw new AppError('VALIDATION', '行程天数不能超过 60 天');
  if (data.days.some((day) => !day || typeof day !== 'object' || typeof day.day_no !== 'number')) {
    throw new AppError('VALIDATION', '行程每日安排格式不正确');
  }
}

function fnv1a(text: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function fingerprintTrip(trip: TripData): string {
  const text = JSON.stringify(trip);
  return `${fnv1a(text, 0x811c9dc5)}${fnv1a(text, 0x9e3779b9)}`;
}

function toSummary(detail: ItineraryVersionDetail): ItineraryVersionSummary {
  const { data: _data, phases: _phases, importReport: _report, ...summary } = detail;
  return summary;
}

function normalizeTrip(trip: TripData): TripData {
  const copy = { ...trip };
  copy.contract_version = typeof copy.contract_version === 'string' && copy.contract_version ? copy.contract_version : CONTRACT_VERSION;
  copy.renderer_version = typeof copy.renderer_version === 'string' && copy.renderer_version ? copy.renderer_version : RENDERER_VERSION;
  if (!copy.meta || typeof copy.meta !== 'object') copy.meta = {} as TripData['meta'];
  return copy;
}

function derivePhases(trip: TripData): Phase[] {
  try {
    return derivePhasesForTrip(trip);
  } catch {
    return [];
  }
}

export function createItineraryService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
}): ItineraryService {
  const { store, clock, ids } = deps;

  async function requireDetail(planId: string, versionId: string): Promise<ItineraryVersionDetail> {
    const detail = await store.itinerary.findById(planId, versionId);
    if (!detail) throw new AppError('NOT_FOUND', '行程版本不存在');
    return detail;
  }

  async function createVersion(
    planId: string,
    tripInput: TripData,
    options: {
      source: SaveItineraryVersionInput['source'];
      importLevel?: SaveItineraryVersionInput['importLevel'];
      note?: string;
      importReport?: unknown;
    },
    existing?: WorkspaceStore,
  ): Promise<ItineraryVersionDetail> {
    assertTripShape(tripInput);
    const sanitized = sanitizeTripPayload(tripInput as unknown as Record<string, unknown>);
    if (sanitized.unknownFields.length > 0) {
      throw new AppError('VALIDATION', `行程数据包含无法识别的字段：${sanitized.unknownFields.join('、')}`);
    }
    const activeStore = existing ?? store;
    const plan = await activeStore.plans.findById(planId);
    if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
    if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能保存行程，请先恢复');
    const trip = normalizeTrip(normalizeTripPayloadCrs(sanitized.payload) as unknown as TripData);
    const phases = derivePhases(trip);
    const now = clock.nowIso();
    const versionId = ids.newId();
    const note = options.note?.trim();
    const detail: ItineraryVersionDetail = {
      id: versionId,
      planId,
      versionNo: 0,
      source: options.source ?? 'manual',
      ...(options.importLevel ? { importLevel: options.importLevel } : {}),
      fingerprint: fingerprintTrip(trip),
      contractVersion: trip.contract_version,
      rendererVersion: trip.renderer_version,
      isActive: true,
      createdBy: 'local-owner',
      ...(note ? { note } : {}),
      createdAt: now,
      title: trip.title || plan.title,
      dayCount: trip.days.length,
      data: trip,
      phases,
      ...(options.importReport !== undefined ? { importReport: options.importReport } : {}),
    };

    const saved = await activeStore.transaction(async (tx) => {
      const currentPlan = await tx.plans.findById(planId);
      if (!currentPlan) throw new AppError('NOT_FOUND', '计划不存在');
      const maxNo = await tx.itinerary.maxVersionNo(planId);
      const versionNo = maxNo + 1;
      await tx.itinerary.deactivateAll(planId);
      const toInsert: ItineraryVersionDetail = { ...detail, versionNo };
      await tx.itinerary.insert(toInsert);
      await tx.plans.update({
        ...currentPlan,
        updated_at: now,
        revision: currentPlan.revision + 1,
      });
      return toInsert;
    });
    return saved;
  }

  return {
    async listVersions(planId: string): Promise<ItineraryVersionSummary[]> {
      const versions = await store.itinerary.listByPlan(planId);
      return versions
        .sort((a, b) => b.versionNo - a.versionNo)
        .map(toSummary);
    },

    async getBundle(planId: string): Promise<ItineraryBundle> {
      const plan = await store.plans.findById(planId);
      if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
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
      return requireDetail(planId, versionId);
    },

    async getActive(planId: string): Promise<ItineraryVersionDetail | null> {
      return (await store.itinerary.findActive(planId)) ?? null;
    },

    async saveVersion(planId: string, input: SaveItineraryVersionInput): Promise<ItineraryVersionDetail> {
      return createVersion(planId, input.trip, {
        source: input.source ?? 'manual',
        ...(input.importLevel ? { importLevel: input.importLevel } : {}),
        ...(input.note ? { note: input.note } : {}),
        ...(input.importReport !== undefined ? { importReport: input.importReport } : {}),
      });
    },

    async restoreVersion(planId: string, versionId: string): Promise<ItineraryVersionDetail> {
      const existing = await requireDetail(planId, versionId);
      return createVersion(planId, existing.data, {
        source: 'restore',
        note: `恢复自 v${existing.versionNo}`,
      });
    },

    async deleteVersion(planId: string, versionId: string): Promise<void> {
      const existing = await requireDetail(planId, versionId);
      if (existing.isActive) throw new AppError('CONFLICT', '当前生效版本不能删除，请先切换到其他版本');
      const all = await store.itinerary.listByPlan(planId);
      if (all.length <= 1) throw new AppError('CONFLICT', '至少需要保留一个行程版本');
      await store.itinerary.deleteById(planId, versionId);
    },
  };
}
