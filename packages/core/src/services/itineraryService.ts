import { CONTRACT_VERSION, RENDERER_VERSION, fingerprintTripData } from '@tripatlas/core/contract';
import { applyTripOps, prepareStoredTripWithGeometry, TripOpError, type Trip, type TripOp } from '../trip/index.js';

import { AppError } from '../errors.js';
import type {
  ItineraryArchiveKind,
  ItineraryArchiveTrigger,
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
  /** 列出命名存档与折叠展示的自动存档（最新在前）。 */
  listArchives(planId: string): Promise<ItineraryVersionSummary[]>;
  /** 将当前行程显式保存为命名存档，不改变当前行程。 */
  createArchive(planId: string, input: { name: string; note?: string }): Promise<ItineraryVersionDetail>;
  /** 将当前行程自动存档（用于草稿应用、存档恢复、导入覆盖、AI/MCP 直接写入前保护）。 */
  createAutoArchive(
    planId: string,
    trigger: ItineraryArchiveTrigger,
    existing?: WorkspaceStore,
  ): Promise<ItineraryVersionDetail | null>;
  /** 恢复存档为当前行程：先自动存档当前内容，再原子替换。 */
  restoreArchive(
    planId: string,
    archiveId: string,
  ): Promise<{ version: ItineraryVersionDetail; autoArchiveId: string | null }>;
  /** 将自动存档保留为命名存档（永久保留，不再被自动清理）。 */
  promoteAutoArchive(planId: string, archiveId: string, name: string): Promise<ItineraryVersionDetail>;
  /** 删除存档：仅创建者或计划所有者/管理员可删除。 */
  deleteArchive(planId: string, archiveId: string): Promise<void>;
}

/** 自动存档保留上限（最新 10 条）与最长保留期（30 天）。 */
export const AUTO_ARCHIVE_KEEP_LATEST = 10;
export const AUTO_ARCHIVE_MAX_AGE_DAYS = 30;

/** 自动存档原因的中文标签（同时用作折叠列表中的存档名）。 */
export const ARCHIVE_TRIGGER_LABELS: Readonly<Record<ItineraryArchiveTrigger, string>> = {
  draft_apply: '应用草稿前',
  archive_restore: '恢复存档前',
  import_overwrite: '导入覆盖前',
  ai_direct_write: 'AI 改写前',
  mcp_direct_write: 'MCP 修改前',
};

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

  function archiveAuthor(access: PlanOperatorAccess): string {
    return access.memberId ?? 'local-owner';
  }

  async function insertArchiveRow(
    tx: WorkspaceStore,
    planId: string,
    access: PlanOperatorAccess,
    active: ItineraryVersionDetail,
    archiveKind: ItineraryArchiveKind,
    archiveName: string,
    trigger?: ItineraryArchiveTrigger,
    note?: string,
  ): Promise<ItineraryVersionDetail> {
    const now = clock.nowIso();
    const archive: ItineraryVersionDetail = {
      ...active,
      id: ids.newId(),
      planId,
      kind: 'snapshot',
      versionNo: 0,
      displayOrder: 0,
      archiveKind,
      archiveName,
      ...(trigger ? { archiveTrigger: trigger } : {}),
      isActive: false,
      createdBy: archiveAuthor(access),
      createdAt: now,
      ...(note ? { note } : {}),
    };
    await tx.itinerary.insert(archive);
    return archive;
  }

  async function pruneAutoArchives(tx: WorkspaceStore, planId: string): Promise<void> {
    const cutoff = Date.parse(clock.nowIso()) - AUTO_ARCHIVE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const autos = (await tx.itinerary.listArchives(planId))
      .filter((archive) => archive.archiveKind === 'auto')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    for (let index = 0; index < autos.length; index += 1) {
      const archive = autos[index]!;
      if (index >= AUTO_ARCHIVE_KEEP_LATEST || Date.parse(archive.createdAt) < cutoff) {
        await tx.itinerary.deleteById(planId, archive.id);
      }
    }
  }

  function isNonEmptyTrip(trip: Trip): boolean {
    return trip.days.length > 0 || trip.title.trim().length > 0;
  }

  async function createAutoArchiveIn(
    tx: WorkspaceStore,
    planId: string,
    trigger: ItineraryArchiveTrigger,
  ): Promise<ItineraryVersionDetail | null> {
    const { access } = await requireAccess(planId, 'itinerary:write', tx);
    const active = await tx.itinerary.findActive(planId);
    if (!active || !isNonEmptyTrip(active.trip)) return null;
    const archive = await insertArchiveRow(
      tx,
      planId,
      access,
      active,
      'auto',
      ARCHIVE_TRIGGER_LABELS[trigger],
      trigger,
    );
    await pruneAutoArchives(tx, planId);
    return archive;
  }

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
      skipAutoArchive?: boolean;
    },
    existing?: WorkspaceStore,
  ): Promise<ItineraryVersionDetail> {
    const activeStore = existing ?? store;
    const { plan, access } = await requireAccess(planId, 'itinerary:write', activeStore);
    if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能保存行程，请先恢复');
    const requestedKind = options.kind ?? 'version';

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

    // 编号版本沿用显式基线；快照的基线在事务内统一解析为编号版本，避免写出无基线的非法快照。
    const normalizeBaselineId = (source: ItineraryVersionDetail | undefined): string | null => {
      if (!source) return null;
      return source.kind === 'snapshot' ? (source.derivedFromVersionId ?? null) : source.id;
    };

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
      kind: requestedKind,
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

      // 快照必须指向编号基线：先沿显式基线/当前快照的派生链上溯，再回退到本计划最新的编号版本；
      // 计划里没有任何编号版本时不能写出孤立快照，改为创建首个编号版本。
      const allVersions = await tx.itinerary.listByPlan(planId);
      const resolveSnapshotBaseline = (): string | null => {
        let cursor = options.baseVersionId ?? currentActive?.derivedFromVersionId ?? currentActive?.id ?? null;
        const seen = new Set<string>();
        for (let depth = 0; cursor && depth < 20 && !seen.has(cursor); depth += 1) {
          seen.add(cursor);
          const candidate = allVersions.find((item) => item.id === cursor);
          if (!candidate) break;
          if (candidate.kind !== 'snapshot') return candidate.id;
          cursor = candidate.derivedFromVersionId ?? null;
        }
        const numbered = allVersions
          .filter((item) => item.kind !== 'snapshot')
          .sort((a, b) => b.versionNo - a.versionNo);
        return numbered[0]?.id ?? null;
      };
      const snapshotBaselineId = requestedKind === 'snapshot' ? resolveSnapshotBaseline() : null;
      const kind: 'version' | 'snapshot' = snapshotBaselineId ? 'snapshot' : 'version';
      const baselineId = kind === 'snapshot' ? snapshotBaselineId : normalizeBaselineId(base);
      const versionBase: ItineraryVersionDetail = {
        ...baseDetail,
        kind,
        ...(baselineId ? { derivedFromVersionId: baselineId } : {}),
      };

      const bumpPlan = async (): Promise<void> => {
        await tx.plans.update({
          ...currentPlan,
          ...(prepared.origin_coords ? { origin_coords: prepared.origin_coords } : {}),
          updated_at: now,
          revision: currentPlan.revision + 1,
        });
      };

      // 导入覆盖与 AI/MCP 直接改写会跳过草稿流程，覆盖前先自动存档当前内容。
      const autoArchiveBeforeOverwrite = async (
        active: ItineraryVersionDetail | undefined,
        nextFingerprint: string,
        source: ItineraryVersionDetail['source'],
      ): Promise<void> => {
        if (options.skipAutoArchive) return;
        const trigger =
          source === 'import'
            ? 'import_overwrite'
            : source === 'ai'
              ? 'ai_direct_write'
              : null;
        if (!trigger || !active || active.fingerprint === nextFingerprint) return;
        if (!isNonEmptyTrip(active.trip)) return;
        await createAutoArchiveIn(tx, planId, trigger);
      };

      if (kind === 'snapshot') {
        const baseline = baselineId ? await tx.itinerary.findById(planId, baselineId) : undefined;
        // 改回基线内容：不新增快照，直接回到基线版本。
        if (baseline && fingerprint === baseline.fingerprint) {
          await tx.itinerary.setActiveVersion(planId, baseline.id);
          await bumpPlan();
          await gcSnapshots(tx, planId, baseline.id);
          const restored = await tx.itinerary.findActive(planId);
          return restored ?? { ...baseline, isActive: true };
        }
        if (currentActive?.kind === 'snapshot' && currentActive.fingerprint === fingerprint) {
          return currentActive;
        }
        await autoArchiveBeforeOverwrite(
          currentActive,
          fingerprint,
          options.source ?? 'manual',
        );
        const ownerMember = (await tx.members.listByPlan(planId)).find(
          (member) => member.role === 'owner' && member.status === 'active',
        );
        const toInsert: ItineraryVersionDetail = {
          ...versionBase,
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
      await autoArchiveBeforeOverwrite(
        currentActive,
        fingerprint,
        options.source ?? 'manual',
      );
      const maxNo = await tx.itinerary.maxVersionNo(planId);
      const versionNo = maxNo + 1;
      const ownerMember = (await tx.members.listByPlan(planId)).find(
        (member) => member.role === 'owner' && member.status === 'active',
      );
      const toInsert: ItineraryVersionDetail = {
        ...versionBase,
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
          ...(input.skipAutoArchive ? { skipAutoArchive: true } : {}),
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

    async listArchives(planId: string): Promise<ItineraryVersionSummary[]> {
      await requireAccess(planId);
      return (await store.itinerary.listArchives(planId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map(toSummary);
    },

    async createArchive(planId: string, input: { name: string; note?: string }): Promise<ItineraryVersionDetail> {
      const { plan, access } = await requireAccess(planId, 'itinerary:write');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能创建存档，请先恢复');
      const name = input.name?.trim();
      if (!name) throw new AppError('VALIDATION', '请填写存档名称');
      return store.transaction(async (tx) => {
        const active = await tx.itinerary.findActive(planId);
        if (!active) throw new AppError('VALIDATION', '当前还没有行程内容，无法创建存档');
        return insertArchiveRow(tx, planId, access, active, 'named', name, undefined, input.note);
      });
    },

    async createAutoArchive(
      planId: string,
      trigger: ItineraryArchiveTrigger,
      existing?: WorkspaceStore,
    ): Promise<ItineraryVersionDetail | null> {
      const target = existing ?? store;
      if (!existing) {
        return store.transaction((tx) => createAutoArchiveIn(tx, planId, trigger));
      }
      return createAutoArchiveIn(target, planId, trigger);
    },

    async restoreArchive(
      planId: string,
      archiveId: string,
    ): Promise<{ version: ItineraryVersionDetail; autoArchiveId: string | null }> {
      const { plan, access } = await requireAccess(planId, 'itinerary:write');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能恢复存档，请先恢复');
      return store.transaction(async (tx) => {
        const archive = await requireDetail(planId, archiveId, tx);
        if (!archive.archiveKind) throw new AppError('NOT_FOUND', '存档不存在');
        const active = await tx.itinerary.findActive(planId);
        if (active && active.fingerprint === archive.fingerprint) {
          return { version: active, autoArchiveId: null };
        }
        let autoArchiveId: string | null = null;
        if (active && isNonEmptyTrip(active.trip)) {
          const autoArchive = await insertArchiveRow(
            tx,
            planId,
            access,
            active,
            'auto',
            ARCHIVE_TRIGGER_LABELS.archive_restore,
            'archive_restore',
          );
          await pruneAutoArchives(tx, planId);
          autoArchiveId = autoArchive.id;
        }
        const version = await createVersion(
          planId,
          {
            trip: archive.trip,
            source: 'restore',
            note: `恢复存档「${archive.archiveName ?? '存档'}」`,
            ...(active ? { baseVersionId: active.id } : {}),
            kind: 'snapshot',
          },
          tx,
        );
        return { version, autoArchiveId };
      });
    },

    async promoteAutoArchive(planId: string, archiveId: string, name: string): Promise<ItineraryVersionDetail> {
      const { plan } = await requireAccess(planId, 'itinerary:write');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能修改存档，请先恢复');
      const trimmed = name?.trim();
      if (!trimmed) throw new AppError('VALIDATION', '请填写存档名称');
      return store.transaction(async (tx) => {
        const archive = await requireDetail(planId, archiveId, tx);
        if (archive.archiveKind !== 'auto') {
          throw new AppError('VALIDATION', '只有自动存档可以保留为命名存档');
        }
        const promoted: ItineraryVersionDetail = {
          ...archive,
          archiveKind: 'named',
          archiveName: trimmed,
          archiveTrigger: undefined,
        };
        delete (promoted as { archiveTrigger?: ItineraryArchiveTrigger }).archiveTrigger;
        await tx.itinerary.update(promoted);
        return promoted;
      });
    },

    async deleteArchive(planId: string, archiveId: string): Promise<void> {
      const { plan, access } = await requireAccess(planId);
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能删除存档，请先恢复');
      const archive = await requireDetail(planId, archiveId);
      if (!archive.archiveKind) throw new AppError('NOT_FOUND', '存档不存在');
      const isOwnerOrAdmin = access.role === 'owner' || access.role === 'admin';
      const isCreator = access.memberId !== undefined && archive.createdBy === access.memberId;
      if (!isOwnerOrAdmin && !isCreator) {
        throw new AppError('FORBIDDEN', '只有存档创建者或计划所有者/管理员可以删除存档');
      }
      await store.itinerary.deleteById(planId, archiveId);
    },
  };
}
