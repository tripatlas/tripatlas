import { createEmptyTrip, CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core/contract';
import { normalizeTripCrs } from '@tripatlas/core/geo';
import { mergeImportedTrip } from '@tripatlas/core/merge';
import { parseImport, type AutoFixActionId } from '@tripatlas/core/parser';
import { renderTripHtml } from '@tripatlas/core/renderer';
import type { TripData } from '@tripatlas/core/types';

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
  TripData as TripDataType,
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
  createFromTrip(name: string, data: TripData): Promise<TemplateRecord>;
  rename(templateId: string, name: string): Promise<TemplateRecord>;
  remove(templateId: string): Promise<void>;
  instantiate(templateId: string, name?: string): Promise<{ plan: Plan; version: ItineraryVersionDetail }>;
}

function validateTripInput(trip: unknown): TripData {
  if (!trip || typeof trip !== 'object') throw new AppError('VALIDATION', '模板行程数据格式不正确');
  const data = trip as Partial<TripData>;
  if (typeof data.title !== 'string' || !Array.isArray(data.days) || !Array.isArray(data.places)) {
    throw new AppError('VALIDATION', '模板行程数据缺少必要字段');
  }
  return data as TripData;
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

  async function insertTemplate(name: string, data: TripData): Promise<TemplateRecord> {
    const normalized = requireNonEmpty(name, '模板名称不能为空');
    if (normalized.length > 60) throw new AppError('VALIDATION', '模板名称不能超过 60 字');
    const now = clock.nowIso();
    const record: TemplateRecord = {
      id: ids.newId(),
      name: normalized,
      data: normalizeTripCrs(data) as TripData,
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
      return insertTemplate(name, active.data);
    },

    async createFromTrip(name: string, data: TripData): Promise<TemplateRecord> {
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
        const data = normalizeTripCrs(template.data) as TripData;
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
        const trip: TripData = { ...data, title: planName };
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
  applyFixes?: AutoFixActionId[];
  note?: string;
}

export interface ImportIntoPlanResult {
  version: ItineraryVersionDetail;
  issues: ImportResult['issues'];
  mergeWarnings: string[];
  level: ItineraryImportLevel;
}

export interface DataService {
  exportHtml(planId: string, versionId?: string): Promise<ExportResult>;
  parseImport(raw: string, options?: { applyFixes?: AutoFixActionId[] }): ImportResult;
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

    parseImport(raw: string, options?: { applyFixes?: AutoFixActionId[] }): ImportResult {
      const text = raw ?? '';
      if (!text.trim()) {
        return { ok: false, issues: [], message: '请粘贴要导入的行程内容（HTML / JSON / 文本）' };
      }
      const parsed = parseImport(text, options?.applyFixes ? { applyFixes: options.applyFixes } : {});
      const trip = parsed.payload?.trip;
      const issues = parsed.issues.map((issue) => ({
        code: issue.code,
        severity: issue.severity,
        message: issue.message,
        ...(issue.autoFix ? { autoFixAction: issue.autoFix.actionId, autoFixLabel: issue.autoFix.label } : {}),
      }));
      if (!parsed.recognizable || !trip) {
        return {
          ok: false,
          issues,
          ...(parsed.summary ? { summary: `${parsed.summary.days} 天 / ${parsed.summary.places} 地点` } : {}),
          message: parsed.rejection?.reason ?? '未识别到可导入的行程，请检查内容是否包含行程数据或 TRIP-DATA 区块',
        };
      }
      return {
        ok: true,
        trip,
        issues,
        summary: `${trip.days.length} 天 · ${trip.places.length} 地点 · ${trip.budget_items.length} 条预算`,
        message: `已识别为 ${parsed.level} 级导入内容`,
      };
    },

    async importIntoPlan(planId: string, raw: string, options?: ImportIntoPlanOptions): Promise<ImportIntoPlanResult> {
      // 导入行程：计划读取、校验、解析合并与保存版本必须处于同一事务。
      return store.transaction(async (tx) => {
        const plan = await tx.plans.findById(planId);
        if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
        if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能导入行程，请先恢复');
        const text = raw ?? '';
        if (!text.trim()) throw new AppError('VALIDATION', '请粘贴要导入的行程内容');
        const parsed = parseImport(text, options?.applyFixes ? { applyFixes: options.applyFixes } : {});
        const payloadTrip = parsed.payload?.trip;
        if (!parsed.recognizable || !payloadTrip) {
          throw new AppError(
            'VALIDATION',
            parsed.rejection?.reason ?? '未识别到可导入的行程，请检查内容',
          );
        }
        const merged = mergeImportedTrip(
          {
            title: plan.title,
            origin: plan.origin,
            destinations: plan.destinations,
            travelers: plan.travelers,
            ...(plan.date_from ? { date_from: plan.date_from } : {}),
            ...(plan.date_to ? { date_to: plan.date_to } : {}),
          },
          payloadTrip,
        );
        const trip = normalizeTripCrs(merged.trip) as TripData;
        const level = parsed.level as ItineraryImportLevel;
        const version = await itinerary.saveVersion(
          planId,
          {
            trip,
            source: 'import',
            importLevel: level,
            note: optionalTrimmed(options?.note) ?? `导入行程（${level}）`,
            importReport: {
              channel: parsed.channel,
              level,
              issues: parsed.issues,
              mergeWarnings: merged.warnings,
            },
          },
          tx,
        );
        return {
          version,
          issues: parsed.issues.map((issue) => ({
            code: issue.code,
            severity: issue.severity,
            message: issue.message,
          })),
          mergeWarnings: merged.warnings,
          level,
        };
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
      if (snapshot.formatVersion !== 1 && snapshot.formatVersion !== 2) {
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

export function createEmptyLocalTrip(title = '我的行程'): TripDataType {
  const trip = createEmptyTrip(title);
  return {
    ...trip,
    contract_version: CONTRACT_VERSION || trip.contract_version,
    renderer_version: RENDERER_VERSION || trip.renderer_version,
  };
}

export type { DraftRecord };
