import {
  buildReusableRoute,
  compileStoredTrip,
  isTripV1,
  mergeTripIssues,
  prepareStoredTripWithGeometry,
  routeEndDate,
  tripPlanContextFromTrip,
  type Trip,
  type TripIssue,
} from '../trip/index.js';

import { validateWorkspaceBackupTables } from '../backupSchema.js';
import { AppError, workspaceCommittedPending } from '../errors.js';
import type {
  DraftRecord,
  ImportResult,
  ItineraryImportLevel,
  ItineraryVersionDetail,
  Plan,
  PlanForm,
  RestoreResult,
  TemplateRecord,
  WorkspaceBackupPort,
  WorkspaceInfo,
  WorkspaceSnapshot,
} from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { PlaceGeocoderPort } from '../ports/geocoder.js';
import { withAttachmentFileLock, type AttachmentFileStore } from '../ports/attachments.js';
import type { WorkspaceResetPort, WorkspaceStore } from '../ports/workspace.js';
import type { ItineraryService } from './itineraryService.js';
import {
  loadWorkspaceOperatorBinding,
  planOperatorCan,
  resolvePlanOperator,
  resolvePlanOperatorForBinding,
  type OperatorBindingProvider,
  type WorkspaceOperatorBinding,
} from './operatorContext.js';
import type { PlanService } from './planService.js';
import { optionalTrimmed, requireNonEmpty } from './validation.js';

export interface WorkspaceService {
  info(): Promise<WorkspaceInfo>;
  rename(name: string): Promise<WorkspaceInfo>;
  deleteAllData(): Promise<void>;
}

/** 维护闸门端口：备份/恢复/清空等独占操作期间取消并等待同步、UI 只读。 */
export interface MaintenancePort {
  runExclusive<T>(reason: string, fn: () => Promise<T>): Promise<T>;
}

type WorkspaceAdminAction = 'workspace:delete' | 'workspace:restore';

interface WorkspaceResetDeps {
  workspaceReset?: WorkspaceResetPort;
  /** @deprecated 改用支持持久收尾的 workspaceReset 和备份端口；最早在 2.0.0 移除。 */
  prepareSyncCredentialCleanup?: () => Promise<() => Promise<void>>;
}

function workspaceOwnerRequired(
  action: WorkspaceAdminAction,
  binding: WorkspaceOperatorBinding,
  planId: string | null,
  role: string | null,
): AppError {
  return new AppError('FORBIDDEN', '仅空间拥有者可以执行该操作', {
    reason: 'workspace_owner_required',
    action,
    ...(planId ? { planId } : {}),
    role,
    bindingState: binding.state,
    readOnly: false,
  });
}

/**
 * 清空、删除全部数据与恢复备份是空间级破坏性操作：未绑定空间由本地 owner 执行；
 * 已绑定空间要求当前账号不处于只读状态，且本库自有计划均由该账号担任 owner。
 * 共享副本（`sharedMemberIdByPlan`）属于其他账号的计划库，不参与本地空间归属判断。
 */
async function requireWorkspaceOwner(
  store: WorkspaceStore,
  action: WorkspaceAdminAction,
  operatorBinding?: OperatorBindingProvider,
): Promise<void> {
  const binding = await loadWorkspaceOperatorBinding(store.operatorBinding ?? operatorBinding);
  if (binding.readOnly) {
    throw new AppError('FORBIDDEN', '当前角色或只读状态不能执行该操作', {
      reason: 'operator_action_denied',
      action,
      role: null,
      bindingState: binding.state,
      readOnly: true,
    });
  }
  if (binding.state !== 'bound') return;
  const accountId = typeof binding.accountId === 'string' ? binding.accountId.trim() : '';
  if (!accountId) throw workspaceOwnerRequired(action, binding, null, null);
  const sharedPlanIds = binding.sharedMemberIdByPlan ?? {};
  for (const plan of await store.plans.list(true)) {
    if (Object.prototype.hasOwnProperty.call(sharedPlanIds, plan.id)) continue;
    const members = await store.members.listByPlan(plan.id);
    const access = resolvePlanOperatorForBinding(plan.id, members, binding);
    if (!access.canRead || access.role !== 'owner') {
      throw workspaceOwnerRequired(action, binding, plan.id, access.role);
    }
  }
}

/** 无持久化清空端口的宿主也需要区分提交前后的失败。 */
async function clearWorkspace(
  deps: WorkspaceResetDeps & { store: WorkspaceStore; files?: AttachmentFileStore },
  workspace?: WorkspaceInfo,
): Promise<void> {
  if (deps.workspaceReset) return deps.workspaceReset.clear(workspace);
  const { store, files } = deps;
  const run = async (): Promise<void> => {
    const cleanup = await deps.prepareSyncCredentialCleanup?.();
    const attachmentIds = files ? await files.listIds() : [];
    await store.transaction(async (tx) => {
      await tx.clearAll();
      if (workspace) await tx.meta.set('workspace', JSON.stringify(workspace));
    });
    const results = await Promise.allSettled([
      (async () => { if (files) for (const id of attachmentIds) await files.delete(id); })(),
      (async () => { await cleanup?.(); })(),
    ]);
    if (results.some((result) => result.status === 'rejected')) throw workspaceCommittedPending('clear');
  };
  return files ? withAttachmentFileLock(files, run) : run();
}

export function createWorkspaceService(deps: WorkspaceResetDeps & {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  files?: AttachmentFileStore;
  workspaceName?: string;
  maintenance?: MaintenancePort;
  /** 空间操作者绑定提供器；未注入视为未绑定本地 owner 空间。 */
  operatorBinding?: OperatorBindingProvider;
}): WorkspaceService {
  const { store, clock, ids } = deps;

  async function ensureInfo(): Promise<WorkspaceInfo> {
    const raw = await store.meta.get('workspace');
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as WorkspaceInfo;
        if (parsed && parsed.id && parsed.name) return { ...parsed, mode: 'local' };
      } catch {
        // 损坏的元数据在下方重新创建
      }
    }
    const info: WorkspaceInfo = {
      id: ids.newId(),
      name: deps.workspaceName?.trim() || '我的旅行空间',
      createdAt: clock.nowIso(),
      mode: 'local',
    };
    await store.meta.set('workspace', JSON.stringify(info));
    return info;
  }

  return {
    async info(): Promise<WorkspaceInfo> {
      return ensureInfo();
    },

    async rename(name: string): Promise<WorkspaceInfo> {
      const current = await ensureInfo();
      const normalized = requireNonEmpty(name, '空间名称不能为空');
      if (normalized.length > 40) throw new AppError('VALIDATION', '空间名称不能超过 40 字');
      const next: WorkspaceInfo = { ...current, name: normalized };
      await store.meta.set('workspace', JSON.stringify(next));
      return next;
    },

    async deleteAllData(): Promise<void> {
      await requireWorkspaceOwner(store, 'workspace:delete', deps.operatorBinding);
      const run = async (): Promise<void> => {
        const current = await ensureInfo();
        await clearWorkspace(deps, {
          ...current,
          createdAt: clock.nowIso(),
        });
      };
      if (deps.maintenance) return deps.maintenance.runExclusive('clear', run);
      return run();
    },
  };
}

export interface TemplateService {
  list(): Promise<TemplateRecord[]>;
  createFromPlan(planId: string, name: string): Promise<TemplateRecord>;
  createFromTrip(name: string, data: Trip): Promise<TemplateRecord>;
  rename(templateId: string, name: string): Promise<TemplateRecord>;
  remove(templateId: string): Promise<void>;
  instantiate(templateId: string, name?: string): Promise<{ plan: Plan; version: ItineraryVersionDetail }>;
}

async function createPlanWithFirstVersion(
  tx: WorkspaceStore,
  plans: PlanService,
  itinerary: ItineraryService,
  form: PlanForm,
  trip: Trip,
  options: { note?: string; operatorBinding?: OperatorBindingProvider },
): Promise<{ plan: Plan; version: ItineraryVersionDetail }> {
  const plan = await plans.create(form, tx);
  const binding = await loadWorkspaceOperatorBinding(tx.operatorBinding ?? options.operatorBinding);
  const owner = binding.state === 'bound' && !binding.memberIdByPlan?.[plan.id]
    ? (await tx.members.listByPlan(plan.id)).find((member) => member.role === 'owner' && member.status === 'active')
    : undefined;
  const version = await itinerary.saveVersion(
    plan.id,
    { trip: { ...trip, title: plan.title }, source: 'manual', ...(options.note ? { note: options.note } : {}) },
    owner ? {
      ...tx,
      // 已绑定空间在提交时才登记新计划的 owner 映射；首版保存只在事务内先使用这名新成员。
      operatorBinding: () => ({ ...binding, memberIdByPlan: { ...binding.memberIdByPlan, [plan.id]: owner.id } }),
    } : tx,
  );
  return { plan, version };
}

export function createRoutePlanService(deps: {
  store: WorkspaceStore;
  plans: PlanService;
  itinerary: ItineraryService;
  operatorBinding?: OperatorBindingProvider;
}): (input: { title: string; dateFrom: string; trip: Trip }) => Promise<Plan> {
  return async ({ title, dateFrom, trip }) => {
    if (!isTripV1(trip)) throw new AppError('VALIDATION', '路线必须是有效的行程');
    let dateTo: string;
    let route: Trip;
    try {
      dateTo = routeEndDate(dateFrom, trip.days.length);
      route = buildReusableRoute(trip, { title, includeBudget: true, includeDescriptions: true });
    } catch (error) {
      throw new AppError('VALIDATION', error instanceof Error ? error.message : '路线日期无效');
    }
    return deps.store.transaction(async (tx) => {
      const context = tripPlanContextFromTrip(route);
      const { plan } = await createPlanWithFirstVersion(
        tx, deps.plans, deps.itinerary, {
          title,
          origin: context.origin,
          destinations: context.destinations,
          date_from: dateFrom,
          date_to: dateTo,
          travelers: 1,
          preferences: {},
        },
        route,
        deps,
      );
      return plan;
    });
  };
}

function validateTripInput(trip: unknown): Trip {
  if (!isTripV1(trip)) throw new AppError('VALIDATION', '模板必须是有效的行程 JSON');
  return trip;
}

export function createTemplateService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  plans: PlanService;
  itinerary: ItineraryService;
  operatorBinding?: OperatorBindingProvider;
}): TemplateService {
  const { store, clock, ids, plans, itinerary } = deps;

  async function requireTemplate(templateId: string): Promise<TemplateRecord> {
    const template = await store.templates.findById(templateId);
    if (!template) throw new AppError('NOT_FOUND', '模板不存在');
    return template;
  }

  async function insertTemplate(name: string, tripInput: Trip): Promise<TemplateRecord> {
    const normalized = requireNonEmpty(name, '模板名称不能为空');
    if (normalized.length > 60) throw new AppError('VALIDATION', '模板名称不能超过 60 字');
    let compiled: ReturnType<typeof compileStoredTrip>;
    try {
      compiled = compileStoredTrip(tripInput, tripPlanContextFromTrip(tripInput));
    } catch (error) {
      throw new AppError('VALIDATION', error instanceof Error ? error.message : '模板行程数据未通过校验');
    }
    const now = clock.nowIso();
    const record: TemplateRecord = {
      id: ids.newId(),
      name: normalized,
      trip: compiled.trip,
      data: compiled.view,
      createdAt: now,
      updatedAt: now,
    };
    await store.templates.insert(record);
    return record;
  }

  return {
    async list(): Promise<TemplateRecord[]> {
      const list = await store.templates.list();
      return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async createFromPlan(planId: string, name: string): Promise<TemplateRecord> {
      const active = await itinerary.getActive(planId);
      if (!active) throw new AppError('VALIDATION', '当前计划还没有行程，无法存为模板');
      return insertTemplate(name, active.trip);
    },

    async createFromTrip(name: string, data: Trip): Promise<TemplateRecord> {
      return insertTemplate(name, validateTripInput(data));
    },

    async rename(templateId: string, name: string): Promise<TemplateRecord> {
      const existing = await requireTemplate(templateId);
      const normalized = requireNonEmpty(name, '模板名称不能为空');
      const updated: TemplateRecord = { ...existing, name: normalized, updatedAt: clock.nowIso() };
      await store.templates.update(updated);
      return updated;
    },

    async remove(templateId: string): Promise<void> {
      await requireTemplate(templateId);
      await store.templates.deleteById(templateId);
    },

    async instantiate(templateId: string, name?: string): Promise<{ plan: Plan; version: ItineraryVersionDetail }> {
      // 模板实例化：读取模板、创建计划与保存行程必须处于同一事务。
      return store.transaction(async (tx) => {
        const template = await tx.templates.findById(templateId);
        if (!template) throw new AppError('NOT_FOUND', '模板不存在');
        const data = template.data;
        const planName = optionalTrimmed(name) ?? template.name;
        return createPlanWithFirstVersion(
          tx, plans, itinerary, {
            title: planName,
            origin: data.meta?.origin ?? '',
            destinations: Array.isArray(data.meta?.destinations) ? data.meta.destinations : [],
            ...(data.meta?.date_from ? { date_from: data.meta.date_from } : {}),
            ...(data.meta?.date_to ? { date_to: data.meta.date_to } : {}),
            travelers: Math.max(1, Number(data.meta?.travelers) || 1),
            preferences: {},
          },
          template.trip,
          { ...deps, note: `来自模板「${template.name}」` },
        );
      });
    },
  };
}

export interface ImportIntoPlanOptions {
  note?: string;
}

/** 解析粘贴/上传的行程 JSON（允许 ```json 围栏与 {trip:{...}} 包装）。 */
function parseTripV1Json(raw: string): { ok: true; trip: Trip } | { ok: false; message: string } {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence?.[1]) text = fence[1].trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: '不是合法的 JSON，请粘贴行程 JSON' };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record['v'] !== 1 && record['trip'] && typeof record['trip'] === 'object') value = record['trip'];
  }
  if (!isTripV1(value)) return { ok: false, message: '仅支持行程（v: 1）' };
  const places: Record<string, Trip['places'][string]> = {};
  for (const [id, place] of Object.entries(value.places)) {
    if (!place || typeof place !== 'object') {
      places[id] = place;
      continue;
    }
    const coords = place.coords;
    places[id] = coords && typeof coords === 'object' && !Array.isArray(coords)
      ? { ...place, coords: { ...(coords as unknown as Record<string, unknown>), source: 'import' } as Trip['places'][string]['coords'] }
      : place;
  }
  return { ok: true, trip: { ...value, places } };
}

export interface ImportIntoPlanResult {
  version: ItineraryVersionDetail;
  issues: TripIssue[];
  geometry?: import('../trip/diagnostics.js').TripGeometrySummary;
  origin_state?: import('../trip/diagnostics.js').TripDiagnostics['origin_state'];
  mergeWarnings: string[];
  level: ItineraryImportLevel;
}

export interface DataService {
  parseImport(raw: string): ImportResult;
  importIntoPlan(planId: string, raw: string, options?: ImportIntoPlanOptions): Promise<ImportIntoPlanResult>;
  exportBackup(): Promise<{ filename: string; json: string }>;
  restoreBackup(json: string): Promise<RestoreResult>;
  clearAllData(): Promise<void>;
}

export function createDataService(deps: WorkspaceResetDeps & {
  store: WorkspaceStore;
  clock: Clock;
  itinerary: ItineraryService;
  backup: WorkspaceBackupPort;
  files?: AttachmentFileStore;
  maintenance?: MaintenancePort;
  /** 空间操作者绑定提供器；未注入视为未绑定本地 owner 空间。 */
  operatorBinding?: OperatorBindingProvider;
  placeGeocoder?: PlaceGeocoderPort | null;
  geocodingMinConfidence?: number;
}): DataService {
  const { store, clock, itinerary, backup } = deps;

  return {
    parseImport(raw: string): ImportResult {
      const text = raw ?? '';
      if (!text.trim()) {
        return { ok: false, issues: [], message: '请粘贴行程 JSON' };
      }
      const parsed = parseTripV1Json(text);
      if (!parsed.ok) {
        return { ok: false, issues: [], message: parsed.message };
      }
      try {
        const compiled = compileStoredTrip(parsed.trip, tripPlanContextFromTrip(parsed.trip));
        return {
          ok: true,
          trip: compiled.view,
          issues: compiled.diagnostics.issues,
          summary: `${compiled.trip.days.length} 天 · ${Object.keys(compiled.trip.places).length} 地点`,
          message: '已识别为行程',
        };
      } catch (error) {
        return {
          ok: false,
          issues: [],
          message: error instanceof Error ? error.message : '行程校验未通过',
        };
      }
    },

    async importIntoPlan(planId: string, raw: string, options?: ImportIntoPlanOptions): Promise<ImportIntoPlanResult> {
      // 导入行程：计划读取、校验与保存版本必须处于同一事务。
      return store.transaction(async (tx) => {
        const plan = await tx.plans.findById(planId);
        if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
        const members = await tx.members.listByPlan(planId);
        const access = await resolvePlanOperator(
          planId,
          members,
          tx.operatorBinding ?? deps.operatorBinding,
        );
        if (!access.canRead) {
          throw new AppError('FORBIDDEN', '当前账号没有访问该计划的权限', {
            reason: 'plan_not_visible',
            bindingState: access.bindingState,
          });
        }
        if (!planOperatorCan(access, 'itinerary:write')) {
          throw new AppError('FORBIDDEN', '当前角色或只读状态不能执行该操作', {
            reason: 'operator_action_denied',
            action: 'itinerary:write',
            role: access.role,
            bindingState: access.bindingState,
            readOnly: access.readOnly,
          });
        }
        if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能导入行程，请先恢复');
        const text = raw ?? '';
        if (!text.trim()) throw new AppError('VALIDATION', '请粘贴行程 JSON');
        const parsed = parseTripV1Json(text);
        if (!parsed.ok) throw new AppError('VALIDATION', parsed.message);
        let prepared: Awaited<ReturnType<typeof prepareStoredTripWithGeometry>>;
        try {
          prepared = await prepareStoredTripWithGeometry(parsed.trip, plan, {
            geocoder: deps.placeGeocoder ?? null,
            ...(deps.geocodingMinConfidence !== undefined
              ? { minConfidence: deps.geocodingMinConfidence }
              : {}),
          });
        } catch (error) {
          throw new AppError('VALIDATION', error instanceof Error ? error.message : '行程校验未通过');
        }
        if (prepared.origin_coords) {
          await tx.plans.update({ ...plan, origin_coords: prepared.origin_coords });
        }
        const level: ItineraryImportLevel = 'L0';
        const diagnostics = prepared.diagnostics;
        const issues = mergeTripIssues(diagnostics.issues);
        const version = await itinerary.saveVersion(
          planId,
          {
            trip: prepared.trip,
            source: 'import',
            importLevel: level,
            note: optionalTrimmed(options?.note) ?? '导入行程',
            importReport: {
              channel: 'json',
              level,
              issues,
              geometry: diagnostics.geometry,
              origin_state: diagnostics.origin_state,
              mergeWarnings: [],
            },
          },
          tx,
        );
        return { version, issues, geometry: diagnostics.geometry, origin_state: diagnostics.origin_state, mergeWarnings: [], level };
      });
    },

    async exportBackup(): Promise<{ filename: string; json: string }> {
      const snapshot = await backup.exportSnapshot();
      const stamp = clock.nowIso().replace(/[:.]/g, '-').slice(0, 19);
      return {
        filename: `tripatlas-backup-${stamp}.json`,
        json: JSON.stringify(snapshot, null, 2),
      };
    },

    async restoreBackup(json: string): Promise<RestoreResult> {
      await requireWorkspaceOwner(store, 'workspace:restore', deps.operatorBinding);
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        throw new AppError('VALIDATION', '备份文件不是有效的 JSON');
      }
      if (!parsed || typeof parsed !== 'object') throw new AppError('VALIDATION', '备份文件格式不正确');
      const snapshot = parsed as Partial<WorkspaceSnapshot>;
      if (snapshot.format !== 'tripatlas-local-backup') {
        throw new AppError('VALIDATION', '这不是 TriAtlas 本地备份文件');
      }
      if (snapshot.formatVersion !== 2) {
        throw new AppError('VALIDATION', `不支持的备份版本：${String(snapshot.formatVersion)}`);
      }
      try {
        validateWorkspaceBackupTables(snapshot.tables);
      } catch (error) {
        throw new AppError(
          'VALIDATION',
          error instanceof Error ? error.message : '备份文件数据表格式不正确',
        );
      }
      if (deps.workspaceReset || !deps.prepareSyncCredentialCleanup) return backup.importSnapshot(parsed);
      const cleanup = await deps.prepareSyncCredentialCleanup();
      let result: RestoreResult;
      try {
        result = await backup.importSnapshot(parsed);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'WORKSPACE_COMMITTED_PENDING') {
          // 旧端口无持久化能力，但不能因附件失败跳过这次已提交操作的凭证清理。
          try { await cleanup(); } catch { /* 保留已提交待收尾错误。 */ }
        }
        throw error;
      }
      try {
        await cleanup();
      } catch {
        throw workspaceCommittedPending('restore');
      }
      return result;
    },

    async clearAllData(): Promise<void> {
      await requireWorkspaceOwner(store, 'workspace:delete', deps.operatorBinding);
      const run = async (): Promise<void> => {
        await clearWorkspace(deps);
      };
      if (deps.maintenance) return deps.maintenance.runExclusive('clear', run);
      return run();
    },
  };
}

export type { DraftRecord };
