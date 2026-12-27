/**
 * 地点详情栏（属性级编辑）。
 * ---------------------------------------------------------------
 * 点行程里的地点 chip 或行内编辑图标 → 打开详情抽屉，改「地点属性 + 口碑取舍」。
 * 桌面端从右侧滑入；移动端是底部抽屉（顶部拖拽条、内容区独立滚动、底部操作固定）。
 *
 * 【提交时机】文本输入都是「本地草稿 + 失焦 / 回车提交」（输入法组合中的回车不提交），
 * 不做逐键盘保存；每次提交只改写本地工作副本，由上方工具栏「保存」统一落库。
 * 字段名与每日地点行、地图弹窗使用同一组名称（类型/地址/开放说明/取舍/建议时长/口碑依据/注意事项/看点/怎么到/吃什么/着装/票务说明）。
 *
 * 【阅读顺序 = 编辑顺序】分组与字段顺序取自 `placePanelSections`（数据侧），
 * 与每日地点卡片一致：概览（名称 → 取舍 → 类型 → 建议时长）→ 实用信息（地址 → 开放说明）
 * → 看点与贴士（看点 → 怎么到 → 吃什么 → 着装 → 票务说明 → 注意事项）→ 口碑依据。
 * 样式沿用行程正文的「怎么坐 / 提醒」：accent 小标题 + 三角箭头的折叠分组，
 * 分组内是一张张字段卡片（accent 加粗标签与可编辑内容同一行）；注意事项用提醒卡片（warn）配色。
 * 字段按地点类型精简（规则同样在 `placePanelSections`）：核心字段始终展示，
 * 类型专属字段为空时省略，已有内容的字段始终保留可编辑。
 *
 * 【坐标】在标题下方用共享 CoordinateStatus 图标按钮展示定位来源（手动标点 /
 * AI 估算 / 在线解析 / 未定位），点击打开共享手工输入弹层（CoordinatePickerDialog，
 * 手机端自动为底部抽屉），二次确认后通过 onAttrsChange 写入 manual 坐标；
 * 详情栏内不展开经纬度输入。
 *
 * 【字段清单不在本文件】字段 → 表单项的映射与「文本 → patch」解析都在
 * `src/lib/placeEditFields.ts`（不产出 JSX 的数据侧）。本组件只按描述器渲染，
 * 因此不认识行程正文字段，也不存在"React 另画一套行程内容"的路径。
 */

import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { BackDrawer as Drawer } from './BackOverlays.js';
import type { Place, PlaceRating } from '@tripatlas/core/types';
import type { PlaceAttrsPatch, RatingPatch } from '@tripatlas/core/edit';
import type { TripPlace } from '@tripatlas/core';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { CoordinateStatus, readCoordinateSource } from './coords/CoordinateStatus.js';
import {
  CoordinatePickerDialog,
  type CoordinatePickerTarget,
} from './coords/CoordinatePickerDialog.js';
import {
  placeGeoStatus,
  placePanelSections,
  toAttrsPatch,
  toRatingPatch,
  toTipsPatch,
  type EditSelectField,
  type EditTextField,
  type PlacePanelField,
  type PlacePanelSectionKey,
  type PlacePanelTarget,
  type PlacePanelTone,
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
  /** 原始行程地点（贴士 / 票务说明编辑的真源；缺省时这些字段为空）。 */
  rawPlace?: TripPlace | null;
  /** 关闭。 */
  onClose: () => void;
  /** 改地点属性（`undefined` 值 = 删除该字段）。 */
  onAttrsChange: (patch: PlaceAttrsPatch) => void;
  /** 改口碑（`undefined` 值 = 删除该字段）。 */
  onRatingChange: (patch: RatingPatch) => void;
  /** 从当天移除（只解除该天引用，地点字典不动）。 */
  onRemoveFromDay: () => void;
}

/**
 * 草稿输入：本地 state 跟随外部真源，**失焦 / 回车**才提交一次。
 * 与交通详情栏（SegmentDetailPanel）共用同一套 MUI TextField 表单控件与交互。
 *
 * @param props 描述器 + 提交回调
 */
function DraftField(props: {
  field: EditTextField;
  tone?: PlacePanelTone | undefined;
  onCommit: (key: string, text: string) => void;
}): JSX.Element {
  const { field, tone, onCommit } = props;
  const [draft, setDraft] = useState(field.value);

  // 真源变化（提交成功 / 切了另一个地点）时同步草稿，避免显示过期值。
  useEffect(() => setDraft(field.value), [field.value, field.testId]);

  return (
    <TextField
      fullWidth
      multiline={draft.length > 14 || (field.placeholder?.length ?? 0) > 14}
      minRows={1}
      maxRows={4}
      size="small"
      label={field.label}
      InputLabelProps={{ shrink: true }}
      value={draft}
      placeholder={field.placeholder ?? ''}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => onCommit(field.key, draft)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onCommit(field.key, draft);
      }}
      inputProps={{ 'data-testid': field.testId, 'aria-label': field.label }}
      className={tone === 'warn' ? 'ta-pe-field ta-pe-field--warn' : 'ta-pe-field'}
    />
  );
}

/**
 * 下拉字段：选中即提交（选一次就是一次明确的提交点，不需要再等失焦）。
 * 与交通详情栏的「交通方式」一致，使用 MUI TextField 的 select 变体。
 *
 * @param props 描述器 + 提交回调
 */
function SelectField(props: {
  field: EditSelectField;
  tone?: PlacePanelTone | undefined;
  onCommit: (key: string, value: string) => void;
}): JSX.Element {
  const { field, tone, onCommit } = props;
  return (
    <TextField
      select
      fullWidth
      size="small"
      label={field.label}
      InputLabelProps={{ shrink: true }}
      value={field.value}
      onChange={(event) => onCommit(field.key, String(event.target.value))}
      SelectProps={{
        displayEmpty: true,
        renderValue: (selected) =>
          field.options.find((option) => option.value === selected)?.label ??
          field.options[0]?.label ??
          '',
        inputProps: { 'data-testid': field.testId },
      }}
      className={tone === 'warn' ? 'ta-pe-field ta-pe-field--warn' : 'ta-pe-field'}
    >
      {field.options.map((option) => (
        <MenuItem key={option.value} value={option.value}>
          {option.label}
        </MenuItem>
      ))}
    </TextField>
  );
}

/** 地点详情栏。 */
export function PlaceDetailPanel(props: PlaceDetailPanelProps): JSX.Element {
  const { open, dayNo, place, rating, rawPlace, onClose, onAttrsChange, onRatingChange, onRemoveFromDay } =
    props;
  const narrow = useIsNarrowViewport();
  const [coordOpen, setCoordOpen] = useState(false);
  /** 已折叠的分组（缺省 = 展开）；切换地点时全部回到展开。 */
  const [collapsedGroups, setCollapsedGroups] = useState<
    Partial<Record<PlacePanelSectionKey, boolean>>
  >({});

  // 切换地点或关闭面板时收起坐标弹层，避免把上一个地点的编辑带到新地点。
  useEffect(() => {
    setCoordOpen(false);
  }, [place?.key, open]);

  useEffect(() => {
    setCollapsedGroups({});
  }, [place?.key]);

  /** 按字段描述器的提交去向分发到属性 / 贴士 / 口碑三类解析。 */
  const commitField = (target: PlacePanelTarget, key: string, text: string): void => {
    if (target === 'attrs') {
      if (!place) return;
      const patch = toAttrsPatch(key, text, place);
      if (patch) onAttrsChange(patch);
      return;
    }
    if (target === 'tips') {
      const patch = toTipsPatch(key, text, rawPlace);
      if (patch) onAttrsChange(patch);
      return;
    }
    const patch = toRatingPatch(key, text, rating);
    if (patch) onRatingChange(patch);
  };

  const geoStatus = place ? placeGeoStatus(place) : 'unresolved';
  const located = geoStatus !== 'unresolved';
  const source = readCoordinateSource(place);
  const latValue = typeof place?.lat === 'number' && Number.isFinite(place.lat) ? place.lat : undefined;
  const lngValue = typeof place?.lng === 'number' && Number.isFinite(place.lng) ? place.lng : undefined;
  const target: CoordinatePickerTarget | null = place
    ? {
        key: place.key,
        name: place.name,
        ...(place.address ? { address: place.address } : {}),
        coords:
          located && typeof latValue === 'number' && typeof lngValue === 'number'
            ? { lat: latValue, lng: lngValue }
            : null,
        source: source ?? null,
      }
    : null;

  const sections = place ? placePanelSections(place, rating, rawPlace) : [];

  const renderField = (item: PlacePanelField): JSX.Element => {
    const onCommit = (key: string, value: string): void => commitField(item.target, key, value);
    return item.kind === 'select' ? (
      <SelectField key={item.field.testId} field={item.field} tone={item.tone} onCommit={onCommit} />
    ) : (
      <DraftField key={item.field.testId} field={item.field} tone={item.tone} onCommit={onCommit} />
    );
  };

  return (
    <>
      <Drawer
        anchor={narrow ? 'bottom' : 'right'}
        open={open && place !== null}
        onClose={onClose}
        PaperProps={{
          className: narrow
            ? 'ta-place-drawer ta-place-drawer--bottom ta-detail-panel'
            : 'ta-place-drawer ta-detail-panel',
          role: 'dialog',
          'aria-modal': true,
          'aria-label': '地点详情',
        }}
      >
        <div className="ta-place-panel" data-testid="place-detail-panel">
          {narrow ? <div className="ta-sheet-handle" aria-hidden="true" /> : null}
          <div className="ta-place-panel__head">
            <strong className="ta-place-panel__title">地点详情</strong>
            <span className="ta-place-panel__day">第 {dayNo} 天</span>
          </div>
          <div className="ta-place-panel__hint">修改先记在当前编辑里，完成后点上方「保存」才会生效。</div>

          {place ? (
            <>
              <div className="ta-place-panel__geo">
                <CoordinateStatus
                  located={located}
                  geoStatus={geoStatus}
                  source={source ?? null}
                  size="md"
                  showLabel
                  testId="place-geo-status"
                  onClick={() => setCoordOpen(true)}
                />
                <span className="ta-place-panel__geo-hint">
                  {located ? '点击修改坐标' : '点击补全坐标'}
                </span>
              </div>

              <div className="ta-place-panel__body">
                {sections.map((section) => {
                  if (section.key === 'overview') {
                    return (
                      <div
                        className="ta-pe-group ta-pe-group--overview"
                        key={section.key}
                        data-place-group={section.key}
                      >
                        <div className="ta-pe-group__title">{section.title}</div>
                        <div className="ta-pe-group__fields">{section.fields.map(renderField)}</div>
                      </div>
                    );
                  }
                  const expanded = collapsedGroups[section.key] !== true;
                  return (
                    <section
                      className="ta-pe-group"
                      key={section.key}
                      data-place-group={section.key}
                      data-open={expanded ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        className="ta-pe-group__summary"
                        aria-expanded={expanded}
                        onClick={() =>
                          setCollapsedGroups((prev) => ({ ...prev, [section.key]: expanded }))
                        }
                      >
                        {section.title}
                      </button>
                      <div className="ta-pe-group__collapse">
                        <div className="ta-pe-group__body">
                          <div className="ta-pe-group__fields">{section.fields.map(renderField)}</div>
                        </div>
                      </div>
                    </section>
                  );
                })}
              </div>
            </>
          ) : null}

          <div className="ta-place-panel__foot">
            <Button
              variant="text"
              color="inherit"
              data-testid="place-remove-from-day"
              aria-label="从这天移除"
              onClick={onRemoveFromDay}
              disabled={place === null}
            >
              从这天移除
            </Button>
            <Button
              variant="contained"
              data-testid="place-detail-close"
              aria-label="关闭地点详情"
              onClick={onClose}
              sx={{ ml: 'auto' }}
            >
              关闭
            </Button>
          </div>
        </div>
      </Drawer>

      {place && target ? (
        <CoordinatePickerDialog
          open={coordOpen}
          targets={[target]}
          initialKey={place.key}
          onClose={() => setCoordOpen(false)}
          onConfirm={(_placeKey, point) => {
            onAttrsChange({ lat: point.lat, lng: point.lng });
            setCoordOpen(false);
          }}
          onClear={() => {
            onAttrsChange({ lat: undefined, lng: undefined });
            setCoordOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

export default PlaceDetailPanel;
