/**
 * 行程存档接口：命名存档、自动存档、保留为命名存档、恢复与删除。
 * 线协议为 snake_case；解包后转换为共享 UI 契约。
 */
import { request } from './client';
import { fromVersionDetailWire, fromVersionSummaryWire } from './itinerary';
import type {
  ArchiveRestoreResult,
  ItineraryVersionDetail,
  ItineraryVersionSummary,
} from '@tripatlas/ui/online';

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export const archivesApi = {
  list: (planId: string) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/itinerary/archives`).then(
      (raw): ItineraryVersionSummary[] => {
        const record = asRecord(raw);
        const list = Array.isArray(record['archives'])
          ? record['archives']
          : Array.isArray(raw)
            ? raw
            : [];
        return list.map(fromVersionSummaryWire);
      },
    ),
  create: (planId: string, input: { name: string; note?: string }) =>
    request<unknown>(`/api/plans/${encodeURIComponent(planId)}/itinerary/archives`, {
      method: 'POST',
      body: input,
    }).then((raw): ItineraryVersionDetail => fromVersionDetailWire(raw)),
  restore: (planId: string, archiveId: string) =>
    request<unknown>(
      `/api/plans/${encodeURIComponent(planId)}/itinerary/archives/${encodeURIComponent(archiveId)}/restore`,
      { method: 'POST', body: {} },
    ).then((raw): ArchiveRestoreResult => {
      const record = asRecord(raw);
      return {
        version: fromVersionDetailWire(record['version']),
        auto_archive_id:
          typeof record['auto_archive_id'] === 'string' ? record['auto_archive_id'] : null,
      };
    }),
  promote: (planId: string, archiveId: string, name: string) =>
    request<unknown>(
      `/api/plans/${encodeURIComponent(planId)}/itinerary/archives/${encodeURIComponent(archiveId)}/promote`,
      { method: 'POST', body: { name } },
    ).then((raw): ItineraryVersionDetail => fromVersionDetailWire(raw)),
  delete: (planId: string, archiveId: string) =>
    request<void>(
      `/api/plans/${encodeURIComponent(planId)}/itinerary/archives/${encodeURIComponent(archiveId)}`,
      { method: 'DELETE' },
    ),
};
