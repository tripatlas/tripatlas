/**
 * 草稿坐标状态面板（紧凑）。
 * ---------------------------------------------------------------
 * 只在评审页顶部占一行：未定位数量 + 整份「在线解析」+「地图选点」入口。
 * 所有地点的坐标查看 / 逐点选点统一在共享地图工作台里完成，不再逐行堆按钮，
 * 也不再区分精确 / 近似这类用户感知不到的统计；在线解析的结果按真实结果显示。
 */
import Button from '@mui/material/Button';
import type {
  DraftGeometryOutcome,
  DraftGeometryPlaceResult,
  DraftGeometryReport,
  DraftView,
} from '../types/drafts.js';
import { coordinateGeoStatusOf } from './coords/CoordinateStatus.js';
import { isSyntheticPlaceKey } from './coords/coordinateTargets.js';

export interface DraftGeometryPanelProps {
  draft: DraftView;
  /** 服务端是否启用在线解析；null = 尚未取得状态。 */
  geocodingEnabled: boolean | null;
  /** 解析进行中。 */
  busy: boolean;
  /** 只读（草稿已过期 / 非待确认状态 / 已打回等）。 */
  readOnly?: boolean;
  /** 最近一次坐标操作的结果报告。 */
  report?: DraftGeometryReport | null;
  /** 已经尝试过在线解析、不应自动重复请求的地点 key。 */
  attemptedKeys?: ReadonlySet<string>;
  /** 整份「在线解析」（只解析没有坐标的地点）。 */
  onResolve: () => void;
  /** 打开共享地图选点工作台；可指定初始聚焦地点。 */
  onOpenMap: (placeKey?: string) => void;
  /** 选用在线解析返回的候选坐标（按手动选点保存）。 */
  onUseCandidate?: (placeKey: string, point: { lat: number; lng: number }) => void;
  /** 关闭解析结果。 */
  onDismissReport?: () => void;
}

const OUTCOME_LABELS: Record<DraftGeometryOutcome, string> = {
  resolved: '已定位',
  approximate: '已定位',
  unresolved: '未找到',
  ambiguous: '有多个候选',
  failed: '解析失败',
  kept: '保留原坐标',
  manual: '已保存',
  cleared: '已清除',
};

/** 结果摘要文案：按真实结果计数，不用笼统的“已解析”，也不提用户无感的精度差异。 */
function reportSummary(report: DraftGeometryReport): string {
  const parts: string[] = [];
  const { resolved, approximate, ambiguous, unresolved, failed, manual, cleared } = report.summary;
  const located = resolved + approximate;
  if (located) parts.push(`已定位 ${located}`);
  if (ambiguous) parts.push(`待选择 ${ambiguous}`);
  if (unresolved) parts.push(`未找到 ${unresolved}`);
  if (failed) parts.push(`解析失败 ${failed}`);
  if (manual) parts.push('坐标已保存');
  if (cleared) parts.push('坐标已清除');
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
  onOpenMap,
  onUseCandidate,
  onDismissReport,
}: DraftGeometryPanelProps): JSX.Element {
  // 编译后的 payload 会带合成地点（如 __origin）；这里只统计作者态真实地点。
  const places = draft.payload.places.filter(
    (place) => !isSyntheticPlaceKey(place.key) && Boolean(draft.trip.places[place.key]),
  );
  let unresolvedCount = 0;
  for (const place of places) {
    if (coordinateGeoStatusOf(place) === 'unresolved') unresolvedCount += 1;
  }
  const unresolvedKeys = places
    .filter((place) => coordinateGeoStatusOf(place) === 'unresolved')
    .map((place) => place.key);
  const mainUnresolved = unresolvedKeys[0] ?? '';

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
  const allAttempted = unresolvedKeys.length > 0 && unresolvedKeys.every((key) => attempted(key));
  const geocodingDisabled = geocodingEnabled === false;
  const resolveDisabled = busy || geocodingDisabled || unresolvedKeys.length === 0 || allAttempted;
  const reported = report ? report.places.filter((place) => place.outcome !== 'kept') : [];

  return (
    <section className="ta-card ta-geo-panel" data-testid="draft-geometry-panel">
      <div className="ta-geo-panel__head">
        <div className="ta-geo-panel__title">
          <span className="ta-geo-panel__heading">地点坐标</span>
          <span
            className={`ta-geo-panel__summary${unresolvedCount > 0 ? ' ta-geo-panel__summary--warn' : ''}`}
            data-testid="draft-geometry-summary"
          >
            {unresolvedCount > 0 ? `${unresolvedCount} 个未定位` : '坐标齐全'}
          </span>
        </div>
        {!readOnly ? (
          <div className="ta-geo-panel__actions">
            {unresolvedKeys.length > 0 ? (
              <Button
                size="small"
                variant="outlined"
                className="ta-geo-panel__resolve"
                data-testid="draft-geo-resolve"
                disabled={resolveDisabled}
                onClick={onResolve}
              >
                {busy ? '解析中…' : '在线解析'}
              </Button>
            ) : null}
            {places.length > 0 ? (
              <button
                type="button"
                className="ta-geo-btn ta-geo-btn--primary"
                data-testid="draft-geo-map-open"
                disabled={busy}
                onClick={() => onOpenMap(mainUnresolved || undefined)}
              >
                地图选点
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {geocodingDisabled && unresolvedCount > 0 && !readOnly ? (
        <div className="ta-small ta-muted ta-geo-panel__hint" data-testid="draft-geo-disabled">
          服务端未配置在线解析（缺少 GEOCODING_AMAP_KEY，或配置后未重启服务端）；可以直接在地图上选点。
        </div>
      ) : null}

      {!readOnly && allAttempted ? (
        <div className="ta-small ta-muted ta-geo-panel__hint" data-testid="draft-geo-attempted-hint">
          未定位地点已尝试在线解析，不会重复请求；可以在结果里选择候选，或直接在地图上选点。
        </div>
      ) : null}

      {readOnly && unresolvedCount > 0 ? (
        <div className="ta-small ta-muted ta-geo-panel__hint">还有地点未定位，当前草稿不可编辑坐标。</div>
      ) : null}

      {report && reported.length > 0 ? (
        <div className="ta-geo-result" data-testid="draft-geo-result" data-geo-action={report.action}>
          <div className="ta-geo-result__head">
            <div className="ta-geo-result__title">
              <b>
                {report.action === 'resolve' || report.action === 'resolve_place'
                  ? '解析结果'
                  : '坐标更新'}
              </b>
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
                    <div className="ta-geo-result__meta">{place.formatted_address}</div>
                  ) : null}
                  {place.outcome === 'ambiguous' ? (
                    <div className="ta-geo-result__meta">匹配到多个地点，请选择一个或在地图上选点。</div>
                  ) : null}
                  {place.outcome === 'unresolved' ? (
                    <div className="ta-geo-result__meta">没有找到可靠匹配，可以在地图上手动选点。</div>
                  ) : null}
                  {place.outcome === 'failed' ? (
                    <div className="ta-geo-result__meta">在线服务暂时不可用，可以稍后再试或在地图上选点。</div>
                  ) : null}
                  {failedish && !readOnly && candidates.length > 0 ? (
                    <div className="ta-geo-result__candidates" data-testid="draft-geo-candidates">
                      {candidates.map((candidate, index) => (
                        <button
                          key={`${candidate.name}-${index}`}
                          type="button"
                          className="ta-geo-candidate"
                          data-testid="draft-geo-candidate"
                          disabled={busy || !onUseCandidate}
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
                      <button
                        type="button"
                        className="ta-geo-btn"
                        data-testid="draft-geo-result-map"
                        disabled={busy}
                        onClick={() => onOpenMap(place.place_key)}
                      >
                        在地图上选点
                      </button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

export default DraftGeometryPanel;
