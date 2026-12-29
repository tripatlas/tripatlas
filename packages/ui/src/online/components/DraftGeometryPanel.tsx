import Button from '@mui/material/Button';
import type { DraftView } from '../types/drafts';
import { referencedPlaceKeys } from '@tripatlas/core/renderer';
import { isSyntheticPlaceKey } from './coords/coordinateTargets';
import { coordinateGeoStatusOf } from './coords/CoordinateStatus';

export interface DraftGeometryPanelProps {
  draft: DraftView;
  busy?: boolean;
  readOnly?: boolean;
  onOpenMap: (placeKey?: string) => void;
}

/** 草稿评审页的坐标概览：只展示精确 / 近似 / 未定位数量，具体解析与选点在地图选点界面完成。 */
export function DraftGeometryPanel({ draft, busy = false, readOnly = false, onOpenMap }: DraftGeometryPanelProps) {
  const counts = { exact: 0, approximate: 0, unresolved: 0 };
  const referenced = referencedPlaceKeys(draft.payload);
  for (const place of draft.payload.places) {
    if (!referenced.has(place.key) || isSyntheticPlaceKey(place.key)) continue;
    counts[coordinateGeoStatusOf(place)] += 1;
  }
  const needsAttention = counts.unresolved > 0 || counts.approximate > 0;
  return (
    <section className={`ta-card ta-geo-panel${needsAttention ? '' : ' ta-geo-panel--compact'}`} data-testid="draft-geometry-panel">
      <div className="ta-geo-panel__head">
        <div className="ta-geo-panel__overview">
          <h3>地点坐标</h3>
          <span
            className={`ta-geo-panel__summary${needsAttention ? ' ta-geo-panel__summary--warn' : ''}`}
            data-testid="draft-geometry-summary"
          >
            {needsAttention
              ? `精确 ${counts.exact} · 近似 ${counts.approximate} · 未定位 ${counts.unresolved}`
              : counts.exact ? `精确 ${counts.exact}` : '暂无地点'}
          </span>
        </div>
        {!readOnly ? (
          <div className="ta-geo-panel__actions">
            <Button
              variant={needsAttention ? 'outlined' : 'text'}
              size="small"
              data-testid="draft-geo-map-open"
              disabled={busy}
              onClick={() => onOpenMap()}
            >
              地图选点
            </Button>
          </div>
        ) : null}
      </div>
      {needsAttention || readOnly ? (
        <p className="ta-geo-panel__hint">
          {readOnly
            ? '草稿已过期或已处理，仅可查看坐标概览。'
            : '可在地图中在线解析、选择候选地点或手动标点。'}
        </p>
      ) : null}
    </section>
  );
}
