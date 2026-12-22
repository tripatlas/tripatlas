/**
 * 草稿坐标状态面板。
 *
 * 展示精确 / 近似 / 未定位数量，列出未定位地点供逐个手动补全，并提供
 * 「重新解析坐标」入口（服务端地理编码可用时）。
 */
import Button from '@mui/material/Button';
import type { DraftView } from '../types/drafts.js';

export interface DraftGeometryPanelProps {
  draft: DraftView;
  /** 服务端是否启用坐标解析；null = 尚未取得状态。 */
  geocodingEnabled: boolean | null;
  /** 重解析进行中。 */
  busy: boolean;
  /** 只读（草稿已过期 / 非待确认状态）。 */
  readOnly?: boolean;
  onResolve: () => void;
  onPickPlace: (placeKey: string) => void;
}

/** 草稿坐标状态面板。 */
export function DraftGeometryPanel({
  draft,
  geocodingEnabled,
  busy,
  readOnly = false,
  onResolve,
  onPickPlace,
}: DraftGeometryPanelProps): JSX.Element {
  const places = draft.payload.places;
  let exact = 0;
  let approximate = 0;
  const unresolved = places.filter((place) => {
    const hasCoords = typeof place.lat === 'number' && typeof place.lng === 'number';
    if (!hasCoords || place.geo_status === 'unresolved') return true;
    if (place.geo_status === 'approximate') {
      approximate += 1;
      return false;
    }
    exact += 1;
    return false;
  });

  return (
    <section
      className="ta-card"
      data-testid="draft-geometry-panel"
      style={{ padding: '12px 14px', marginBottom: 12 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div>
          <b style={{ fontSize: 13 }}>地点坐标</b>
          <div className="ta-small ta-muted" data-testid="draft-geometry-summary">
            精确 {exact} · 近似 {approximate} · 未定位 {unresolved.length}
          </div>
        </div>
        {!readOnly ? (
          <Button
            size="small"
            variant="outlined"
            data-testid="draft-geo-resolve"
            disabled={busy || geocodingEnabled === false}
            onClick={onResolve}
          >
            {busy ? '解析中…' : '重新解析坐标'}
          </Button>
        ) : null}
      </div>

      {geocodingEnabled === false ? (
        <div className="ta-small ta-muted" data-testid="draft-geo-disabled" style={{ marginTop: 6 }}>
          服务端未配置坐标解析，可先手动补全；配置 GEOCODING_AMAP_KEY 并重启服务端后可一键重新解析。
        </div>
      ) : null}

      {unresolved.length > 0 ? (
        <ul
          data-testid="draft-geo-unresolved-list"
          style={{ listStyle: 'none', padding: 0, margin: '8px 0 0' }}
        >
          {unresolved.map((place) => (
            <li
              key={place.key}
              data-unresolved-place={place.key}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '3px 0',
                fontSize: 12,
              }}
            >
              <span>{place.name}</span>
              {!readOnly && draft.trip.places[place.key] ? (
                <button
                  type="button"
                  data-testid="draft-geo-pick"
                  onClick={() => onPickPlace(place.key)}
                  style={{ font: 'inherit', cursor: 'pointer' }}
                >
                  补全坐标
                </button>
              ) : (
                <span data-testid="draft-geo-pending" className="ta-muted">
                  待补全
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <div
          className="ta-small ta-muted"
          data-testid="draft-geo-all-resolved"
          style={{ marginTop: 6 }}
        >
          全部地点已有坐标。
        </div>
      )}
    </section>
  );
}

export default DraftGeometryPanel;
