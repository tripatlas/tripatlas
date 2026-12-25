/**
 * 添加地点弹层。
 * ---------------------------------------------------------------
 * 点某天页脚的「添加地点」打开：顶层弹层（桌面端对话框 / 移动端底部抽屉），
 * 只要求填写地点名称并展示目标日与插入位置；时段可选（默认「未定」），备注可选。
 * 控件全部使用平台组件（MUI），弹层内容区独立滚动，不被视口或软键盘遮挡。
 */

import { useEffect, useId, useState } from 'react';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import { BackDrawer as Drawer } from './BackOverlays.js';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import type { TripSlot } from '@tripatlas/core';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import {
  ADD_PLACE_CONFIRM_TESTID,
  ADD_PLACE_INPUT_TESTID,
  ADD_PLACE_NOTE_TESTID,
  ADD_PLACE_SLOT_TESTID,
} from '../lib/inlineEdit.js';

/**
 * 时段选择值：
 * - `unspecified`：未定（默认；不写时段，由编译器按位置兜底）；
 * - `allday`：全天（当前行程结构没有独立全天时段，写入时体现在步骤说明里）；
 * - 其余与核心 `TripSlot` 一一对应。
 */
export type AddPlacePeriod = 'unspecified' | TripSlot | 'allday';

/** 时段选项（顺序：未定 / 上午 / 下午 / 晚上 / 全天）。 */
export const ADD_PLACE_PERIOD_OPTIONS: ReadonlyArray<{ value: AddPlacePeriod; label: string }> = [
  { value: 'unspecified', label: '未定' },
  { value: 'morning', label: '上午' },
  { value: 'afternoon', label: '下午' },
  { value: 'evening', label: '晚上' },
  { value: 'allday', label: '全天' },
];

/** 添加地点提交内容。 */
export interface AddPlaceInput {
  /** 地点名称（去空白，必填）。 */
  name: string;
  /** 时段（默认未定）。 */
  period: AddPlacePeriod;
  /** 可选备注。 */
  note?: string;
}

/** 添加地点弹层属性。 */
export interface AddPlaceSheetProps {
  /** 是否打开。 */
  open: boolean;
  /** 要添加到哪一天（`null` = 未指定）。 */
  dayNo: number | null;
  /** 目标日标题（展示插入上下文用）。 */
  dayTitle?: string;
  /** 已有地点名称（提供输入建议，不强制从列表选择）。 */
  existingNames?: readonly string[];
  /** 关闭弹层。 */
  onClose: () => void;
  /** 提交新地点：添加到指定天末尾。 */
  onSubmit: (dayNo: number, input: AddPlaceInput) => void;
}

/** 添加地点弹层。 */
export function AddPlaceSheet({
  open,
  dayNo,
  dayTitle,
  existingNames = [],
  onClose,
  onSubmit,
}: AddPlaceSheetProps): JSX.Element {
  const narrow = useIsNarrowViewport();
  const titleId = useId();
  const [name, setName] = useState('');
  const [period, setPeriod] = useState<AddPlacePeriod>('unspecified');
  const [note, setNote] = useState('');

  // 每次打开（或切换天）重置表单：默认未定，名称与备注留空，避免带上一次的输入。
  useEffect(() => {
    if (!open) return;
    setName('');
    setPeriod('unspecified');
    setNote('');
  }, [open, dayNo]);

  const validDay = dayNo !== null && Number.isInteger(dayNo) && dayNo >= 1;
  const trimmed = name.trim();
  const trimmedNote = note.trim();
  const suggestions = existingNames.filter((item) => item.trim() !== '');
  // 已有地点建议：按输入过滤，用可滚动的自定义建议条代替原生 datalist（地点多时也能稳定展示）。
  const keyword = trimmed.toLowerCase();
  const shownSuggestions =
    keyword === ''
      ? suggestions
      : suggestions.filter((item) => item.toLowerCase().includes(keyword));

  const submit = (): void => {
    if (!validDay || dayNo === null || trimmed === '') return;
    onSubmit(dayNo, {
      name: trimmed,
      period,
      ...(trimmedNote !== '' ? { note: trimmedNote } : {}),
    });
    onClose();
  };

  const title = dayTitle?.trim() ?? '';

  const panel =
    open && validDay ? (
      <div className="ta-place-panel ta-add-panel" data-testid="add-place-panel">
        {narrow ? <div className="ta-sheet-handle" aria-hidden="true" /> : null}
        <div className="ta-place-panel__head">
          <strong className="ta-place-panel__title" id={titleId}>
            添加地点
          </strong>
          <span className="ta-place-panel__day">第 {dayNo} 天</span>
        </div>
        <div className="ta-add-panel__context">
          添加到 第 {dayNo} 天{title !== '' ? `「${title}」` : ''} · 新地点排在当天末尾
        </div>

        <div className="ta-place-panel__body ta-add-panel__body">
          <div className="ta-add-field">
            <TextField
              autoFocus
              fullWidth
              required
              size="small"
              label="地点名称"
              InputLabelProps={{ shrink: true }}
              placeholder="例如：喜洲古镇"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                submit();
              }}
              inputProps={{
                'data-testid': ADD_PLACE_INPUT_TESTID,
                'aria-label': '地点名称',
                autoComplete: 'off',
              }}
              sx={{ mb: 0 }}
            />
            {shownSuggestions.length > 0 ? (
              <div className="ta-add-suggest" role="group" aria-label="已有地点建议">
                {shownSuggestions.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className="ta-add-suggest__chip"
                    onClick={() => setName(item)}
                  >
                    {item}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <TextField
            select
            fullWidth
            size="small"
            label="时段"
            InputLabelProps={{ shrink: true }}
            value={period}
            onChange={(event) => {
              const next = event.target.value as AddPlacePeriod;
              setPeriod(
                ADD_PLACE_PERIOD_OPTIONS.some((option) => option.value === next)
                  ? next
                  : 'unspecified',
              );
            }}
            SelectProps={{ inputProps: { 'data-testid': ADD_PLACE_SLOT_TESTID } }}
            sx={{ mb: 2.5 }}
          >
            {ADD_PLACE_PERIOD_OPTIONS.map((option) => (
              <MenuItem key={option.value} value={option.value}>
                {option.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField
            fullWidth
            multiline
            minRows={2}
            size="small"
            label="备注（可选）"
            InputLabelProps={{ shrink: true }}
            placeholder="例如：提前预约、开放时间、注意事项…"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            inputProps={{ 'data-testid': ADD_PLACE_NOTE_TESTID, 'aria-label': '备注（可选）' }}
            sx={{ mb: 2 }}
          />
        </div>

        <div className="ta-place-panel__foot">
          <Button variant="text" color="inherit" data-testid="add-place-cancel" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="contained"
            data-testid={ADD_PLACE_CONFIRM_TESTID}
            onClick={submit}
            disabled={trimmed === ''}
            sx={{ ml: 'auto' }}
          >
            添加地点
          </Button>
        </div>
      </div>
    ) : null;

  if (narrow) {
    return (
      <Drawer
        anchor="bottom"
        open={open && validDay}
        onClose={onClose}
        PaperProps={{
          className: 'ta-place-drawer ta-place-drawer--bottom ta-add-sheet',
          role: 'dialog',
          'aria-modal': true,
          'aria-labelledby': titleId,
        }}
      >
        {panel}
      </Drawer>
    );
  }

  return (
    <Dialog
      open={open && validDay}
      onClose={onClose}
      fullWidth
      maxWidth="xs"
      aria-labelledby={titleId}
      PaperProps={{ className: 'ta-add-dialog' }}
    >
      {panel}
    </Dialog>
  );
}

export default AddPlaceSheet;
