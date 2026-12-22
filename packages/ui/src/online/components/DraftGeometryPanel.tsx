/**
 * 草稿坐标状态面板。
 *
 * 顶部只保留紧凑的精确 / 近似 / 未定位统计与整份「在线解析」，未定位明细默认折叠，
 * 避免少量未解析地点把评审页顶下去。展开后可逐地点在线解析、地图选点或手动标点；
 * 在线解析结果（含未找到 / 多候选 / 失败原因与候选坐标）直接回显在面板里，
 * 失败或候选不唯一的地点不会再次触发解析，由用户选择候选或手动补全。
 */
import { useState } from 'react';
import Button from '@mui/material/Button';
import { PLACE_TYPE_LABELS } from '@tripatlas/core/constants';
import type { Place } from '@tripatlas/core/types';
import type {
  DraftGeometryOutcome,
  DraftGeometryPlaceResult,
  DraftGeometryReport,
  DraftView,
} from '../types/drafts.js';
import {
  CoordinateStatus,
  coordinateGeoStatusOf,
  coordinateSourceLabel,
  coordinateStatusLabel,
  readCoordinateSource,
} from './coords/CoordinateStatus.js';
import { isSyntheticPlaceKey } from './coords/coordinateTargets.js';

export interface DraftGeometryPanelProps {
  draft: DraftView;
  /** 服务端是否启用在线解析；null = 尚未取得状态。 */
  geocodingEnabled: boolean | null;
  /** 整份解析 / 单点解析进行中。 */
  busy: boolean;
  /** 只读（草稿已过期 / 非待确认状态 / 已打回等）。 */
  readOnly?: boolean;
  /** 最近一次坐标操作的结果报告。 */
  report?: DraftGeometryReport | null;
  /** 已经尝试过在线解析、不应自动重复请求的地点 key。 */
  attemptedKeys?: ReadonlySet<string>;
  /** 整份「在线解析未定位」（只解析没有坐标的地点）。 */
  onResolve: () => void;
  /** 单点「在线解析」（resolve_place）。 */
  onResolvePlace?: (placeKey: string) => void;
  /** 「手动标点」：打开共享选点弹层。 */
  onPickPlace: (placeKey: string) => void;
  /** 「地图选点」：打开地图拾取浮层。 */
  onPickOnMap?: (placeKey: string) => void;
  /** 选用在线解析返回的候选坐标（按手动标点保存）。 */
  onUseCandidate?: (placeKey: string, point: { lat: number; lng: number }) => void;
  /** 关闭解析结果。 */
  onDismissReport?: () => void;
}

const OUTCOME_LABELS: Record<DraftGeometryOutcome, string> = {
  resolved: '已定位',
  approximate: '已定位（近似）',
  unresolved: '未找到',
  ambiguous: '有多个候选',
  failed: '解析失败',
  kept: '保留原坐标',
  manual: '已保存手动坐标',
  cleared: '已清除坐标',
};

/** 结果摘要文案：按实际结果计数，不用笼统的“已解析”。 */
function reportSummary(report: DraftGeometryReport): string {
  const parts: string[] = [];
  const { resolved, approximate, ambiguous, unresolved, failed, manual, cleared, kept } = report.summary;
  if (resolved) parts.push(`已定位 ${resolved}`);
  if (approximate) parts.push(`近似定位 ${approximate}`);
  if (ambiguous) parts.push(`候选不唯一 ${ambiguous}`);
  if (unresolved) parts.push(`未找到 ${unresolved}`);
  if (failed) parts.push(`解析失败 ${failed}`);
  if (manual) parts.push('手动坐标已保存');
  if (cleared) parts.push('坐标已清除');
  if (kept && parts.length === 0) parts.push(`保留原坐标 ${kept}`);
  return parts.join(' · ') || '坐标没有变化';
}

/** 草稿坐标状态面板。 */
export function DraftGeometryPanel({
  draft,
  geocodingEnabled,
  busy,
  readOnly = false,
  report = null,
  attemptedKeys,
  onResolve,
  onResolvePlace,
  onPickPlace,
  onPickOnMap,
  onUseCandidate,
  onDismissReport,
}: DraftGeometryPanelProps): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  // 编译后的 payload 会带合成地点（如 __origin）；这里只统计作者态真实地点。
  const places = draft.payload.places.filter(
    (place) => !isSyntheticPlaceKey(place.key) && Boolean(draft.trip.places[place.key]),
  );
  let exact = 0;
  let approximate = 0;
  const unresolved: Place[] = [];
  const located: Array<{ place: Place; status: 'exact' | 'approximate' }> = [];
  for (const place of places) {
    const status = coordinateGeoStatusOf(place);
    if (status === 'unresolved') {
      unresolved.push(place);
      continue;
    }
    if (status === 'approximate') approximate += 1;
    else exact += 1;
    located.push({ place, status });
  }

  const attempted = (placeKey: string): boolean =>
    Boolean(attemptedKeys?.has(placeKey)) ||
    Boolean(
      report?.places.some(
        (item) =>
          item.place_key === placeKey &&
          item.attempted &&
          (item.outcome === 'ambiguous' || item.outcome === 'unresolved' || item.outcome === 'failed'),
      ),
    );
  const freshUnresolved = unresolved.filter((place) => !attempted(place.key));
  const allAttempted = unresolved.length > 0 && freshUnresolved.length === 0;
  const geocodingDisabled = geocodingEnabled === false;
  const resolveDisabled = busy || geocodingDisabled || unresolved.length === 0 || allAttempted;
  const resolveOneDisabled = busy || geocodingDisabled || !onResolvePlace;
  const reported = report ? report.places.filter((place) => place.outcome !== 'kept') : [];

  return (
    <section className="ta-card ta-geo-panel" data-testid="draft-geometry-panel">
      <div className="ta-geo-panel__head">
        <div className="ta-geo-panel__title">
          <span className="ta-geo-panel__heading">地点坐标</span>
          <div className="ta-geo-panel__stats" data-testid="draft-geometry-summary">
            <span className="ta-geo-stat ta-geo-stat--exact" data-geo-stat="exact">
              精确 {exact}
            </span>
            <span className="ta-geo-stat ta-geo-stat--approximate" data-geo-stat="approximate">
              近似 {approximate}
            </span>
            <span className="ta-geo-stat ta-geo-stat--unresolved" data-geo-stat="unresolved">
              未定位 {unresolved.length}
            </span>
          </div>
        </div>
        <div className="ta-geo-panel__actions">
          {!readOnly ? (
            <Button
              size="small"
              variant="outlined"
              className="ta-geo-panel__resolve"
              data-testid="draft-geo-resolve"
              disabled={resolveDisabled}
              onClick={onResolve}
            >
              {busy ? '解析中…' : '在线解析未定位'}
            </Button>
          ) : null}
          <button
            type="button"
            className="ta-geo-toggle"
            data-testid="draft-geo-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? '收起' : unresolved.length > 0 ? '处理未定位' : '查看地点'}
          </button>
        </div>
      </div>

      {geocodingDisabled && unresolved.length > 0 ? (
        <div className="ta-small ta-muted ta-geo-panel__hint" data-testid="draft-geo-disabled">
          服务端未配置在线解析（缺少 GEOCODING_AMAP_KEY，或配置后未重启服务端）；可先手动标点补全。
        </div>
      ) : null}

      {!readOnly && allAttempted ? (
        <div className="ta-small ta-muted ta-geo-panel__hint" data-testid="draft-geo-attempted-hint">
          未定位地点已尝试在线解析，不会自动重复请求；可展开逐项选择候选、地图选点或手动标点。
        </div>
      ) : null}

      {report && reported.length > 0 ? (
        <div className="ta-geo-result" data-testid="draft-geo-result" data-geo-action={report.action}>
          <div className="ta-geo-result__head">
            <div className="ta-geo-result__title">
              <b>解析结果</b>
              <span className="ta-geo-result__summary" data-testid="draft-geo-result-summary">
                {reportSummary(report)}
              </span>
            </div>
            {onDismissReport ? (
              <button
                type="button"
                className="ta-geo-result__close"
                data-testid="draft-geo-result-close"
                aria-label="关闭解析结果"
                onClick={onDismissReport}
              >
                ×
              </button>
            ) : null}
          </div>
          <ul className="ta-geo-result__list">
            {reported.map((place: DraftGeometryPlaceResult) => {
              const failedish =
                place.outcome === 'ambiguous' || place.outcome === 'unresolved' || place.outcome === 'failed';
              const candidates = place.candidates ?? [];
              return (
                <li
                  key={place.place_key}
                  className="ta-geo-result__row"
                  data-result-place={place.place_key}
                  data-geo-outcome={place.outcome}
                >
                  <div className="ta-geo-result__row-head">
                    <span className="ta-geo-result__name">{place.place_name}</span>
                    <span
                      className={`ta-geo-result__tag ta-geo-result__tag--${place.outcome}`}
                      data-testid="draft-geo-result-outcome"
                    >
                      {OUTCOME_LABELS[place.outcome]}
                    </span>
                  </div>
                  {place.formatted_address ? (
                    <div className="ta-geo-result__meta">
                      {place.formatted_address}
                      {place.precision === 'approximate' ? ' · 近似坐标' : ''}
                    </div>
                  ) : null}
                  {place.outcome === 'ambiguous' ? (
                    <div className="ta-geo-result__meta">匹配到多个地点，请选择一个或手动标点。</div>
                  ) : null}
                  {place.outcome === 'unresolved' ? (
                    <div className="ta-geo-result__meta">没有找到可靠匹配，可换候选或手动标点。</div>
                  ) : null}
                  {place.outcome === 'failed' ? (
                    <div className="ta-geo-result__meta">在线服务暂时不可用，可稍后再试或手动标点。</div>
                  ) : null}
                  {failedish && candidates.length > 0 ? (
                    <div className="ta-geo-result__candidates" data-testid="draft-geo-candidates">
                      {candidates.map((candidate, index) => (
                        <button
                          key={`${candidate.name}-${index}`}
                          type="button"
                          className="ta-geo-candidate"
                          data-testid="draft-geo-candidate"
                          disabled={busy || readOnly || !onUseCandidate}
                          onClick={() =>
                            onUseCandidate?.(place.place_key, { lat: candidate.lat, lng: candidate.lng })
                          }
                        >
                          <span className="ta-geo-candidate__name">{candidate.name}</span>
                          {candidate.formatted_address ? (
                            <span className="ta-geo-candidate__meta">{candidate.formatted_address}</span>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {failedish && !readOnly ? (
                    <div className="ta-geo-result__actions">
                      {onPickOnMap ? (
                        <button
                          type="button"
                          className="ta-geo-btn"
                          data-testid="draft-geo-result-map"
                          disabled={busy}
                          onClick={() => onPickOnMap(place.place_key)}
                        >
                          地图选点
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ta-geo-btn"
                        data-testid="draft-geo-result-manual"
                        disabled={busy}
                        onClick={() => onPickPlace(place.place_key)}
                      >
                        手动标点
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {expanded ? (
        <div className="ta-geo-panel__body">
          {!geocodingDisabled && !readOnly && unresolved.length > 0 ? (
            <div className="ta-small ta-muted ta-geo-panel__hint">
              在线解析只处理还没有坐标的地点，已有坐标不会被覆盖；未找到或候选不唯一时不会重复请求。
            </div>
          ) : null}

          {unresolved.length > 0 ? (
            <ul className="ta-geo-list" data-testid="draft-geo-unresolved-list">
              {unresolved.map((place) => {
                const canEdit = !readOnly && Boolean(draft.trip.places[place.key]);
                const tried = attempted(place.key);
                const typeLabel = PLACE_TYPE_LABELS[place.type] ?? place.type;
                return (
                  <li key={place.key} className="ta-geo-row" data-unresolved-place={place.key}>
                    <CoordinateStatus located={false} size="sm" readOnly testId="draft-geo-unresolved-icon" />
                    <span className="ta-geo-row__main">
                      <span className="ta-geo-row__name">{place.name}</span>
                      <span className="ta-geo-row__meta">{typeLabel}</span>
                    </span>
                    {canEdit ? (
                      <span className="ta-geo-row__actions">
                        <button
                          type="button"
                          className="ta-geo-btn"
                          data-testid="draft-geo-resolve-one"
                          disabled={resolveOneDisabled || tried}
                          onClick={() => onResolvePlace?.(place.key)}
                        >
                          {tried ? '已尝试' : '在线解析'}
                        </button>
                        {onPickOnMap ? (
                          <button
                            type="button"
                            className="ta-geo-btn"
                            data-testid="draft-geo-map"
                            disabled={busy}
                            onClick={() => onPickOnMap(place.key)}
                          >
                            地图选点
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="ta-geo-btn ta-geo-btn--primary"
                          data-testid="draft-geo-pick"
                          disabled={busy}
                          onClick={() => onPickPlace(place.key)}
                        >
                          手动标点
                        </button>
                      </span>
                    ) : (
                      <span className="ta-geo-pending" data-testid="draft-geo-pending">
                        待补全
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="ta-geo-allresolved" data-testid="draft-geo-all-resolved">
              全部地点已有坐标。
            </div>
          )}

          {located.length > 0 ? (
            <details className="ta-geo-resolved" data-testid="draft-geo-located">
              <summary className="ta-geo-resolved__summary">已定位 {located.length} 个</summary>
              <ul className="ta-geo-resolved__list">
                {located.map(({ place, status }) => {
                  const source = readCoordinateSource(place);
                  const canEdit = !readOnly && Boolean(draft.trip.places[place.key]);
                  return (
                    <li key={place.key} className="ta-geo-resolved__item" data-located-place={place.key}>
                      <CoordinateStatus
                        located
                        geoStatus={status}
                        source={source ?? null}
                        size="sm"
                        readOnly
                      />
                      <span className="ta-geo-resolved__name">{place.name}</span>
                      <span className="ta-geo-resolved__status">
                        {coordinateSourceLabel(source) ||
                          coordinateStatusLabel({ located: true, geoStatus: status, source })}
                      </span>
                      {status === 'approximate' && canEdit ? (
                        <span className="ta-geo-row__actions">
                          <button
                            type="button"
                            className="ta-geo-btn"
                            data-testid="draft-geo-located-resolve"
                            disabled={resolveOneDisabled}
                            onClick={() => onResolvePlace?.(place.key)}
                          >
                            在线解析
                          </button>
                          {onPickOnMap ? (
                            <button
                              type="button"
                              className="ta-geo-btn"
                              data-testid="draft-geo-located-map"
                              disabled={busy}
                              onClick={() => onPickOnMap(place.key)}
                            >
                              地图选点
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="ta-geo-btn"
                            data-testid="draft-geo-located-pick"
                            disabled={busy}
                            onClick={() => onPickPlace(place.key)}
                          >
                            手动标点
                          </button>
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export default DraftGeometryPanel;
