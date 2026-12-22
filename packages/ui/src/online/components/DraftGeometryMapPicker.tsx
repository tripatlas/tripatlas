/**
 * 对比修改模式的地图选点工作台。
 *
 * 与「完整预览」共用 TripMapOverlay（同一张地图 + 底部地点目录 + 坐标图标），
 * 同时复用 coordinate pick 状态机与确认条：在地图落点或点目录里的坐标图标后确认保存。
 * 保存成功后工作台保持打开，可直接继续选下一个地点；地图不可用时自动回退手工输入弹层。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildMapPayload, buildPlaceCard, mapDirectory, type MapDirectoryEntry } from '@tripatlas/core/renderer';
import type {
  DraftGeometryOutcome,
  DraftGeometryReport,
  DraftView,
} from '../types/drafts.js';
import { TripMapOverlay, type TripMapOverlayFilter } from './TripMapOverlay.js';
import { CoordinatePickerDialog } from './coords/CoordinatePickerDialog.js';
import { CoordinatePickBar } from './coords/CoordinatePickBar.js';
import { useCoordinatePick } from './coords/useCoordinatePick.js';
import {
  buildCoordinatePickTargets,
  isSyntheticPlaceKey,
} from './coords/coordinateTargets.js';
import {
  coordinateGeoStatusOf,
  coordinateSourceLabel,
  readCoordinateSource,
} from './coords/CoordinateStatus.js';
import type { CoordinatePoint } from './coords/coordinateModel.js';

const EMPTY_FILTER: TripMapOverlayFilter = {};
const EMPTY_ATTEMPTED: ReadonlySet<string> = new Set();

const OUTCOME_LABELS: Record<DraftGeometryOutcome, string> = {
  resolved: '已定位',
  approximate: '近似坐标',
  unresolved: '未找到',
  ambiguous: '有多个候选',
  failed: '解析失败',
  kept: '保留原坐标',
  manual: '已保存',
  cleared: '已清除',
};

function isLockedSource(source: ReturnType<typeof readCoordinateSource>): boolean {
  return source === 'manual' || source === 'import';
}

export interface DraftGeometryMapPickerProps {
  draft: DraftView;
  /** 打开时聚焦并进入选点的地点 key；为空时只显示地图与目录。 */
  initialPlaceKey?: string | null;
  /** 保存 / 清除失败时的错误文案。 */
  error?: string | null;
  onClose: () => void;
  onSave: (placeKey: string, point: CoordinatePoint) => Promise<boolean> | boolean | void;
  onClear?: (placeKey: string) => Promise<boolean> | boolean | void;
  /** 服务端是否启用在线坐标解析；null / false 时禁用在线解析按钮并提示。 */
  geocodingEnabled?: boolean | null;
  /** 在线解析 / 保存处理中。 */
  busy?: boolean;
  /** 草稿只读（过期 / 已处理）；隐藏操作按钮。 */
  readOnly?: boolean;
  report?: DraftGeometryReport | null;
  attemptedKeys?: ReadonlySet<string>;
  onResolve?: () => Promise<boolean> | boolean | void;
  onResolveApproximate?: () => Promise<boolean> | boolean | void;
  onResolvePlace?: (placeKey: string) => Promise<boolean> | boolean | void;
  onUseCandidate?: (placeKey: string, point: CoordinatePoint) => Promise<boolean> | boolean | void;
  onDismissReport?: () => void;
}

/** 对比修改模式的地图选点工作台。 */
export function DraftGeometryMapPicker({
  draft,
  initialPlaceKey = null,
  error = null,
  onClose,
  onSave,
  onClear,
  geocodingEnabled = null,
  busy = false,
  readOnly = false,
  report = null,
  attemptedKeys = EMPTY_ATTEMPTED,
  onResolve,
  onResolveApproximate,
  onResolvePlace,
  onUseCandidate,
  onDismissReport,
}: DraftGeometryMapPickerProps): JSX.Element | null {
  const payload = useMemo(() => buildMapPayload(draft.payload), [draft.payload]);
  const pick = useCoordinatePick({
    onSave,
    ...(onClear ? { onClear } : {}),
    error,
  });
  const initialKey =
    initialPlaceKey && !isSyntheticPlaceKey(initialPlaceKey) ? initialPlaceKey : '';
  const placeLocated = useCallback(
    (placeKey: string): boolean => {
      const place = draft.payload.places.find((item) => item.key === placeKey);
      return Boolean(
        place &&
          typeof place.lat === 'number' &&
          Number.isFinite(place.lat) &&
          typeof place.lng === 'number' &&
          Number.isFinite(place.lng) &&
          place.geo_status !== 'unresolved',
      );
    },
    [draft.payload.places],
  );
  const [spotKey, setSpotKey] = useState(() =>
    initialKey && placeLocated(initialKey) ? initialKey : '',
  );
  const [segmentKeys, setSegmentKeys] = useState<string[]>([]);
  const startedRef = useRef(false);

  // 打开时若指定了地点，直接聚焦并进入该地点的地图选点。
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (!initialKey) return;
    const input = buildCoordinatePickTargets(draft.payload, initialKey);
    if (input.targets.length > 0) pick.start(input, { manual: false });
    // 仅首次挂载启动一次；pick.start 身份稳定。
  }, []);

  // 选点模式下的 Esc 只取消当前拾取，不关闭整个地图工作台。
  useEffect(() => {
    if (!pick.session?.map) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') pick.cancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pick.cancel, pick.session]);

  const handleClose = useCallback((): void => {
    pick.cancel();
    onClose();
  }, [onClose, pick.cancel]);

  const handlePickCoords = useCallback(
    (placeKey: string, relatedKeys?: readonly string[]): void => {
      const input = buildCoordinatePickTargets(draft.payload, placeKey, relatedKeys);
      if (input.targets.length === 0) return;
      if (relatedKeys && relatedKeys.length > 1) {
        setSpotKey('');
        setSegmentKeys([...relatedKeys]);
      } else {
        // 未定位地点没有坐标，不能作为地图聚焦目标；保持全程视野让用户就近选点。
        setSpotKey(placeLocated(placeKey) ? placeKey : '');
        setSegmentKeys([]);
      }
      pick.start(input, { manual: false });
    },
    [draft.payload, pick.start, placeLocated],
  );

  const handleSelectPlace = useCallback((key: string): void => {
    setSpotKey(key);
    setSegmentKeys([]);
  }, []);

  const handleSelectSegment = useCallback((fromKey: string, toKey: string): void => {
    setSpotKey('');
    setSegmentKeys([fromKey, toKey]);
  }, []);

  const handleClearSpot = useCallback((): void => {
    setSpotKey('');
    setSegmentKeys([]);
  }, []);

  const session = pick.session;
  const focusKeys = spotKey ? [spotKey] : segmentKeys;
  const placeCard =
    !session?.map && spotKey ? buildPlaceCard(draft.payload, spotKey) : undefined;
  const pickBar =
    session?.map ? (
      <CoordinatePickBar
        targets={session.targets}
        activeKey={session.activeKey}
        picked={session.picked}
        busy={pick.busy}
        error={pick.error}
        variant="inline"
        onSelectTarget={pick.switchTarget}
        onCancel={pick.cancel}
        onConfirm={pick.confirm}
        testIdPrefix="draft-map-pick"
      />
    ) : null;

  const coordinatePlaces = draft.payload.places.map((place) => {
    const status = coordinateGeoStatusOf(place);
    const source = readCoordinateSource(place);
    return {
      key: place.key,
      name: place.name,
      status,
      source,
      synthetic: isSyntheticPlaceKey(place.key),
      eligible: status === 'approximate' && !isLockedSource(source),
    };
  });
  const placeStateByKey = new Map(coordinatePlaces.map((place) => [place.key, place] as const));
  const approximatePlaces = coordinatePlaces.filter((place) => place.status === 'approximate');
  const unresolvedPlaces = coordinatePlaces.filter((place) => place.status === 'unresolved');
  const exactCount = coordinatePlaces.filter((place) => place.status === 'exact').length;
  const untriedApproximateCount = approximatePlaces.filter(
    (place) => place.eligible && !attemptedKeys.has(place.key),
  ).length;
  const untriedUnresolvedCount = unresolvedPlaces.filter(
    (place) => !attemptedKeys.has(place.key),
  ).length;
  const geocodingUnavailable = geocodingEnabled !== true;
  const resolveApproximateDisabled =
    busy || readOnly || geocodingUnavailable || untriedApproximateCount === 0;
  const resolveMissingDisabled =
    busy || readOnly || geocodingUnavailable || untriedUnresolvedCount === 0;
  const reportedPlaces = report ? report.places.filter((place) => place.outcome !== 'kept') : [];
  const reportPlaceByKey = new Map(
    (report?.places ?? []).map((place) => [place.place_key, place] as const),
  );
  const reportCounts = reportedPlaces.reduce(
    (counts, place) => {
      if (place.outcome === 'resolved' || place.outcome === 'approximate' || place.outcome === 'manual') {
        counts.updated += 1;
      } else if (place.outcome === 'ambiguous') {
        counts.ambiguous += 1;
      } else if (place.outcome === 'unresolved' || place.outcome === 'failed') {
        counts.unresolved += 1;
      }
      return counts;
    },
    { updated: 0, ambiguous: 0, unresolved: 0 },
  );

  // 目录按日列出地点；把近似 / 未定位地点的快捷操作直接放进对应地点行，
  // 未出现在日程目录里的地点（如出发地、仅作为交通段端点的地点）统一收在目录末尾。
  const directoryEntries = useMemo(() => mapDirectory(draft.payload, EMPTY_FILTER), [draft.payload]);
  const firstSpotDayByKey = useMemo(() => {
    const days = new Map<string, number>();
    for (const entry of directoryEntries) {
      if (entry.kind === 'spot' && !days.has(entry.place_key)) days.set(entry.place_key, entry.day_no);
    }
    return days;
  }, [directoryEntries]);
  const leftoverPlaces = coordinatePlaces.filter((place) => !firstSpotDayByKey.has(place.key));

  const handleFocusForMap = useCallback(
    (placeKey: string): void => {
      pick.cancel();
      if (!isSyntheticPlaceKey(placeKey) && placeLocated(placeKey)) {
        setSpotKey(placeKey);
        setSegmentKeys([]);
      } else {
        setSpotKey('');
        setSegmentKeys([]);
      }
    },
    [pick.cancel, placeLocated],
  );

  const useCandidate = (placeKey: string, candidate: { lat: number; lng: number }): void => {
    void onUseCandidate?.(placeKey, candidate);
    handleFocusForMap(placeKey);
  };

  const renderPlaceActions = (
    place: (typeof coordinatePlaces)[number],
  ): JSX.Element | null => {
    if (readOnly || place.synthetic) return null;
    const canResolve =
      Boolean(onResolvePlace) &&
      (place.status === 'unresolved' || (place.status === 'approximate' && place.eligible));
    const attempted = attemptedKeys.has(place.key);
    const reportEntry = reportPlaceByKey.get(place.key);
    const pendingLabel =
      reportEntry?.outcome === 'ambiguous'
        ? '有多个候选待选择'
        : reportEntry?.outcome === 'unresolved' || reportEntry?.outcome === 'failed'
          ? '在线解析未找到'
          : attempted
            ? '已尝试解析'
            : null;
    const inlineReport =
      report?.action === 'resolve_place' && reportEntry?.place_key === place.key ? reportEntry : null;
    const inlineCandidates =
      inlineReport?.outcome === 'ambiguous' && inlineReport.candidates
        ? inlineReport.candidates
        : [];
    return (
      <div className="ta-geo-place-actions">
        <div className="ta-geo-row-actions">
          {pendingLabel ? <span className="ta-geo-row-tag">{pendingLabel}</span> : null}
          {canResolve ? (
            <button
              type="button"
              className="ta-geo-chip-btn ta-geo-chip-btn--accent"
              data-testid={`draft-geo-resolve-place-${place.key}`}
              disabled={busy || geocodingUnavailable}
              onClick={() => {
                void onResolvePlace?.(place.key);
              }}
            >
              {attempted ? '重新解析' : '在线解析'}
            </button>
          ) : null}
          <button
            type="button"
            className="ta-geo-chip-btn"
            data-testid={`draft-geo-map-pick-${place.key}`}
            onClick={() => handlePickCoords(place.key)}
          >
            地图选点
          </button>
        </div>
        {inlineCandidates.length > 0 ? (
          <div className="ta-geo-inline-candidates" data-testid={`draft-geo-inline-candidates-${place.key}`}>
            <span className="ta-geo-inline-candidates__title">选择一个候选坐标即可保存：</span>
            {inlineCandidates.map((candidate, index) => (
              <button
                key={`${candidate.name}-${candidate.lat}-${candidate.lng}-${index}`}
                type="button"
                className="ta-geo-inline-candidate"
                data-testid="draft-geo-inline-candidate"
                disabled={readOnly || busy}
                onClick={() => useCandidate(place.key, { lat: candidate.lat, lng: candidate.lng })}
              >
                <span className="ta-geo-inline-candidate__name">{candidate.name}</span>
                {candidate.formatted_address ? (
                  <span className="ta-geo-inline-candidate__addr">{candidate.formatted_address}</span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        {inlineReport && inlineReport.outcome !== 'ambiguous' && inlineReport.outcome !== 'kept' ? (
          <p className="ta-geo-inline-result" data-testid={`draft-geo-inline-result-${place.key}`}>
            {inlineReport.outcome === 'resolved' || inlineReport.outcome === 'approximate'
              ? '在线解析已更新坐标并写入草稿'
              : '未找到可靠候选，可在上方结果中查看或直接地图选点'}
          </p>
        ) : null}
      </div>
    );
  };

  const renderEntryExtra = (entry: MapDirectoryEntry): JSX.Element | null => {
    if (entry.kind !== 'spot') return null;
    if (firstSpotDayByKey.get(entry.place_key) !== entry.day_no) return null;
    const place = placeStateByKey.get(entry.place_key);
    if (!place || (place.status !== 'approximate' && place.status !== 'unresolved')) return null;
    return renderPlaceActions(place);
  };

  const leftoverPanel =
    leftoverPlaces.length > 0 ? (
      <section className="ta-geo-leftover" data-testid="draft-geo-leftover">
        <div className="ta-geo-leftover__title">未列入日程的地点</div>
        <ul className="ta-geo-leftover__list">
          {leftoverPlaces.map((place) => (
            <li key={place.key} className="ta-geo-leftover__row" data-testid={`draft-geo-leftover-${place.key}`}>
              <div className="ta-geo-leftover__main">
                <span className="ta-geo-leftover__name">
                  {place.name}
                  {place.synthetic ? '（出发地）' : ''}
                </span>
                <span className={`ta-geo-status-tag ta-geo-status-tag--${place.status}`}>
                  {place.status === 'exact' ? '精确' : place.status === 'approximate' ? '近似' : '未定位'}
                </span>
                {place.source ? (
                  <span className="ta-geo-leftover__meta">{coordinateSourceLabel(place.source)}</span>
                ) : null}
              </div>
              {renderPlaceActions(place)}
            </li>
          ))}
        </ul>
      </section>
    ) : null;

  const tasksPanel = (
    <div className="ta-geo-map-tasks" data-testid="draft-geo-map-tasks">
      <div className="ta-geo-map-tasks__summary" data-testid="draft-geo-map-summary">
        <span className="ta-geo-summary-chip ta-geo-summary-chip--exact">精确 {exactCount}</span>
        <span className="ta-geo-summary-chip ta-geo-summary-chip--approximate">近似 {approximatePlaces.length}</span>
        <span className="ta-geo-summary-chip ta-geo-summary-chip--unresolved">未定位 {unresolvedPlaces.length}</span>
      </div>
      {error && !readOnly ? (
        <p className="ta-geo-map-error" role="alert" data-testid="draft-geo-map-error">
          {error}
        </p>
      ) : null}
      {geocodingUnavailable && !readOnly && approximatePlaces.length + unresolvedPlaces.length > 0 ? (
        <p className="ta-geo-hint" data-testid="draft-geo-disabled">
          服务端尚未启用在线坐标解析，请配置地理编码服务；当前仍可在地图上手动选点。
        </p>
      ) : null}

      {!readOnly && (approximatePlaces.length > 0 || unresolvedPlaces.length > 0) ? (
        <div className="ta-geo-workbench__actions">
          {approximatePlaces.length > 0 ? (
            <button
              type="button"
              className="ta-geo-bulk-btn"
              data-testid="draft-geo-resolve-approximate"
              disabled={resolveApproximateDisabled}
              onClick={() => {
                void onResolveApproximate?.();
              }}
            >
              {busy ? '解析中…' : `在线解析近似（${untriedApproximateCount}）`}
            </button>
          ) : null}
          {unresolvedPlaces.length > 0 ? (
            <button
              type="button"
              className="ta-geo-bulk-btn ta-geo-bulk-btn--missing"
              data-testid="draft-geo-resolve-missing"
              disabled={resolveMissingDisabled}
              onClick={() => {
                void onResolve?.();
              }}
            >
              {busy ? '解析中…' : `在线解析未定位（${untriedUnresolvedCount}）`}
            </button>
          ) : null}
        </div>
      ) : null}

      {approximatePlaces.length === 0 && unresolvedPlaces.length === 0 ? (
        <p className="ta-geo-hint">全部地点坐标已齐全</p>
      ) : null}

      {report && reportedPlaces.length > 0 ? (
        <div className="ta-geo-result" data-testid="draft-geo-result" data-geo-action={report.action}>
          <div className="ta-geo-result__head">
            <div className="ta-geo-result__heading">
              <strong>解析结果</strong>
              <span className="ta-geo-result__summary" data-testid="draft-geo-result-summary">
                已更新 {reportCounts.updated}
                {reportCounts.ambiguous > 0 ? ` · 待选择 ${reportCounts.ambiguous}` : ''}
                {reportCounts.unresolved > 0 ? ` · 未找到 ${reportCounts.unresolved}` : ''}
              </span>
            </div>
            <button
              type="button"
              className="ta-geo-result__close"
              data-testid="draft-geo-result-close"
              onClick={() => onDismissReport?.()}
              aria-label="关闭解析结果"
            >
              ×
            </button>
          </div>
          <p className="ta-geo-result__help">
            已更新的坐标会直接写入草稿，无需再次保存；有多个候选时点击候选即可采用，未找到的地点可在地图上选点。
          </p>
          <ul className="ta-geo-result__list">
            {reportedPlaces.map((item) => (
              <li
                key={item.place_key}
                className="ta-geo-result__row"
                data-result-place={item.place_key}
                data-geo-outcome={item.outcome}
                data-testid={`draft-geo-result-${item.place_key}`}
              >
                <div className="ta-geo-result__rowhead">
                  <span>{item.place_name}</span>
                  <span className="ta-geo-result__outcome" data-testid="draft-geo-result-outcome">
                    {OUTCOME_LABELS[item.outcome]}
                  </span>
                </div>
                {item.formatted_address ? (
                  <div className="ta-geo-result__meta">{item.formatted_address}</div>
                ) : null}
                {item.candidates && item.candidates.length > 0 ? (
                  <div className="ta-geo-result__candidates">
                    <div className="ta-geo-result__hint">点击候选坐标直接保存：</div>
                    {item.candidates.map((candidate, index) => (
                      <button
                        key={`${candidate.name}-${candidate.lat}-${candidate.lng}-${index}`}
                        type="button"
                        className="ta-geo-candidate"
                        data-testid="draft-geo-candidate"
                        disabled={readOnly || busy}
                        onClick={() => useCandidate(item.place_key, { lat: candidate.lat, lng: candidate.lng })}
                      >
                        {candidate.name}
                        {candidate.formatted_address ? ` · ${candidate.formatted_address}` : ''}
                      </button>
                    ))}
                  </div>
                ) : null}
                {!readOnly &&
                (item.outcome === 'ambiguous' ||
                  item.outcome === 'unresolved' ||
                  item.outcome === 'failed') ? (
                  <button
                    type="button"
                    className="ta-geo-btn"
                    data-testid="draft-geo-result-map"
                    onClick={() => handlePickCoords(item.place_key)}
                  >
                    在地图上选点
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      <TripMapOverlay
        data={draft.payload}
        payload={payload}
        filter={EMPTY_FILTER}
        focusKeys={focusKeys}
        empty={false}
        spotKey={spotKey}
        segmentKeys={segmentKeys}
        placeCard={placeCard}
        enableMap
        onClose={handleClose}
        onSelectPlace={handleSelectPlace}
        onSelectSegment={handleSelectSegment}
        onClearSpot={handleClearSpot}
        onPickCoords={handlePickCoords}
        picking={Boolean(session?.map)}
        pickMarker={session?.picked ?? null}
        onPickPoint={pick.pick}
        onPickUnavailable={pick.fallbackToManual}
        pickBar={pickBar}
        sheetIntro={tasksPanel}
        sheetFooter={leftoverPanel}
        renderEntryExtra={renderEntryExtra}
        sheetTitle="选择地点坐标"
        testIdPrefix="draft-geo-map"
        desktopSide
      />
      {session && !session.map ? (
        <CoordinatePickerDialog
          open
          testIdPrefix="draft-geo"
          targets={session.targets}
          initialKey={session.activeKey}
          busy={pick.busy}
          error={pick.error}
          onClose={() => pick.cancel()}
          onConfirm={(key, point) => pick.confirmManual(key, point)}
          {...(onClear ? { onClear: (key: string) => pick.clearManual(key) } : {})}
        />
      ) : null}
    </>
  );
}

export default DraftGeometryMapPicker;
