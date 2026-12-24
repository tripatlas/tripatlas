/**
 * 添加地点弹层。
 * ---------------------------------------------------------------
 * 编辑模式下点某天页脚的「＋ 添加地点」打开：选择时段并填写地点名称。
 * 移动端是底部抽屉，桌面端是右侧抽屉；控件全部使用平台组件（MUI），
 * 不再把原生下拉/输入框塞进行程页脚。
 */

import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import Drawer from '@mui/material/Drawer';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import type { TripSlot } from '@tripatlas/core';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import {
  ADD_PLACE_CONFIRM_TESTID,
  ADD_PLACE_INPUT_TESTID,
  ADD_PLACE_SLOT_TESTID,
} from '../lib/inlineEdit.js';

/** 时段选项（顺序与行程渲染里的上午/下午/晚上一致）。 */
const SLOT_OPTIONS: ReadonlyArray<{ value: TripSlot; label: string }> = [
  { value: 'morning', label: '上午' },
  { value: 'afternoon', label: '下午' },
  { value: 'evening', label: '晚上' },
];

/** 添加地点弹层属性。 */
export interface AddPlaceSheetProps {
  /** 是否打开。 */
  open: boolean;
  /** 要添加到哪一天（`null` = 未指定）。 */
  dayNo: number | null;
  /** 关闭弹层。 */
  onClose: () => void;
  /** 提交新地点：时段放在 `slot` 分组里，默认下午。 */
  onSubmit: (dayNo: number, name: string, slot: TripSlot) => void;
}

/** 添加地点弹层。 */
export function AddPlaceSheet({ open, dayNo, onClose, onSubmit }: AddPlaceSheetProps): JSX.Element {
  const narrow = useIsNarrowViewport();
  const [name, setName] = useState('');
  const [slot, setSlot] = useState<TripSlot>('afternoon');

  // 每次打开（或切换天）重置表单：默认下午、名称留空，避免带上一次的输入。
  useEffect(() => {
    if (!open) return;
    setName('');
    setSlot('afternoon');
  }, [open, dayNo]);

  const validDay = dayNo !== null && Number.isInteger(dayNo) && dayNo >= 1;
  const trimmed = name.trim();

  const submit = (): void => {
    if (!validDay || dayNo === null || trimmed === '') return;
    onSubmit(dayNo, trimmed, slot);
    onClose();
  };

  return (
    <Drawer
      anchor={narrow ? 'bottom' : 'right'}
      open={open && validDay}
      onClose={onClose}
      PaperProps={{
        className: narrow ? 'ta-place-drawer ta-place-drawer--bottom' : 'ta-place-drawer',
      }}
    >
      {open && validDay ? (
        <div className="ta-place-panel" data-testid="add-place-panel">
          {narrow ? <div className="ta-sheet-handle" aria-hidden="true" /> : null}
          <div className="ta-place-panel__head">
            <strong className="ta-place-panel__title">添加地点</strong>
            <span className="ta-place-panel__day">第 {dayNo ?? ''} 天</span>
          </div>
          <div className="ta-place-panel__hint">选好时段并填写地点名称，添加后仍可拖动调整顺序。</div>

          <div className="ta-place-panel__body">
            <TextField
              autoFocus
              fullWidth
              size="small"
              label="地点名称"
              placeholder="例如：喜洲古镇"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  submit();
                }
              }}
              inputProps={{ 'data-testid': ADD_PLACE_INPUT_TESTID }}
              sx={{ mb: 1.5 }}
            />
            <TextField
              select
              fullWidth
              size="small"
              label="时段"
              value={slot}
              onChange={(event) => {
                const next = event.target.value;
                setSlot(next === 'morning' || next === 'evening' ? next : 'afternoon');
              }}
              SelectProps={{ inputProps: { 'data-testid': ADD_PLACE_SLOT_TESTID } }}
              sx={{ mb: 1.5 }}
            >
              {SLOT_OPTIONS.map((option) => (
                <MenuItem key={option.value} value={option.value}>
                  {option.label}
                </MenuItem>
              ))}
            </TextField>
          </div>

          <div className="ta-place-panel__foot">
            <Button variant="text" color="inherit" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="contained"
              data-testid={ADD_PLACE_CONFIRM_TESTID}
              onClick={submit}
              disabled={trimmed === ''}
              sx={{ ml: 'auto' }}
            >
              添加
            </Button>
          </div>
        </div>
      ) : null}
    </Drawer>
  );
}

export default AddPlaceSheet;
