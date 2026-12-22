/**
 * 地点详情栏（属性级编辑）。
 * ---------------------------------------------------------------
 * 点行程里的地点 chip → 打开这个右侧 Drawer，改「地点属性 + 口碑取舍」。
 *
 * 【为什么是 Drawer 而不是行内输入】坐标、枚举、口碑字段加起来十几项，
 * 全塞进行程行内会把「当天去了哪」这条主线挤没；属性级是低频高精度动作，值得一层侧栏。
 *
 * 【提交时机】所有输入都是「本地草稿 + 失焦 / 回车提交」，**不做逐键盘保存** ——
 * 逐键盘保存会让 30 秒合并窗口一直被顺延，用户永远等不到版本落地。
 *
 * 【字段清单不在本文件】字段 → 表单项的映射与「文本 → patch」解析都在
 * `src/lib/placeEditFields.ts`（不产出 JSX 的数据侧）。本组件只按描述器渲染，
 * 因此**不认识**行程正文字段，也不存在"React 另画一套行程内容"的路径（R-1）。
 */

import { useEffect, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Drawer from '@mui/material/Drawer';
import type { Place, PlaceRating } from '@tripatlas/core/types';
import type { PlaceAttrsPatch, RatingPatch } from '@tripatlas/core/edit';
import { CoordinatePicker } from './CoordinatePicker.js';
import { isMapConfigured, type LngLatPoint } from '../lib/mapAdapter.js';
import {
  PLACE_GEO_STATUS_LABELS,
  parseNumberField,
  placeAttrTextFields,
  placeCoordTextFields,
  placeGeoStatus,
  placeRatingTextFields,
  placeTypeField,
  ratingVerdictField,
  toAttrsPatch,
  toRatingPatch,
  type EditSelectField,
  type EditTextField,
} from '../lib/placeEditFields.js';

/** 详情栏属性。 */
export interface PlaceDetailPanelProps {
  /** 是否打开。 */
  open: boolean;
  /** 该地点目前挂在哪一天（用于「从这天移除」与标题）。 */
  dayNo: number;
  /** 地点（`null` = 未选中）。 */
  place: Place | null;
  /** 口碑条目（可能不存在）。 */
  rating?: PlaceRating;
  /** 关闭。 */
  onClose: () => void;
  /** 改地点属性（`undefined` 值 = 删除该字段）。 */
  onAttrsChange: (patch: PlaceAttrsPatch) => void;
  /** 改口碑（`undefined` 值 = 删除该字段）。 */
  onRatingChange: (patch: RatingPatch) => void;
  /** 从当天移除（只解除该天引用，地点字典不动）。 */
  onRemoveFromDay: () => void;
}

/** 表单控件统一样式（内联样式，不新增全局类，避免污染渲染器内容）。 */
const INPUT_STYLE: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  font: 'inherit',
  fontSize: 13,
  padding: '6px 8px',
  border: '1px solid var(--line-strong)',
  borderRadius: 4,
  background: 'var(--card)',
  color: 'inherit',
};

/** 字段行骨架：标签 + 控件。 */
function FieldRow({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <label style={{ display: 'block', marginBottom: 10 }}>
      <span style={{ display: 'block', fontSize: 12, opacity: 0.7, marginBottom: 4 }}>{label}</span>
      {children}
    </label>
  );
}

/**
 * 草稿输入：本地 state 跟随外部真源，**失焦 / 回车**才提交一次。
 *
 * @param props 描述器 + 提交回调
 */
function DraftField(props: {
  field: EditTextField;
  onCommit: (key: string, text: string) => void;
}): JSX.Element {
  const { field, onCommit } = props;
  const [draft, setDraft] = useState(field.value);

  // 真源变化（提交成功 / 切了另一个地点）时同步草稿，避免显示过期值。
  useEffect(() => setDraft(field.value), [field.value, field.testId]);

  return (
    <FieldRow label={field.label}>
      <input
        style={INPUT_STYLE}
        data-testid={field.testId}
        value={draft}
        placeholder={field.placeholder ?? ''}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => onCommit(field.key, draft)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            onCommit(field.key, draft);
          }
        }}
      />
    </FieldRow>
  );
}

/** 坐标成对输入：两项都有效时一起提交（空 = 清除整组坐标），避免只写半组经纬度。 */
function CoordFields(props: {
  latField: EditTextField;
  lngField: EditTextField;
  onCommit: (patch: PlaceAttrsPatch) => void;
}): JSX.Element {
  const { latField, lngField, onCommit } = props;
  const [lat, setLat] = useState(latField.value);
  const [lng, setLng] = useState(lngField.value);

  useEffect(() => {
    setLat(latField.value);
    setLng(lngField.value);
  }, [latField.value, lngField.value, latField.testId]);

  const commit = (): void => {
    const latText = lat.trim();
    const lngText = lng.trim();
    const oldLat = parseNumberField(latField.value);
    const oldLng = parseNumberField(lngField.value);
    if (latText === '' && lngText === '') {
      if (oldLat === undefined && oldLng === undefined) return;
      onCommit({ lat: undefined, lng: undefined });
      return;
    }
    const nextLat = parseNumberField(latText);
    const nextLng = parseNumberField(lngText);
    if (nextLat === null || nextLat === undefined || nextLng === null || nextLng === undefined) return;
    if (nextLat === oldLat && nextLng === oldLng) return;
    onCommit({ lat: nextLat, lng: nextLng });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    }
  };

  return (
    <>
      <FieldRow label={latField.label}>
        <input
          style={INPUT_STYLE}
          data-testid={latField.testId}
          value={lat}
          placeholder={latField.placeholder ?? ''}
          inputMode="decimal"
          onChange={(event) => setLat(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
        />
      </FieldRow>
      <FieldRow label={lngField.label}>
        <input
          style={INPUT_STYLE}
          data-testid={lngField.testId}
          value={lng}
          placeholder={lngField.placeholder ?? ''}
          inputMode="decimal"
          onChange={(event) => setLng(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
        />
      </FieldRow>
    </>
  );
}

/**
 * 下拉字段：选中即提交（选一次就是一次明确的提交点，不需要再等失焦）。
 *
 * @param props 描述器 + 提交回调
 */
function SelectField(props: {
  field: EditSelectField;
  onCommit: (key: string, value: string) => void;
}): JSX.Element {
  const { field, onCommit } = props;
  return (
    <FieldRow label={field.label}>
      <select
        style={INPUT_STYLE}
        data-testid={field.testId}
        value={field.value}
        onChange={(event) => onCommit(field.key, event.target.value)}
      >
        {field.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </FieldRow>
  );
}

/** 地点详情栏。 */
export function PlaceDetailPanel(props: PlaceDetailPanelProps): JSX.Element {
  const { open, dayNo, place, rating, onClose, onAttrsChange, onRatingChange, onRemoveFromDay } =
    props;
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<LngLatPoint | null>(null);

  // 切换地点或关闭面板时退出选点态，避免把上一个地点的选点带到新地点。
  useEffect(() => {
    setPicking(false);
    setPicked(null);
  }, [place?.key, open]);

  const commitAttrs = (key: string, text: string): void => {
    if (!place) return;
    const patch = toAttrsPatch(key, text, place);
    if (patch) onAttrsChange(patch);
  };

  const commitRating = (key: string, text: string): void => {
    const patch = toRatingPatch(key, text, rating);
    if (patch) onRatingChange(patch);
  };

  return (
    <Drawer
      anchor="right"
      open={open && place !== null}
      onClose={onClose}
      PaperProps={{ sx: { width: { xs: '100%', sm: 340 }, maxWidth: '100vw', p: 2, boxSizing: 'border-box' } }}
    >
      <div
        data-testid="place-detail-panel"
        style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <strong style={{ fontSize: 15 }}>地点详情</strong>
          <span style={{ fontSize: 12, opacity: 0.6 }}>第 {dayNo} 天</span>
        </div>
        <div style={{ fontSize: 12, opacity: 0.6, margin: '4px 0 14px' }}>
          改完点别处或按回车就会保存到这一版行程。
        </div>

        {place ? (
          <div style={{ flex: 1, overflowY: 'auto' }}>
            <div
              data-testid="place-geo-status"
              data-geo-status={placeGeoStatus(place)}
              style={{ fontSize: 12, marginBottom: 10 }}
            >
              坐标状态：{PLACE_GEO_STATUS_LABELS[placeGeoStatus(place)]}
            </div>
            {(() => {
              const [latField, lngField] = placeCoordTextFields(place);
              const latValue = parseNumberField(latField.value);
              const lngValue = parseNumberField(lngField.value);
              const currentPoint: LngLatPoint | null =
                typeof latValue === 'number' && typeof lngValue === 'number'
                  ? { lat: latValue, lng: lngValue }
                  : null;
              const mapConfigured = isMapConfigured();
              return (
                <>
                  {mapConfigured ? (
                    picking ? (
                      <div data-testid="place-pick-panel" style={{ marginBottom: 10 }}>
                        <CoordinatePicker
                          key={place.key}
                          initial={picked ?? currentPoint}
                          center={currentPoint}
                          onPick={(point) => setPicked(point)}
                          height={200}
                        />
                        <div
                          data-testid="place-pick-value"
                          style={{ fontSize: 12, margin: '6px 0' }}
                        >
                          {picked
                            ? `已选：${picked.lat.toFixed(6)}, ${picked.lng.toFixed(6)}`
                            : '点击地图选择位置'}
                        </div>
                        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                          <Button
                            size="small"
                            variant="contained"
                            data-testid="place-pick-confirm"
                            disabled={picked === null}
                            onClick={() => {
                              if (!picked) return;
                              onAttrsChange({ lat: picked.lat, lng: picked.lng });
                              setPicking(false);
                              setPicked(null);
                            }}
                          >
                            确认选点
                          </Button>
                          <Button
                            size="small"
                            variant="text"
                            data-testid="place-pick-cancel"
                            onClick={() => {
                              setPicking(false);
                              setPicked(null);
                            }}
                          >
                            取消
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <Button
                        size="small"
                        variant="outlined"
                        data-testid="place-pick-on-map"
                        style={{ marginBottom: 10 }}
                        onClick={() => {
                          setPicked(currentPoint);
                          setPicking(true);
                        }}
                      >
                        在地图上选点
                      </Button>
                    )
                  ) : (
                    <div
                      data-testid="place-pick-unavailable"
                      style={{ fontSize: 12, opacity: 0.6, marginBottom: 10 }}
                    >
                      未配置在线地图，可直接填写下方经纬度。
                    </div>
                  )}
                  {placeAttrTextFields(place).map((field) => {
                    if (field.key === 'lat') {
                      return (
                        <CoordFields
                          key="coords"
                          latField={latField}
                          lngField={lngField}
                          onCommit={onAttrsChange}
                        />
                      );
                    }
                    if (field.key === 'lng') return null;
                    return <DraftField key={field.testId} field={field} onCommit={commitAttrs} />;
                  })}
                </>
              );
            })()}
            <SelectField field={placeTypeField(place)} onCommit={commitAttrs} />

            <div style={{ margin: '16px 0 8px', fontSize: 13, fontWeight: 600 }}>口碑与取舍</div>

            <SelectField field={ratingVerdictField(rating)} onCommit={commitRating} />
            {placeRatingTextFields(rating).map((field) => (
              <DraftField key={field.testId} field={field} onCommit={commitRating} />
            ))}
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <Button
            variant="outlined"
            color="inherit"
            data-testid="place-remove-from-day"
            onClick={onRemoveFromDay}
            disabled={place === null}
          >
            从这天移除
          </Button>
          <Button variant="text" data-testid="place-detail-close" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

export default PlaceDetailPanel;
