/**
 * 行程版本接口。
 * ---------------------------------------------------------------
 * 【服务端真实结构的三个形状】
 * - `GET /itinerary` → `{ versions: 摘要[], active: 摘要|null, data, phases }`
 * 即**摘要列表 + 当前生效版本正文内联在响应顶层**（历史版本无正文）；
 * - `GET /itinerary/versions/:versionId` → 版本**详情**（摘要 + `data` + `phases` + `import_report`）；
 * - `POST /itinerary/versions` → 新建后的**详情**（已生效）。
 *
 * 【导入落地口径】 的 `payload` 是**扁平的行载荷**（服务端在顶层做净化 +
 * 记账域字段剥离），因此这里把 `trip` 直接作为 `payload` 发送，
 * `source / import_level / note / client_mutation_id` 是**兄弟字段**（`.strict`，
 * 多一个键就 400）。阶段由服务端从 `trip` 自动派生，前端不上传 `phases`。
 */

import { request } from './client';
import type {
  ItineraryImportLevel,
  ItineraryVersionDetail,
  ItineraryVersionSource,
  ItineraryVersionSummary,
} from '@tripatlas/ui/online';
import type { Phase, TripData } from '@tripatlas/core/types';
import type { Trip, TripOp } from '@tripatlas/core';

/** 是否为普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 安全取普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** 安全取字符串。 */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 安全取有限数字。 */
function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/** 版本来源白名单。 */
const VERSION_SOURCES: ReadonlySet<string> = new Set(['manual', 'import', 'ai', 'restore']);

/** 导入级别白名单。 */
const IMPORT_LEVELS: ReadonlySet<string> = new Set(['L0', 'L1', 'L2', 'L3']);

/** 安全取版本来源（未知值退化为 `import`）。 */
function toSource(value: unknown): ItineraryVersionSource {
  return typeof value === 'string' && VERSION_SOURCES.has(value)
    ? (value as ItineraryVersionSource)
    : 'import';
}

/** 安全取导入级别（非白名单值 → undefined）。 */
function toImportLevel(value: unknown): ItineraryImportLevel | undefined {
  return typeof value === 'string' && IMPORT_LEVELS.has(value)
    ? (value as ItineraryImportLevel)
    : undefined;
}

/**
 * 服务端版本摘要 → Web 摘要。
 *
 * @param raw 服务端 `ItineraryVersionSummary`（的 `versions[]` / `active`）。
 */
export function fromVersionSummaryWire(raw: unknown): ItineraryVersionSummary {
  const r = asRecord(raw);
  const importLevel = toImportLevel(r['import_level']);
  const note = typeof r['note'] === 'string' ? r['note'] : undefined;
  const summary: ItineraryVersionSummary = {
    id: str(r['id']),
    version_no: num(r['version_no']),
    source: toSource(r['source']),
    created_at: str(r['created_at']),
    is_active: r['is_active'] === true,
  };
  if (importLevel) summary.import_level = importLevel;
  if (note !== undefined) summary.note = note;
  if (typeof r['fingerprint'] === 'string') summary.fingerprint = r['fingerprint'];
  if (typeof r['contract_version'] === 'string') summary.contract_version = r['contract_version'];
  if (typeof r['renderer_version'] === 'string') summary.renderer_version = r['renderer_version'];
  if (typeof r['created_by'] === 'string' || r['created_by'] === null) {
    summary.created_by = (r['created_by'] as string | null) ?? null;
  }
  if (r['kind'] === 'snapshot' || r['kind'] === 'version') summary.kind = r['kind'];
  if (typeof r['derived_from_version_id'] === 'string' || r['derived_from_version_id'] === null) {
    summary.derived_from_version_id = (r['derived_from_version_id'] as string | null) ?? null;
  }
  if (r['archive_kind'] === 'named' || r['archive_kind'] === 'auto') {
    summary.archive_kind = r['archive_kind'];
  }
  if (typeof r['archive_name'] === 'string') summary.archive_name = r['archive_name'];
  if (
    r['archive_trigger'] === 'draft_apply' ||
    r['archive_trigger'] === 'archive_restore' ||
    r['archive_trigger'] === 'import_overwrite' ||
    r['archive_trigger'] === 'ai_direct_write' ||
    r['archive_trigger'] === 'mcp_direct_write'
  ) {
    summary.archive_trigger = r['archive_trigger'];
  }
  return summary;
}

/**
 * 服务端版本详情 → Web 详情（含 `data` / `phases`）。
 *
 * @param raw 服务端 `ItineraryVersionView`。
 */
export function fromVersionDetailWire(raw: unknown): ItineraryVersionDetail {
  const r = asRecord(raw);
  const data = isRecord(r['data']) ? (r['data'] as unknown as TripData) : ({} as TripData);
  const trip = isRecord(r['trip']) ? (r['trip'] as unknown as Trip) : ({} as Trip);
  const phases = Array.isArray(r['phases']) ? (r['phases'] as Phase[]) : [];
  return {
    ...fromVersionSummaryWire(r),
    trip,
    data,
    phases,
  };
}

/** 新建版本的入参（Web 侧形态）：提交语义操作（ops）或整份行程（trip）。 */
export interface CreateVersionInput {
  /** 相对基准版本的行程语义操作。 */
  ops?: TripOp[];
  /** 整份行程作者态（导入 / 回退等）。 */
  trip?: Trip;
  /** 基准版本 ID（ops 的基准；缺省为当前生效版本）。 */
  baseVersionId?: string | null;
  /** 版本来源（缺省 `import`）。 */
  source?: ItineraryVersionSource;
  /** 导入级别（缺省发送 L0）。 */
  importLevel?: 'L0' | 'L1' | 'L2' | 'L3';
  /** 版本备注（如「回退自 v3」）。 */
  note?: string;
  /** 幂等键。 */
  clientMutationId?: string;
  /** 乐观并发：仅当当前生效版本等于该值时才允许写入。 */
  expectedActiveVersionId?: string | null;
  /** 写入种类：缺省生成编号版本；snapshot 只保存未封存快照。 */
  kind?: 'version' | 'snapshot';
}

/**
 * 新建版本的 wire 请求体（**白名单**：只含服务端 schema 认识的字段）。
 *
 * @param input Web 侧入参。
 * @returns 服务端 `.strict` 可直接接受的体。
 */
function toCreateVersionBody(input: CreateVersionInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    source: input.source ?? 'import',
    import_level: input.importLevel ?? 'L0',
  };
  if (input.ops !== undefined) body['ops'] = input.ops;
  if (input.trip !== undefined) body['payload'] = input.trip;
  if (input.baseVersionId !== undefined) body['base_version_id'] = input.baseVersionId;
  if (input.expectedActiveVersionId !== undefined) {
    body['expected_active_version_id'] = input.expectedActiveVersionId;
  }
  if (input.note && input.note.trim()) body['note'] = input.note.trim();
  if (input.clientMutationId) body['client_mutation_id'] = input.clientMutationId;
  if (input.kind) body['kind'] = input.kind;
  return body;
}

/** 行程读取结果（Web 侧形态）。 */
export interface ItineraryBundle {
  /** 全部版本摘要（服务端按版本号倒序）。 */
  versions: ItineraryVersionSummary[];
  /** 当前生效版本摘要（无版本为 null）。 */
  active: ItineraryVersionSummary | null;
  /** 当前生效版本的正文（只读视图，无版本时 null）。 */
  activeData: TripData | null;
  /** 当前生效版本的行程作者态（无版本时 null）。 */
  activeTrip: Trip | null;
  /** 当前生效版本的阶段。 */
  activePhases: Phase[];
}

/** 行程接口。 */
export const itineraryApi = {
  /** 读取行程（摘要列表 + active 内联正文）。 */
  detail: (planId: string) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/itinerary`).then((raw): ItineraryBundle => {
      const r = asRecord(raw);
      const versions = Array.isArray(r['versions']) ? r['versions'].map(fromVersionSummaryWire) : [];
      const activeRaw = r['active'];
      const active = isRecord(activeRaw) ? fromVersionSummaryWire(activeRaw) : null;
      const activeData = isRecord(r['data']) ? (r['data'] as unknown as TripData) : null;
      const activeTrip = isRecord(r['trip']) ? (r['trip'] as unknown as Trip) : null;
      const activePhases = Array.isArray(r['phases']) ? (r['phases'] as Phase[]) : [];
      return { versions, active, activeData, activeTrip, activePhases };
    }),
  /** 读取指定版本详情。 */
  version: (planId: string, versionId: string) =>
    request<unknown>(
      `/api/plans/${encodeURIComponent(planId)}/itinerary/versions/${encodeURIComponent(versionId)}`,
    ).then(fromVersionDetailWire),
  /** 新建版本（返回详情，幂等键 `client_mutation_id`）。 */
  createVersion: (planId: string, input: CreateVersionInput) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/itinerary/versions`, {
      method: 'POST',
      body: toCreateVersionBody(input),
    }).then(fromVersionDetailWire),
  /** 删除版本。 */
  removeVersion: (planId: string, versionId: string) =>
    request<void>(
      `/api/plans/${encodeURIComponent(planId)}/itinerary/versions/${encodeURIComponent(versionId)}`,
      { method: 'DELETE' },
    ),
  /** 覆盖阶段（`revision` 乐观锁；`phases` 由服务端校验）。 */
  savePhases: (planId: string, phases: Phase[], revision?: number) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/phases`, {
      method: 'PUT',
      body: revision === undefined ? { phases } : { phases, revision },
    }).then((raw) => (Array.isArray(raw) ? (raw as Phase[]) : [])),
};
