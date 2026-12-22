/**
 * 草稿坐标状态面板。
 *
 * 紧凑展示精确 / 近似 / 未定位统计，列出未定位地点供「高德解析」逐个解析或
 * 「手动标点」打开共享选点弹层；整份「高德解析未定位」只在点击时调用高德。
 * 已有坐标的地点折叠为「已定位」小计，保持面板简洁；全部定位完成时轻量提示。
 * 样式使用 global.css 的 `.ta-geo-panel*` / `.ta-geo-*` 与共享坐标组件。
 */
import Button from '@mui/material/Button';
import { PLACE_TYPE_LABELS } from '@tripatlas/core/constants';
import type { Place } from '@tripatlas/core/types';
import type { DraftView } from '../types/drafts.js';
import {
  CoordinateStatus,
  coordinateGeoStatusOf,
  coordinateSourceLabel,
  coordinateStatusLabel,
  readCoordinateSource,
} from './coords/CoordinateStatus.js';

export interface DraftGeometryPanelProps {
  draft: DraftView;
  /** 服务端是否启用高德解析；null = 尚未取得状态。 */
  geocodingEnabled: boolean | null;
  /** 整份解析 / 单点解析进行中。 */
  busy: boolean;
  /** 只读（草稿已过期 / 非待确认状态 / 已打回等）。 */
  readOnly?: boolean;
  /** 整份「高德解析未定位」（只解析没有坐标的地点）。 */
  onResolve: () => void;
  /** 单点「高德解析」（resolve_place）。 */
  onResolvePlace?: (placeKey: string) => void;
  /** 「手动标点」：打开共享选点弹层。 */
  onPickPlace: (placeKey: string) => void;
}

/** 草稿坐标状态面板。 */
export function DraftGeometryPanel({
  draft,
  geocodingEnabled,
  busy,
  readOnly = false,
  onResolve,
  onResolvePlace,
  onPickPlace,
}: DraftGeometryPanelProps): JSX.Element {
  const places = draft.payload.places;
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

  const geocodingDisabled = geocodingEnabled === false;
  const resolveDisabled = busy || geocodingDisabled || unresolved.length === 0;
  const resolveOneDisabled = busy || geocodingDisabled || !onResolvePlace;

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
        {!readOnly ? (
          <Button
            size="small"
            variant="outlined"
            className="ta-geo-panel__resolve"
            data-testid="draft-geo-resolve"
            disabled={resolveDisabled}
            onClick={onResolve}
          >
            {busy ? '解析中…' : '高德解析未定位'}
          </Button>
        ) : null}
      </div>

      {geocodingDisabled ? (
        <div className="ta-small ta-muted ta-geo-panel__hint" data-testid="draft-geo-disabled">
          服务端未配置高德解析（缺少 GEOCODING_AMAP_KEY，或配置后未重启服务端）；可先手动标点补全。
        </div>
      ) : !readOnly && unresolved.length > 0 ? (
        <div className="ta-small ta-muted ta-geo-panel__hint">
          只解析还没有坐标的地点，点击时才会调用高德；已有坐标不会被覆盖。
        </div>
      ) : null}

      {unresolved.length > 0 ? (
        <ul className="ta-geo-list" data-testid="draft-geo-unresolved-list">
          {unresolved.map((place) => {
            const canEdit = !readOnly && Boolean(draft.trip.places[place.key]);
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
                      disabled={resolveOneDisabled}
                      onClick={() => onResolvePlace?.(place.key)}
                    >
                      高德解析
                    </button>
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
              return (
                <li key={place.key} className="ta-geo-resolved__item">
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
                </li>
              );
            })}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

export default DraftGeometryPanel;
