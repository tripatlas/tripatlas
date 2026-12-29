/**
 * 可复用的行程编辑画布。
 * ---------------------------------------------------------------
 * 当前行程页（`ItineraryTab`）与草稿工作台共用同一份画布：
 * - 行程正文仍**完全**由 `@tripatlas/core/renderer` 经 `TripSurface` 产出，画布不重画任何行程内容；
 * - `canEdit` 为真时把 `inlineEdit` 事件委托叠到渲染器 DOM 上，并挂载添加地点弹层、
 *   地点详情栏与交通详情栏；为假时只读展示，不注入任何编辑入口；
 * - 所有编辑都先翻译成 `@tripatlas/core` 的纯语义操作并应用到传入的 `trip`，
 *   再通过 `onApply((trip) => nextTrip)` 交给宿主（当前行程页与草稿工作台都写入本地编辑缓冲，
 *   普通字段由上方工具栏显式保存；地图坐标由宿主回调确认即自动保存）。
 *
 * 画布不持有行程数据，也不调用服务；`data` 只用于渲染与读取当前值，
 * `trip` 是语义操作的作用对象。宿主切换数据时画布内的选中态按稳定 ID 重新解析，
 * 地点 / 交通段消失时对应详情栏自动收起。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import Button from '@mui/material/Button';
import {
  applyTripOps,
  opsForAddPlaceToDay,
  opsForCycleSegmentMode,
  opsForMovePlaceToDay,
  opsForRemovePlaceFromDay,
  opsForRemoveSegmentMove,
  opsForReorderPlace,
  opsForReorderPlaceByKey,
  opsForSetSegmentMode,
  opsForTextEdit,
  opsForUpdateSegmentMove,
  orderedRealSteps,
  type Trip,
  type TripMoveMode,
  type TripOp,
  type TripSlot,
} from '@tripatlas/core';
import type { TripData } from '@tripatlas/core/types';
import { TripSurface, type TripNodeDetail, type TripSurfaceProps } from './TripSurface.js';
import { AddPlaceSheet, type AddPlaceInput, type AddPlacePeriod } from './AddPlaceSheet.js';
import { AddSegmentPanel } from './AddSegmentPanel.js';
import { FloatingNotice, FloatingNotices } from './FloatingNotice.js';
import { PlaceDetailPanel } from './PlaceDetailPanel.js';
import { SegmentDetailPanel } from './SegmentDetailPanel.js';
import { MapToggleButton } from './MapToggleButton.js';
import { isSyntheticPlaceKey } from './coords/coordinateTargets.js';
import type { CoordinatePoint } from './coords/CoordinatePickerDialog.js';
import type { CoordinateSaveResult } from './coords/useCoordinatePick.js';
import { attachInlineEdit } from '../lib/inlineEdit.js';
import { getHostPort } from '../host.js';
import { opForAttrsPatch, opForRatingPatch } from '../lib/placeEditFields.js';
import {
  parseSegmentFieldEdit,
  segmentEditFields,
  segmentTransitDetail,
} from '../lib/segmentEditFields.js';
import type { PlaceAttrsPatch, RatingPatch } from '@tripatlas/core/edit';

/** 画布编辑提交回调：接收一个把当前行程变成新行程的纯函数。 */
export type ItineraryApply = (mutate: (trip: Trip) => Trip) => void;

/** 行程画布属性。 */
export interface ItineraryCanvasProps {
  /** 当前作者态行程（语义操作的作用对象）。 */
  trip: Trip;
  /** 当前渲染视图（由 `trip` 编译得到）。 */
  data: TripData;
  /** 是否允许编辑（写权限 / 草稿可编辑）。为 false 时只读，不注入任何编辑入口。 */
  canEdit: boolean;
  /** 提交一处编辑（把 `(trip) => nextTrip` 交给宿主）。 */
  onApply: ItineraryApply;
  /** 同源渲染宿主引用（可选；不传时画布自建）。 */
  hostRef?: RefObject<HTMLDivElement>;
  /** 需要聚焦的地点 key。 */
  focusKeys?: string[];
  /** 高度（传给 TripSurface，缺省 `100%`）。 */
  height?: string;
  /** 渲染布局（缺省 `embedded`）。 */
  layout?: TripSurfaceProps['layout'];
  /** 实际记账数据（仅登录态传入）。 */
  actuals?: TripSurfaceProps['actuals'];
  /** 点中行程节点（「记一笔」叠加层据此定位）。 */
  onNodeSelect?: (detail: TripNodeDetail) => void;
  /** 全屏地图浮层是否打开（受控）。 */
  mapOpen?: boolean;
  /** 请求关闭全屏地图浮层。 */
  onMapClose?: () => void;
  /** 传入时在渲染器 `#trip-actions` 槽位显示「地图」入口（窄屏全屏地图）。 */
  onMapOpen?: () => void;
  /** 是否显示地图入口（缺省：传了 onMapOpen 就显示）。 */
  showMapToggle?: boolean;
  /** 地图入口 `data-testid`（缺省 `itinerary-map-toggle`）。 */
  mapToggleTestId?: string;
  /** 显示在地图入口旁的内容工具栏动作（如草稿编辑开关）。 */
  toolbarAction?: ReactNode;
  /** 坐标保存回调（可编辑时生效；不传时画布把选点写回行程）。 */
  onSaveCoords?: (placeKey: string, point: CoordinatePoint) => CoordinateSaveResult;
  /** 坐标清除回调（可编辑时生效；不传时画布清除行程里的坐标）。 */
  onClearCoords?: (placeKey: string) => CoordinateSaveResult;
  /** 宿主坐标错误提示。 */
  coordsError?: string | null;
  /** 开始一次坐标编辑时通知宿主。 */
  onCoordPickStart?: () => void;
  /** 有编辑权限即可在某次拾取开始时进入编辑态（不要求先点「编辑」）。 */
  canEditCoords?: boolean;
  /** 只读时是否在卡片上显示不可点击的坐标状态图标（缺省不显示；对比页显式传入）。 */
  readOnlyCoords?: boolean;
  /** 叠加在行程之上的额外节点（如「记一笔」叠加层）；画布原样渲染。 */
  recordSlot?: ReactNode;
  /** 根容器额外类名。 */
  className?: string;
  /** 计划 id：传入时跨重挂持久化渲染器日期与视图 tab。 */
  renderStateScope?: string;
  itineraryEntry?: TripSurfaceProps['itineraryEntry'];
}

/** 把时段选择翻译成核心支持的 `TripSlot | undefined`。 */
function slotForPeriod(period: AddPlacePeriod): TripSlot | undefined {
  return period === 'morning' || period === 'afternoon' || period === 'evening'
    ? period
    : undefined;
}

/**
 * 往某天末尾添加地点（纯函数，供画布与测试复用）。
 *
 * - 「未定」不写 `slot`（核心会按位置兜底推断，`TripSlot` 目前没有未定值）；
 * - 「全天」核心没有独立时段：不写 `slot`，把「全天」写进步骤说明；
 * - 备注写入步骤说明（`do`），避免覆盖已有地点的备注字段。
 */
export function tripWithAddedPlace(trip: Trip, dayNo: number, input: AddPlaceInput): Trip {
  const slot = slotForPeriod(input.period);
  const ops = opsForAddPlaceToDay(trip, dayNo, {
    name: input.name,
    ...(slot ? { slot } : {}),
  });
  const addedStepId = ops.find((op): op is Extract<TripOp, { op: 'addStep' }> => op.op === 'addStep')?.step.id;
  let next = applyTripOps(trip, ops);
  const day = next.days[dayNo - 1];
  if (!day) return next;
  const added =
    (addedStepId ? day.steps.find((step) => step.id === addedStepId) : undefined) ??
    day.steps[day.steps.length - 1];
  const note = input.note?.trim() ?? '';
  if (!added) return next;
  const extra: TripOp[] = [];
  if (input.period === 'allday') {
    extra.push({
      op: 'setStepDo',
      step_id: added.id,
      do: note !== '' ? `全天：${note}` : `全天游览${input.name}`,
    });
  } else if (note !== '') {
    extra.push({ op: 'setStepDo', step_id: added.id, do: note });
  }
  if (extra.length > 0) next = applyTripOps(next, extra);
  return next;
}

/** 详情栏当前选中的地点（按稳定 key 记录）。 */
interface SelectedPlace {
  dayNo: number;
  placeKey: string;
}

/** 详情栏当前选中的交通段（按稳定 segment id 记录）。 */
interface SelectedSegment {
  dayNo: number;
  segmentId: string;
}

/** 「＋ 交通」抽屉的目标：arrivalStepId 是该段到达步骤，补丁写到它的 move 上。 */
interface AddSegmentTarget {
  dayNo: number;
  arrivalStepId: string;
  fromName: string;
  toName: string;
  /** 桌面端气泡的锚点（触发胶囊）；从提示条快捷进入时为空。 */
  anchor?: HTMLElement | null;
}

/** 取地点名称（找不到时退回 key）。 */
function placeNameOf(trip: Trip, key: string): string {
  return trip.places[key]?.name ?? key;
}

/**
 * 可复用的行程编辑画布。
 *
 * @param props 见 {@link ItineraryCanvasProps}
 */
export function ItineraryCanvas({
  trip,
  data,
  canEdit,
  onApply,
  hostRef: hostRefProp,
  focusKeys,
  height = '100%',
  layout = 'embedded',
  actuals,
  onNodeSelect,
  mapOpen = false,
  onMapClose,
  onMapOpen,
  showMapToggle = true,
  mapToggleTestId = 'itinerary-map-toggle',
  toolbarAction,
  onSaveCoords,
  onClearCoords,
  coordsError,
  onCoordPickStart,
  canEditCoords,
  readOnlyCoords,
  recordSlot,
  className,
  renderStateScope,
  itineraryEntry,
}: ItineraryCanvasProps): JSX.Element {
  const innerHostRef = useRef<HTMLDivElement | null>(null);
  const hostRef = hostRefProp ?? innerHostRef;
  const [selected, setSelected] = useState<SelectedPlace | null>(null);
  const [selectedSegment, setSelectedSegment] = useState<SelectedSegment | null>(null);
  const [addPlaceDay, setAddPlaceDay] = useState<number | null>(null);
  const [addSegment, setAddSegment] = useState<AddSegmentTarget | null>(null);
  const [addedNotice, setAddedNotice] = useState<{ dayNo: number; placeName: string } | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);

  /** 事件委托层与弹层回调总是读到当帧最新的数据与提交函数。 */
  const dataRef = useRef(data);
  dataRef.current = data;
  const tripRef = useRef(trip);
  tripRef.current = trip;
  const applyRef = useRef(onApply);
  applyRef.current = onApply;

  // 宿主 DOM 在布局阶段写入，渲染器重画会重建 `#trip-actions` 槽位：每次提交后
  // 同步重新解析，地图入口按钮与隐藏态都在首帧绘制前就位（不等被动 effect 下一帧）。
  useLayoutEffect(() => {
    const host = hostRef.current;
    const slot = host?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  // 只读时收起全部编辑弹层。
  useEffect(() => {
    if (canEdit) return;
    setAddPlaceDay(null);
    setAddSegment(null);
    setAddedNotice(null);
    setSelected(null);
    setSelectedSegment(null);
  }, [canEdit]);

  /** 把一组语义操作应用到传入 trip 上，再交给宿主。 */
  const applyOps = useCallback((produce: (current: Trip) => TripOp | TripOp[]): void => {
    applyRef.current((current) => {
      const produced = produce(current);
      return applyTripOps(current, Array.isArray(produced) ? produced : [produced]);
    });
  }, []);

  // 挂载 / 卸载就地编辑交互层（无编辑权限时一个监听器都不挂）。
  useEffect(() => {
    if (!canEdit) return undefined;
    const host = hostRef.current;
    if (!host) return undefined;
    host.setAttribute('data-ta-editing', '1');
    const detach = attachInlineEdit(host, {
      enabled: true,
      getData: () => dataRef.current,
      onHapticFeedback: () => {
        try {
          getHostPort().vibrate?.(8);
        } catch {
          // 不支持震动：忽略。
        }
      },
      onTextCommit: (eid, text) =>
        applyRef.current((current) => applyTripOps(current, opsForTextEdit(current, eid, text))),
      onReorder: (dayNo, fromIndex, toIndex) => {
        try {
          applyRef.current((current) =>
            applyTripOps(current, opsForReorderPlace(current, dayNo, fromIndex, toIndex)),
          );
        } catch {
          // 位置已过期（列表刚被其他修改刷新）时静默忽略，不让一次拖拽打断页面。
        }
      },
      onReorderPlaces: (dayNo, fromKey, targetKey) => {
        try {
          applyRef.current((current) =>
            applyTripOps(current, opsForReorderPlaceByKey(current, dayNo, fromKey, targetKey)),
          );
        } catch {
          // 同上：数据已变化导致的重排失效不产生未捕获异常。
        }
      },
      onMoveToDay: (fromDayNo, placeKey, toDayNo) =>
        applyRef.current((current) =>
          applyTripOps(current, opsForMovePlaceToDay(current, fromDayNo, placeKey, toDayNo)),
        ),
      onRequestAddPlace: (dayNo) => setAddPlaceDay(dayNo),
      onRequestAddSegment: (dayNo, targetIndex, anchor) => {
        try {
          const steps = orderedRealSteps(tripRef.current, dayNo);
          const target = steps[targetIndex];
          const previous = steps[targetIndex - 1];
          if (!target || !previous) return;
          setAddPlaceDay(null);
          setSelected(null);
          setSelectedSegment(null);
          setAddSegment({
            dayNo,
            arrivalStepId: target.id,
            fromName: placeNameOf(tripRef.current, previous.place),
            toName: placeNameOf(tripRef.current, target.place),
            anchor,
          });
        } catch {
          // 数据刚被刷新导致目标失效时静默忽略，不打断页面。
        }
      },
      onCycleSegmentMode: (segmentId) =>
        applyRef.current((current) =>
          applyTripOps(current, opsForCycleSegmentMode(current, segmentId)),
        ),
      // 合成地点（如起点 __origin）属于计划级数据，不提供地点详情编辑。
      onSelectPlace: (dayNo, placeKey) => {
        if (isSyntheticPlaceKey(placeKey)) return;
        setSelected({ dayNo, placeKey });
      },
      onSelectSegment: (dayNo, segmentId) => {
        // 编译器生成的接驳 / 返程段（__stay-* 等）只读，不打开可编辑面板。
        if (segmentId.startsWith('__')) return;
        setSelectedSegment({ dayNo, segmentId });
      },
    });
    return () => {
      detach();
      host.removeAttribute('data-ta-editing');
    };
  }, [canEdit, hostRef]);

  /** 详情栏用的当前选中地点（稳定 key 解析）。 */
  const selectedPlace = useMemo(() => {
    if (!selected) return null;
    return data.places.find((place) => place.key === selected.placeKey) ?? null;
  }, [selected, data]);

  const panelRating = selected ? data.ratings[selected.placeKey] : undefined;

  const segmentPanel = useMemo(() => {
    const segment = selectedSegment
      ? (data.segments.find((item) => item.id === selectedSegment.segmentId) ?? null)
      : null;
    if (!segment) {
      return { found: false, fields: [], fromName: '', toName: '', mode: 'walk' as TripMoveMode };
    }
    const transit = segmentTransitDetail(data, segment);
    const rawStep = trip.days.flatMap((day) => day.steps).find((step) => step.id === segment.id);
    const move = rawStep?.move;
    const nameOf = (key: string): string =>
      data.places.find((place) => place.key === key)?.name ?? key;
    return {
      found: true,
      fields: segmentEditFields(segment, transit, move),
      fromName: nameOf(segment.from_key),
      toName: nameOf(segment.to_key),
      mode: move?.mode ?? ('walk' as TripMoveMode),
    };
  }, [selectedSegment, data, trip]);

  // 数据变化（撤销 / 删除 / 切换草稿）后，已消失的选中项自动收起。
  useEffect(() => {
    if (!selected) return;
    if (!data.places.some((place) => place.key === selected.placeKey)) setSelected(null);
  }, [data, selected]);
  useEffect(() => {
    if (!selectedSegment) return;
    if (!data.segments.some((segment) => segment.id === selectedSegment.segmentId)) {
      setSelectedSegment(null);
    }
  }, [data, selectedSegment]);

  const handleClosePanel = useCallback((): void => setSelected(null), []);
  const handleCloseSegmentPanel = useCallback((): void => setSelectedSegment(null), []);

  const handleAttrsChange = useCallback(
    (patch: PlaceAttrsPatch): void => {
      const target = selected;
      if (!target) return;
      applyOps((current) => opForAttrsPatch(current, target.placeKey, patch));
    },
    [applyOps, selected],
  );

  const handleRatingChange = useCallback(
    (patch: RatingPatch): void => {
      const target = selected;
      if (!target) return;
      applyOps((current) => opForRatingPatch(current, target.placeKey, patch));
    },
    [applyOps, selected],
  );

  const handleRemoveFromDay = useCallback((): void => {
    const target = selected;
    if (!target) return;
    applyOps((current) => opsForRemovePlaceFromDay(current, target.dayNo, target.placeKey));
    setSelected(null);
  }, [applyOps, selected]);

  const handleSegmentFieldCommit = useCallback(
    (key: string, text: string): true | string => {
      const target = selectedSegment;
      if (!target) return true;
      const rawStep = tripRef.current.days.flatMap((day) => day.steps).find((step) => step.id === target.segmentId);
      const result = parseSegmentFieldEdit(dataRef.current, target.segmentId, key, text, rawStep?.move);
      if (!result.ok) return result.message;
      if (!result.patch) return true;
      try {
        applyOps((current) => opsForUpdateSegmentMove(current, target.segmentId, result.patch!));
      } catch (error) {
        return error instanceof Error ? error.message : '修改未生效';
      }
      return true;
    },
    [applyOps, selectedSegment],
  );

  const handleSegmentModeChange = useCallback(
    (mode: TripMoveMode): void => {
      const target = selectedSegment;
      if (!target) return;
      applyOps((current) => opsForSetSegmentMode(current, target.segmentId, mode));
    },
    [applyOps, selectedSegment],
  );

  const handleRemoveSegment = useCallback((): void => {
    const target = selectedSegment;
    if (!target) return;
    applyOps((current) => opsForRemoveSegmentMove(current, target.segmentId));
    setSelectedSegment(null);
  }, [applyOps, selectedSegment]);

  /** 默认坐标保存：把手动坐标写进行程（source = manual，不直接调高德）。 */
  const applyCoordPoint = useCallback(
    (placeKey: string, point: CoordinatePoint): boolean => {
      applyOps((current) => opForAttrsPatch(current, placeKey, { lat: point.lat, lng: point.lng }));
      return true;
    },
    [applyOps],
  );

  /** 默认坐标清除：清掉该地点坐标。 */
  const clearCoordPoint = useCallback(
    (placeKey: string): boolean => {
      applyOps((current) =>
        opForAttrsPatch(current, placeKey, { lat: undefined, lng: undefined }),
      );
      return true;
    },
    [applyOps],
  );

  const existingNames = useMemo(
    () => Array.from(new Set(data.places.map((place) => place.name))).filter(Boolean),
    [data],
  );

  const addPlaceDayTitle =
    addPlaceDay !== null
      ? (data.days.find((day) => day.day_no === addPlaceDay)?.title ?? '')
      : '';

  /** 刚添加的地点前面是否有可接交通的地点（决定提示条上的「加交通」快捷动作是否出现）。 */
  const quickAddSegmentTarget = useMemo<AddSegmentTarget | null>(() => {
    if (!addedNotice) return null;
    try {
      const steps = orderedRealSteps(trip, addedNotice.dayNo);
      let index = -1;
      for (let i = steps.length - 1; i >= 0; i -= 1) {
        if (placeNameOf(trip, steps[i]!.place) === addedNotice.placeName) {
          index = i;
          break;
        }
      }
      if (index < 1) return null;
      const target = steps[index]!;
      const previous = steps[index - 1]!;
      return {
        dayNo: addedNotice.dayNo,
        arrivalStepId: target.id,
        fromName: placeNameOf(trip, previous.place),
        toName: placeNameOf(trip, target.place),
      };
    } catch {
      return null;
    }
  }, [addedNotice, trip]);

  const saveCoords = onSaveCoords ?? applyCoordPoint;
  const clearCoords = onClearCoords ?? clearCoordPoint;
  // 普通仅查看 / 历史版本不显示坐标图标；只有对比页等显式只读场景才展示静态状态。
  const readonly = Boolean(readOnlyCoords);

  const mapButton = onMapOpen ? (
    <MapToggleButton testId={mapToggleTestId} onClick={() => onMapOpen()} />
  ) : null;

  const mapVisible = showMapToggle && onMapOpen && Boolean(mapButton);
  const mapTogglePortal =
    actionSlot && (mapVisible || toolbarAction)
      ? createPortal(
          <span className="ta-editbar" data-testid="itinerary-map-bar">
            {mapVisible ? mapButton : null}
            {toolbarAction}
          </span>,
          actionSlot,
        )
      : null;

  return (
    <div
      className={className ? `ta-itinerary-canvas ${className}` : 'ta-itinerary-canvas'}
      data-testid="itinerary-canvas"
      data-can-edit={canEdit ? '1' : '0'}
      style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    >
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <TripSurface
          data={data}
          hostRef={hostRef}
          {...(focusKeys ? { focusKeys } : {})}
          height={height}
          layout={layout}
          {...(actuals !== undefined ? { actuals } : {})}
          {...(onNodeSelect ? { onNodeSelect } : {})}
          mapOpen={mapOpen}
          inlineMapHidden={mapVisible}
          {...(mapVisible && itineraryEntry ? { onMapOpen } : {})}
          {...(onMapClose ? { onMapClose } : {})}
          {...(canEdit || canEditCoords
            ? { onSaveCoords: saveCoords, onClearCoords: clearCoords }
            : {})}
          {...(coordsError !== undefined ? { coordsError } : {})}
          {...(onCoordPickStart ? { onCoordPickStart } : {})}
          {...(readonly ? { readOnlyCoords: true } : {})}
          {...(renderStateScope ? { renderStateScope } : {})}
          {...(itineraryEntry ? { itineraryEntry } : {})}
        />
        {recordSlot}
      </div>

      {mapTogglePortal}

      {canEdit ? (
        <>
          <AddPlaceSheet
            open={addPlaceDay !== null}
            dayNo={addPlaceDay}
            {...(addPlaceDayTitle !== '' ? { dayTitle: addPlaceDayTitle } : {})}
            existingNames={existingNames}
            onClose={() => setAddPlaceDay(null)}
            onSubmit={(dayNo, input) => {
              applyRef.current((current) => tripWithAddedPlace(current, dayNo, input));
              setAddedNotice({ dayNo, placeName: input.name.trim() });
            }}
          />
          <AddSegmentPanel
            key={addSegment ? `${addSegment.dayNo}:${addSegment.arrivalStepId}` : 'none'}
            open={addSegment !== null}
            dayNo={addSegment?.dayNo ?? 1}
            fromName={addSegment?.fromName ?? ''}
            toName={addSegment?.toName ?? ''}
            onCancel={() => setAddSegment(null)}
            onSubmit={(patch) => {
              const target = addSegment;
              if (!target) return;
              try {
                applyOps((current) => opsForUpdateSegmentMove(current, target.arrivalStepId, patch));
              } catch {
                // 目标步骤已不存在时不写入，直接收起抽屉。
              }
              setAddSegment(null);
            }}
          />
          <FloatingNotices>
          <FloatingNotice
            open={addedNotice !== null}
            tone="success"
            autoHideMs={3000}
            onClose={() => setAddedNotice(null)}
            testId="itinerary-added-place-notice"
            action={
              quickAddSegmentTarget ? (
                <Button
                  size="small"
                  variant="outlined"
                  data-testid="itinerary-add-segment-quick"
                  onClick={() => {
                    setAddedNotice(null);
                    setSelected(null);
                    setSelectedSegment(null);
                    setAddSegment(quickAddSegmentTarget);
                  }}
                  sx={{ minHeight: 30, py: 0, px: 1.25, fontSize: 12.5 }}
                >
                  加交通
                </Button>
              ) : undefined
            }
          >
            {addedNotice ? `已添加「${addedNotice.placeName}」到第 ${addedNotice.dayNo} 天` : ''}
          </FloatingNotice>
          </FloatingNotices>
          <PlaceDetailPanel
            key={`place:${selected?.placeKey ?? 'none'}`}
            open={selected !== null && selectedPlace !== null}
            dayNo={selected?.dayNo ?? 1}
            place={selectedPlace}
            {...(panelRating ? { rating: panelRating } : {})}
            rawPlace={selected ? (trip.places[selected.placeKey] ?? null) : null}
            onClose={handleClosePanel}
            onAttrsChange={handleAttrsChange}
            onRatingChange={handleRatingChange}
            onRemoveFromDay={handleRemoveFromDay}
          />
          <SegmentDetailPanel
            key={`segment:${selectedSegment?.segmentId ?? 'none'}`}
            open={selectedSegment !== null && segmentPanel.found}
            dayNo={selectedSegment?.dayNo ?? 1}
            fromName={segmentPanel.fromName}
            toName={segmentPanel.toName}
            mode={segmentPanel.mode}
            fields={segmentPanel.fields}
            onClose={handleCloseSegmentPanel}
            onModeChange={handleSegmentModeChange}
            onFieldCommit={handleSegmentFieldCommit}
            onRemoveSegment={handleRemoveSegment}
          />
        </>
      ) : null}
    </div>
  );
}

export default ItineraryCanvas;
