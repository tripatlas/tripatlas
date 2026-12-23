/**
 * 统一行程诊断：合并校验/编译 issues 去重，并汇总坐标解析状态。
 * 所有入口（导入预览、AI 草稿、版本报告、同步）消费同一份结果。
 */
import type { ResolveReportEntry, ResolveState } from '../geo/resolve.js';
import type { TripData } from '../types/index.js';
import type { TripCoords } from './types.js';
import type { TripIssue } from './validate.js';

export interface TripGeometrySummary {
  exact: number;
  approximate: number;
  unresolved: number;
  ambiguous: number;
}

export interface TripDiagnostics {
  issues: TripIssue[];
  geometry: TripGeometrySummary;
  origin_state: ResolveState;
}

export interface TripDiagnosticsInput {
  validation?: readonly TripIssue[];
  issues?: readonly TripIssue[];
  geometry?: Readonly<Record<string, ResolveReportEntry>>;
  view?: TripData;
  origin_coords?: TripCoords | null;
  origin_state?: ResolveState;
}

const ORIGIN_PLACE_KEY = '__origin';

function issueKey(issue: TripIssue): string {
  return `${issue.code}|${issue.path}|${issue.message}`;
}

/** 合并多组 issue，按 `{code,path,message}` 去重；重复项保留更严格的 severity 与原顺序。 */
export function mergeTripIssues(...lists: ReadonlyArray<readonly TripIssue[] | undefined>): TripIssue[] {
  const index = new Map<string, number>();
  const merged: TripIssue[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const issue of list) {
      const key = issueKey(issue);
      const existingIndex = index.get(key);
      if (existingIndex === undefined) {
        index.set(key, merged.length);
        merged.push(issue);
      } else if (issue.severity === 'blocking' && merged[existingIndex]?.severity !== 'blocking') {
        merged[existingIndex] = { ...merged[existingIndex] as TripIssue, severity: 'blocking' };
      }
    }
  }
  return merged;
}

function referencedPlaceKeys(view: TripData): Set<string> | null {
  const keys = new Set<string>();
  let found = false;
  for (const day of view.days) {
    if (Array.isArray(day.place_keys)) {
      found = true;
      for (const key of day.place_keys) if (key !== ORIGIN_PLACE_KEY) keys.add(key);
    }
    for (const item of day.timeline ?? []) {
      if (typeof item.ref === 'string' && item.ref.startsWith('place:')) {
        found = true;
        const key = item.ref.slice('place:'.length);
        if (key !== ORIGIN_PLACE_KEY) keys.add(key);
      }
    }
  }
  for (const segment of view.segments ?? []) {
    found = true;
    if (segment.from_key !== ORIGIN_PLACE_KEY) keys.add(segment.from_key);
    if (segment.to_key !== ORIGIN_PLACE_KEY) keys.add(segment.to_key);
  }
  return found ? keys : null;
}

function summarizeGeometry(
  input: Pick<TripDiagnosticsInput, 'geometry' | 'view'>,
): TripGeometrySummary {
  const summary: TripGeometrySummary = { exact: 0, approximate: 0, unresolved: 0, ambiguous: 0 };
  const referenced = input.view ? referencedPlaceKeys(input.view) : null;
  if (input.geometry) {
    for (const [key, entry] of Object.entries(input.geometry)) {
      if (key === ORIGIN_PLACE_KEY) continue;
      if (referenced && !referenced.has(key)) continue;
      summary[entry.state] += 1;
    }
    return summary;
  }
  if (input.view) {
    for (const place of input.view.places) {
      if (place.key === ORIGIN_PLACE_KEY) continue;
      if (referenced && !referenced.has(place.key)) continue;
      const status = place.geo_status ?? 'unresolved';
      if (status === 'exact') summary.exact += 1;
      else if (status === 'approximate') summary.approximate += 1;
      else summary.unresolved += 1;
    }
  }
  return summary;
}

function resolveOriginState(input: TripDiagnosticsInput): ResolveState {
  if (input.origin_state) return input.origin_state;
  if (input.origin_coords) {
    return input.origin_coords.precision === 'approximate' ? 'approximate' : 'exact';
  }
  return 'unresolved';
}

export function collectTripDiagnostics(input: TripDiagnosticsInput): TripDiagnostics {
  return {
    issues: mergeTripIssues(input.validation, input.issues),
    geometry: summarizeGeometry(input),
    origin_state: resolveOriginState(input),
  };
}
