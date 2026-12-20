import { renderTripHtml } from '@tripatlas/core/renderer';
import {
  compileStoredTrip,
  isTripV1,
  prepareStoredTrip,
  tripPlanContextFromTrip,
  type Trip,
} from '../trip/index.js';

import { AppError } from '../errors.js';
import type {
  DraftRecord,
  ExportResult,
  ImportResult,
  ItineraryImportLevel,
  ItineraryVersionDetail,
  Plan,
  RestoreResult,
  TemplateRecord,
  WorkspaceBackupPort,
  WorkspaceInfo,
  WorkspaceSnapshot,
} from '../domain/types.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { AttachmentFileStore } from '../ports/attachments.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import { clearAttachmentFiles } from './attachmentService.js';
import type { ItineraryService } from './itineraryService.js';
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

export function createWorkspaceService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  files?: AttachmentFileStore;
  workspaceName?: string;
  maintenance?: MaintenancePort;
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
      const run = async (): Promise<void> => {
        const current = await ensureInfo();
        const attachmentIds = deps.files
          ? (await store.attachments.listAll()).map((item) => item.id)
          : [];
        await store.clearAll();
        if (deps.files) await clearAttachmentFiles(attachmentIds, deps.files);
        const fresh: WorkspaceInfo = {
          ...current,
          createdAt: clock.nowIso(),
        };
        await store.meta.set('workspace', JSON.stringify(fresh));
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

function validateTripInput(trip: unknown): Trip {
  if (!isTripV1(trip)) throw new AppError('VALIDATION', '模板行程必须是 Trip v1 JSON');
  return trip;
}

export function createTemplateService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  plans: PlanService;
  itinerary: ItineraryService;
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
        const plan = await plans.create(
          {
            title: planName,
            origin: data.meta?.origin ?? '',
            destinations: Array.isArray(data.meta?.destinations) ? data.meta.destinations : [],
            ...(data.meta?.date_from ? { date_from: data.meta.date_from } : {}),
            ...(data.meta?.date_to ? { date_to: data.meta.date_to } : {}),
            travelers: Math.max(1, Number(data.meta?.travelers) || 1),
            preferences: {},
          },
          tx,
        );
        const trip: Trip = { ...template.trip, title: planName };
        const version = await itinerary.saveVersion(
          plan.id,
          {
            trip,
            source: 'manual',
            note: `来自模板「${template.name}」`,
          },
          tx,
        );
        return { plan, version };
      });
    },
  };
}

export interface ImportIntoPlanOptions {
  note?: string;
}

/** 解析粘贴/上传的 Trip v1 JSON（允许 ```json 围栏与 {trip:{...}} 包装）。 */
function parseTripV1Json(raw: string): { ok: true; trip: Trip } | { ok: false; message: string } {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence?.[1]) text = fence[1].trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: '不是合法的 JSON，请粘贴 Trip v1 JSON 行程' };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record['v'] !== 1 && record['trip'] && typeof record['trip'] === 'object') value = record['trip'];
  }
  if (!isTripV1(value)) return { ok: false, message: '仅支持 Trip v1 行程（v: 1）' };
  return { ok: true, trip: value };
}

export interface ImportIntoPlanResult {
  version: ItineraryVersionDetail;
  issues: ImportResult['issues'];
  mergeWarnings: string[];
  level: ItineraryImportLevel;
}

export interface DataService {
  exportHtml(planId: string, versionId?: string): Promise<ExportResult>;
  parseImport(raw: string): ImportResult;
  importIntoPlan(planId: string, raw: string, options?: ImportIntoPlanOptions): Promise<ImportIntoPlanResult>;
  exportBackup(): Promise<{ filename: string; json: string }>;
  restoreBackup(json: string): Promise<RestoreResult>;
  clearAllData(): Promise<void>;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function safeFilename(text: string): string {
  return text.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || '行程';
}

export function createDataService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  itinerary: ItineraryService;
  backup: WorkspaceBackupPort;
  files?: AttachmentFileStore;
  maintenance?: MaintenancePort;
}): DataService {
  const { store, clock, itinerary, backup } = deps;

  return {
    async exportHtml(planId: string, versionId?: string): Promise<ExportResult> {
      const version = versionId ? await itinerary.getVersion(planId, versionId) : await itinerary.getActive(planId);
      if (!version) throw new AppError('NOT_FOUND', '当前计划还没有可导出的行程');
      const html = renderTripHtml(version.data, { layout: 'standalone' });
      return {
        filename: `${safeFilename(version.data.title || version.title)}-v${version.versionNo}.html`,
        html,
        bytes: utf8ByteLength(html),
      };
    },

    parseImport(raw: string): ImportResult {
      const text = raw ?? '';
      if (!text.trim()) {
        return { ok: false, issues: [], message: '请粘贴 Trip v1 JSON 行程' };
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
          issues: compiled.validation.map((issue) => ({
            code: issue.code,
            severity: issue.severity,
            message: issue.message,
          })),
          summary: `${compiled.trip.days.length} 天 · ${Object.keys(compiled.trip.places).length} 地点`,
          message: '已识别为 Trip v1 行程',
        };
      } catch (error) {
        return {
          ok: false,
          issues: [],
          message: error instanceof Error ? error.message : '行程未通过 Trip v1 校验',
        };
      }
    },

    async importIntoPlan(planId: string, raw: string, options?: ImportIntoPlanOptions): Promise<ImportIntoPlanResult> {
      // 导入行程：计划读取、校验与保存版本必须处于同一事务。
      return store.transaction(async (tx) => {
        const plan = await tx.plans.findById(planId);
        if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
        if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能导入行程，请先恢复');
        const text = raw ?? '';
        if (!text.trim()) throw new AppError('VALIDATION', '请粘贴 Trip v1 JSON 行程');
        const parsed = parseTripV1Json(text);
        if (!parsed.ok) throw new AppError('VALIDATION', parsed.message);
        let prepared: ReturnType<typeof prepareStoredTrip>;
        try {
          prepared = prepareStoredTrip(parsed.trip, plan);
        } catch (error) {
          throw new AppError('VALIDATION', error instanceof Error ? error.message : '行程未通过 Trip v1 校验');
        }
        const level: ItineraryImportLevel = 'L0';
        const issues = prepared.validation.map((issue) => ({
          code: issue.code,
          severity: issue.severity,
          message: issue.message,
        }));
        const version = await itinerary.saveVersion(
          planId,
          {
            trip: prepared.trip,
            source: 'import',
            importLevel: level,
            note: optionalTrimmed(options?.note) ?? '导入 Trip v1 行程',
            importReport: { channel: 'json', level, issues, mergeWarnings: [] },
          },
          tx,
        );
        return { version, issues, mergeWarnings: [], level };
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
      if (!snapshot.tables || typeof snapshot.tables !== 'object') {
        throw new AppError('VALIDATION', '备份文件缺少数据表内容');
      }
      return backup.importSnapshot(parsed);
    },

    async clearAllData(): Promise<void> {
      const run = async (): Promise<void> => {
        const attachmentIds = deps.files
          ? (await store.attachments.listAll()).map((item) => item.id)
          : [];
        await store.clearAll();
        if (deps.files) await clearAttachmentFiles(attachmentIds, deps.files);
      };
      if (deps.maintenance) return deps.maintenance.runExclusive('clear', run);
      return run();
    },
  };
}

export type { DraftRecord };
