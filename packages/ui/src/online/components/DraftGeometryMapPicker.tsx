/**
 * 对比修改模式的地图选点工作台。
 *
 * 与「完整预览」共用 TripMapOverlay（同一张地图 + 底部地点目录 + 坐标图标），
 * 同时复用 coordinate pick 状态机与确认条：在地图落点或点目录里的坐标图标后确认保存。
 * 保存成功后工作台保持打开，可直接继续选下一个地点；地图不可用时自动回退手工输入弹层。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildMapPayload, buildPlaceCard } from '@tripatlas/core/renderer';
import type { DraftView } from '../types/drafts.js';
import { TripMapOverlay, type TripMapOverlayFilter } from './TripMapOverlay.js';
import { CoordinatePickerDialog } from './coords/CoordinatePickerDialog.js';
import { CoordinatePickBar } from './coords/CoordinatePickBar.js';
import { useCoordinatePick } from './coords/useCoordinatePick.js';
import {
  buildCoordinatePickTargets,
  isSyntheticPlaceKey,
} from './coords/coordinateTargets.js';
import type { CoordinatePoint } from './coords/coordinateModel.js';

const EMPTY_FILTER: TripMapOverlayFilter = {};

export interface DraftGeometryMapPickerProps {
  draft: DraftView;
  /** 打开时聚焦并进入选点的地点 key；为空时只显示地图与目录。 */
  initialPlaceKey?: string | null;
  /** 保存 / 清除失败时的错误文案。 */
  error?: string | null;
  onClose: () => void;
  onSave: (placeKey: string, point: CoordinatePoint) => Promise<boolean> | boolean | void;
  onClear?: (placeKey: string) => Promise<boolean> | boolean | void;
}

/** 对比修改模式的地图选点工作台。 */
export function DraftGeometryMapPicker({
  draft,
  initialPlaceKey = null,
  error = null,
  onClose,
  onSave,
  onClear,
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
