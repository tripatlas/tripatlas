/**
 * 行程版本摘要的跨端共享规则：服务端记录与 Web 测试桩共用同一字段集合、
 * 缺省值与存档枚举校验，避免版本 wire 形状漂移。
 */

export type ItineraryVersionKindWire = 'version' | 'snapshot';
export type ItineraryArchiveKindWire = 'named' | 'auto';
export type ItineraryArchiveTriggerWire =
  | 'draft_apply'
  | 'archive_restore'
  | 'import_overwrite'
  | 'ai_direct_write'
  | 'mcp_direct_write';

export interface ItineraryVersionSummaryInput {
  id: string;
  kind?: ItineraryVersionKindWire | null;
  archiveKind?: string | null;
  archiveName?: string | null;
  archiveTrigger?: string | null;
  versionNo?: number | null;
  displayOrder?: number | null;
  source: string;
  importLevel: string;
  derivedFromVersionId?: string | null;
  note?: string | null;
  fingerprint: string;
  contractVersion: string;
  rendererVersion: string;
  isActive: boolean;
  createdBy?: string | null;
  createdAt: string;
}

export interface ItineraryVersionSummaryWire {
  id: string;
  kind: ItineraryVersionKindWire;
  archive_kind: ItineraryArchiveKindWire | null;
  archive_name: string | null;
  archive_trigger: ItineraryArchiveTriggerWire | null;
  version_no: number;
  display_order: number;
  source: string;
  import_level: string;
  derived_from_version_id: string | null;
  note: string | null;
  fingerprint: string;
  contract_version: string;
  renderer_version: string;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
}

export function asItineraryArchiveKind(value: string | null | undefined): ItineraryArchiveKindWire | null {
  return value === 'named' || value === 'auto' ? value : null;
}

export function asItineraryArchiveTrigger(value: string | null | undefined): ItineraryArchiveTriggerWire | null {
  return value === 'draft_apply' ||
    value === 'archive_restore' ||
    value === 'import_overwrite' ||
    value === 'ai_direct_write' ||
    value === 'mcp_direct_write'
    ? value
    : null;
}

export function buildItineraryVersionSummary(input: ItineraryVersionSummaryInput): ItineraryVersionSummaryWire {
  return {
    id: input.id,
    kind: input.kind ?? 'version',
    archive_kind: asItineraryArchiveKind(input.archiveKind),
    archive_name: input.archiveName ?? null,
    archive_trigger: asItineraryArchiveTrigger(input.archiveTrigger),
    version_no: input.versionNo ?? 0,
    display_order: input.displayOrder ?? input.versionNo ?? 0,
    source: input.source,
    import_level: input.importLevel,
    derived_from_version_id: input.derivedFromVersionId ?? null,
    note: input.note ?? null,
    fingerprint: input.fingerprint,
    contract_version: input.contractVersion,
    renderer_version: input.rendererVersion,
    is_active: input.isActive,
    created_by: input.createdBy ?? null,
    created_at: input.createdAt,
  };
}
