/**
 * 已绑定计划历史漂移修复：把旧表（SQL）中绕过命令层写入的行程版本与生效指针反向补齐到同步寄存器。
 *
 * 背景：早期存档恢复 / 草稿应用路由对已绑定计划直接写 `itinerary_versions` 与
 * `plans.active_version_id`，没有同步更新 `MergeState` 寄存器，导致后续 `version.create`
 * 命令持续以 `active_version_mismatch` 拒绝保存。本模块通过命令层生成一条合法操作补齐寄存器，
 * 再交由物化器保持旧表与投影一致；只补充缺失寄存器，不覆盖已有寄存器内容。
 */
import {
  CONTRACT_VERSION,
  RENDERER_VERSION,
} from '@tripatlas/core';
import {
  ITINERARY_ARCHIVE_KINDS,
  ITINERARY_ARCHIVE_TRIGGERS,
  ITINERARY_IMPORT_LEVELS,
  ITINERARY_VERSION_SOURCES,
  itineraryVersionRegisterPath,
  planRegisterPath,
  type ItineraryArchiveKind,
  type ItineraryArchiveTrigger,
  type ItineraryImportLevel,
  type ItineraryVersionContentValue,
  type ItineraryVersionSource,
} from '@tripatlas/sync';

import type { Database } from '../../db/driver/types.js';
import type { Logger } from '../../logger.js';
import { AppError } from '../../lib/errors.js';
import { executeBoundCommand, type BoundCommandActor, type BoundCommandContext } from './commandRunner.js';

type SqlRow = Record<string, unknown>;

const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return fallback;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function registerStatus(ctx: BoundCommandContext, register: string): string {
  const entry = ctx.projection.registers[register];
  return entry?.status ?? 'absent';
}

/** 在 SQL 版本行里沿派生链路找到有效编号版本；找不到时返回 null。 */
function resolveNumberedBaseFromRows(rows: SqlRow[], startId: string | null): string | null {
  const byId = new Map(rows.map((row) => [String(row['id']), row]));
  let cursor = startId;
  const seen = new Set<string>();
  for (let depth = 0; cursor && depth < 20 && !seen.has(cursor); depth += 1) {
    seen.add(cursor);
    const row = byId.get(cursor);
    if (!row) break;
    if (row['kind'] !== 'snapshot') return cursor;
    cursor = text(row['derived_from_version_id']);
  }
  for (const row of rows) {
    if (row['kind'] !== 'snapshot' && row['deleted_at'] == null) return String(row['id']);
  }
  return null;
}

function buildContentFromRow(
  row: SqlRow,
  rows: SqlRow[],
  planName: string,
): ItineraryVersionContentValue {
  const id = String(row['id']);
  const data = asObject(parseJson(row['data_json'], {})) ?? {};
  const phasesRaw = parseJson(row['phases_json'], []);
  const phases = Array.isArray(phasesRaw)
    ? phasesRaw.map((item) => asObject(item)).filter((item): item is Record<string, unknown> => item !== null)
    : [];
  const archiveKindRaw = text(row['archive_kind']);
  const archiveKind: ItineraryArchiveKind | undefined = archiveKindRaw
    ? pickEnum(archiveKindRaw, ITINERARY_ARCHIVE_KINDS, 'named')
    : undefined;
  const archiveTriggerRaw = text(row['archive_trigger']);
  const archiveTrigger: ItineraryArchiveTrigger | undefined = archiveTriggerRaw
    ? pickEnum(archiveTriggerRaw, ITINERARY_ARCHIVE_TRIGGERS, 'draft_apply')
    : undefined;
  const archiveName = text(row['archive_name']);
  let derivedFrom = resolveNumberedBaseFromRows(rows, text(row['derived_from_version_id']));
  if (!derivedFrom) {
    derivedFrom = resolveNumberedBaseFromRows(rows, text(row['derived_from_version_id']) ?? null);
  }
  // 非存档快照必须指向编号版本；没有任何编号版本时按首个编号版本登记，避免非法快照值。
  const kind: 'version' | 'snapshot' =
    row['kind'] === 'snapshot' && (archiveKind || derivedFrom) ? 'snapshot' : 'version';
  if (kind === 'version' && !derivedFrom) {
    derivedFrom = resolveNumberedBaseFromRows(rows, text(row['derived_from_version_id']));
  }
  const days = Array.isArray(data['days']) ? data['days'] : [];
  const title = text(data['title']) ?? planName;
  const fingerprintRaw = text(row['fingerprint']);
  const fingerprint = fingerprintRaw && FINGERPRINT_PATTERN.test(fingerprintRaw) ? fingerprintRaw : null;
  if (!fingerprint) {
    throw AppError.validation({ reason: 'sql_version_fingerprint_invalid', version_id: id }, `旧表版本 ${id} 缺少合法指纹，无法自动修复`);
  }
  const importReport = parseJson(row['import_report_json'], null);
  const content: ItineraryVersionContentValue = {
    kind,
    ...(derivedFrom ? { derivedFromVersionId: derivedFrom } : {}),
    title,
    dayCount: days.length,
    data: data as ItineraryVersionContentValue['data'],
    phases: phases as ItineraryVersionContentValue['phases'],
    fingerprint,
    contractVersion: text(row['contract_version']) ?? CONTRACT_VERSION,
    rendererVersion: text(row['renderer_version']) ?? RENDERER_VERSION,
    source: pickEnum(row['source'], ITINERARY_VERSION_SOURCES, 'manual') as ItineraryVersionSource,
    importLevel: pickEnum(row['import_level'], ITINERARY_IMPORT_LEVELS, 'L0') as ItineraryImportLevel,
    ...(importReport !== null ? { importReport: importReport as ItineraryVersionContentValue['importReport'] } : {}),
    ...(archiveKind ? { archiveKind } : {}),
    ...(archiveName ? { archiveName } : {}),
    ...(archiveKind && archiveTrigger ? { archiveTrigger } : {}),
    note: text(row['note']),
    createdByMemberId: text(row['created_by']),
  };
  return content;
}

export interface ReconcileResult {
  planId: string;
  changed: boolean;
  activeVersionId: string | null;
  reconciledVersionIds: string[];
}

/**
 * 将指定已绑定计划旧表中缺失的版本内容 / 生命周期寄存器与生效指针补齐到同步寄存器。
 * 已有寄存器保持不动；仅在存在缺失时生成一条同步命令操作。
 */
export async function reconcileBoundPlanFromSql(
  deps: { db: Database; logger: Logger },
  planId: string,
): Promise<ReconcileResult> {
  const bindingRows = await deps.db.query<{ owner_user_id: string; library_id: string }>(
    'SELECT owner_user_id, library_id FROM plan_library_bindings WHERE plan_id = ?',
    [planId],
  );
  const binding = bindingRows.rows[0];
  if (!binding) {
    throw new AppError(409, 'CONFLICT', { reason: 'plan_not_bound', plan_id: planId }, '计划尚未绑定同步空间');
  }
  const memberRows = await deps.db.query<{ member_id: string }>(
    `SELECT m.member_id FROM plan_members m
       LEFT JOIN plan_member_accounts a ON a.plan_id = m.plan_id AND a.member_id = m.member_id
      WHERE m.plan_id = ? AND m.role = 'owner' AND m.status = 'active'
      ORDER BY CASE WHEN a.user_id = ? THEN 0 ELSE 1 END, m.member_id ASC
      LIMIT 1`,
    [planId, binding.owner_user_id],
  );
  const actorMemberId = memberRows.rows[0]?.member_id;
  if (!actorMemberId) {
    throw new AppError(409, 'CONFLICT', { reason: 'owner_member_missing', plan_id: planId }, '已绑定计划缺少有效所有者成员');
  }
  const actor: BoundCommandActor = {
    userId: binding.owner_user_id,
    actorMemberId,
    platformRole: 'user',
    ip: 'reconcile',
    userAgent: null,
    requestId: null,
    memberRole: 'owner',
  };

  const result = await executeBoundCommand(
    deps,
    { planId, opType: 'version.create', actor, idempotencyKey: null, baseline: { skip: true } },
    async (ctx) => {
      const planRows = await ctx.tx.query<SqlRow>('SELECT name, active_version_id FROM plans WHERE id = ?', [planId]);
      const planRow = planRows.rows[0];
      if (!planRow) throw AppError.notFound('计划不存在');
      const sqlActiveId = text(planRow['active_version_id']);
      const planName = text(planRow['name']) ?? '未命名行程';
      const versionRows = await ctx.tx.query<SqlRow>(
        `SELECT id, kind, data_json, phases_json, fingerprint, contract_version, renderer_version,
                source, import_level, import_report_json, derived_from_version_id, created_by, note,
                deleted_at, archive_kind, archive_name, archive_trigger
           FROM itinerary_versions WHERE plan_id = ? ORDER BY created_at ASC, id ASC`,
        [planId],
      );
      const rows = versionRows.rows;
      const writes: Array<{ register: string; value: unknown }> = [];
      const reconciledVersionIds: string[] = [];

      for (const row of rows) {
        const id = String(row['id']);
        const contentPath = itineraryVersionRegisterPath(id, 'content');
        const lifecyclePath = itineraryVersionRegisterPath(id, 'lifecycle');
        if (registerStatus(ctx, contentPath) !== 'resolved') {
          writes.push({ register: contentPath, value: buildContentFromRow(row, rows, planName) });
          reconciledVersionIds.push(id);
        }
        if (registerStatus(ctx, lifecyclePath) !== 'resolved') {
          const deletedAt = text(row['deleted_at']);
          writes.push({
            register: lifecyclePath,
            value: { deleted: deletedAt !== null, deletedAt },
          });
        }
      }
      if (sqlActiveId && ctx.projection.activeVersionId !== sqlActiveId) {
        writes.push({ register: planRegisterPath('activeVersionId'), value: sqlActiveId });
      }
      if (writes.length === 0) {
        return {
          replay: true,
          writes: [],
          result: {
            plan_id: planId,
            changed: false,
            active_version_id: ctx.projection.activeVersionId ?? null,
            reconciled_version_ids: [],
          },
        };
      }
      return {
        writes,
        result: {
          plan_id: planId,
          changed: true,
          active_version_id: sqlActiveId ?? ctx.projection.activeVersionId ?? null,
          reconciled_version_ids: reconciledVersionIds,
        },
      };
    },
  );

  return {
    planId,
    changed: Boolean(result['changed']),
    activeVersionId: typeof result['active_version_id'] === 'string' ? result['active_version_id'] : null,
    reconciledVersionIds: Array.isArray(result['reconciled_version_ids'])
      ? (result['reconciled_version_ids'] as string[])
      : [],
  };
}
