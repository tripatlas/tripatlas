/**
 * 添加交通面板（两相邻地点之间显式补一段交通）。
 * ---------------------------------------------------------------
 * 与「交通详情」（SegmentDetailPanel）保持同一套面板外壳与表单结构：
 * - 手机底部抽屉 / 桌面右侧栏；同一个 `.ta-place-panel` 头部、提示、路线、分节与底部按钮；
 * - 字段顺序与正文交通卡片一致（描述器在 `segmentEditFields.ts` 的数据侧）；
 * - 一处「添加交通」统一提交整张表单（校验失败就在对应字段下提示）。
 * 提交后只写入当前编辑草稿（与其它编辑一样需要点上方「保存」才生效）；已有交通的两地之间不显示入口。
 */

import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { TRIP_MOVE_MODES, TRIP_MOVE_MODE_LABELS, type TripMoveMode } from '@tripatlas/core';
import type { SegmentMovePatch } from '@tripatlas/core/trip';
import { BackDrawer as Drawer } from './BackOverlays.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import {
  changeNewSegmentMode,
  EMPTY_NEW_SEGMENT_DRAFT,
  NEW_SEGMENT_FIELDS,
  parseNewSegmentDraft,
  type NewSegmentDraft,
  type NewSegmentDraftKey,
} from '../lib/segmentEditFields.js';

/** 添加交通面板属性。 */
export interface AddSegmentPanelProps {
  /** 是否打开。 */
  open: boolean;
  /** 交通所在天（用于标题）。 */
  dayNo: number;
  /** 起点名称。 */
  fromName: string;
  /** 终点名称。 */
  toName: string;
  /** 取消。 */
  onCancel: () => void;
  /** 提交交通补丁（写入当前编辑草稿）。 */
  onSubmit: (patch: SegmentMovePatch) => void;
}

const DEFAULT_MODE: TripMoveMode = 'taxi';

/** 添加交通面板。 */
export function AddSegmentPanel(props: AddSegmentPanelProps): JSX.Element {
  const { open, dayNo, fromName, toName, onCancel, onSubmit } = props;
  const narrow = useIsNarrowViewport();
  const [mode, setMode] = useState<TripMoveMode>(DEFAULT_MODE);
  const [draft, setDraft] = useState<NewSegmentDraft>(EMPTY_NEW_SEGMENT_DRAFT);
  const [errors, setErrors] = useState<Partial<Record<NewSegmentDraftKey, string>>>({});

  // 每次打开（或切换目标路段）回到干净草稿。
  useEffect(() => {
    if (!open) return;
    setMode(DEFAULT_MODE);
    setDraft(EMPTY_NEW_SEGMENT_DRAFT);
    setErrors({});
  }, [open, dayNo, fromName, toName]);

  const setField = (key: NewSegmentDraftKey, value: string): void => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    if (errors[key]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const handleModeChange = (next: TripMoveMode): void => {
    if (!(TRIP_MOVE_MODES as readonly string[]).includes(next)) return;
    // 与详情面板同一规则：只有「怎么走」为空或仍是上一方式的默认名时才替换，保留用户自定义说明（规则在数据层）。
    setDraft((prev) => changeNewSegmentMode(mode, prev));
    setMode(next);
  };

  const handleSubmit = (): void => {
    const result = parseNewSegmentDraft(mode, draft);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    onSubmit(result.patch);
  };

  return (
    <Drawer
      anchor={narrow ? 'bottom' : 'right'}
      open={open}
      onClose={onCancel}
      PaperProps={{
        className: narrow
          ? 'ta-place-drawer ta-place-drawer--bottom ta-detail-panel'
          : 'ta-place-drawer ta-detail-panel',
        role: 'dialog',
        'aria-modal': true,
        'aria-label': '添加交通',
      }}
    >
      <div className="ta-place-panel" data-testid="add-segment-panel">
        {narrow ? <div className="ta-sheet-handle" aria-hidden="true" /> : null}
        <div className="ta-place-panel__head">
          <strong className="ta-place-panel__title">添加交通</strong>
          <span className="ta-place-panel__day">第 {dayNo} 天</span>
        </div>
        <div className="ta-place-panel__hint">
          添加后先记在当前编辑里，完成后点上方「保存」才会生效。
        </div>

        <div className="ta-place-panel__body">
          <div className="ta-place-panel__route">
            {fromName} → {toName}
          </div>
          <section className="ta-place-panel__section">
            <TextField
              select
              fullWidth
              size="small"
              label="交通方式"
              InputLabelProps={{ shrink: true }}
              value={mode}
              onChange={(event) => handleModeChange(event.target.value as TripMoveMode)}
              SelectProps={{
                inputProps: { 'data-testid': 'add-segment-mode', 'aria-label': '交通方式' },
              }}
              sx={{ mb: 2.5 }}
            >
              {TRIP_MOVE_MODES.map((item) => (
                <MenuItem key={item} value={item}>
                  {TRIP_MOVE_MODE_LABELS[item]}
                </MenuItem>
              ))}
            </TextField>
            {NEW_SEGMENT_FIELDS.map((field) => {
              const value = draft[field.key];
              const placeholder = field.useModePlaceholder
                ? `默认：${TRIP_MOVE_MODE_LABELS[mode]}，${field.placeholder}`
                : field.placeholder;
              const error = errors[field.key] ?? '';
              return (
                <TextField
                  key={field.testId}
                  fullWidth
                  multiline={!field.singleLine && (value.length > 14 || placeholder.length > 14)}
                  minRows={1}
                  maxRows={4}
                  size="small"
                  label={field.label}
                  InputLabelProps={{ shrink: true }}
                  value={value}
                  placeholder={placeholder}
                  error={error !== ''}
                  helperText={error || field.helperText}
                  onChange={(event) => setField(field.key, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing && field.singleLine) {
                      event.preventDefault();
                      handleSubmit();
                    }
                  }}
                  inputProps={{
                    'data-testid': field.testId,
                    'aria-label': field.label,
                    ...(field.inputMode ? { inputMode: field.inputMode } : {}),
                  }}
                  FormHelperTextProps={{ 'data-testid': `${field.testId}-error` } as never}
                  sx={{ mb: error !== '' ? 1.5 : 2.5 }}
                />
              );
            })}
          </section>
        </div>

        <div className="ta-place-panel__foot">
          <Button variant="text" onClick={onCancel} data-testid="add-segment-cancel" sx={{ ml: 'auto' }}>
            取消
          </Button>
          <Button variant="contained" disableElevation onClick={handleSubmit} data-testid="add-segment-submit">
            添加交通
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

export default AddSegmentPanel;
