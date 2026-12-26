/**
 * 交通段详情栏（路线级编辑）。
 * ---------------------------------------------------------------
 * 点交通卡片上的编辑图标打开详情抽屉（桌面右侧 / 移动端底部），可修改交通方式、
 * 怎么走、耗时、费用、提醒、线路、首末班与购票方式，也可移除整段交通（保留地点步骤）
 * ——字段顺序与行程正文的交通卡片展示一致。卡片上的方式标签仍可循环切换方式（快捷入口）。
 *
 * 与地点详情栏一致：文本输入采用「本地草稿 + 失焦 / 回车提交」，字段描述与
 * 补丁解析放在 `lib/segmentEditFields.ts`（不产出 JSX 的数据侧）；提交被拒绝
 * （格式不对）时回滚草稿并在字段下方给出原因。
 */

import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import { BackDrawer as Drawer } from './BackOverlays.js';
import TextField from '@mui/material/TextField';
import { TRIP_MOVE_MODES, TRIP_MOVE_MODE_LABELS, type TripMoveMode } from '@tripatlas/core';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import type { SegmentEditField } from '../lib/segmentEditFields.js';

/** 交通段详情栏属性。 */
export interface SegmentDetailPanelProps {
  /** 是否打开。 */
  open: boolean;
  /** 交通段所在天（用于标题）。 */
  dayNo: number;
  /** 起点名称。 */
  fromName: string;
  /** 终点名称。 */
  toName: string;
  /** 当前交通方式。 */
  mode: TripMoveMode;
  /** 文本表单项（由 `segmentEditFields` 生成）。 */
  fields: readonly SegmentEditField[];
  /** 关闭。 */
  onClose: () => void;
  /** 切换交通方式。 */
  onModeChange: (mode: TripMoveMode) => void;
  /** 提交单个字段的文本：`true` 表示已接受；字符串表示被拒绝的原因。 */
  onFieldCommit: (key: string, text: string) => true | string;
  /** 移除这段交通（步骤本身保留）。 */
  onRemoveSegment: () => void;
}

/** 草稿输入：本地 state 跟随外部真源，失焦 / 回车才提交一次。 */
function DraftField(props: {
  field: SegmentEditField;
  onCommit: (key: string, text: string) => true | string;
}): JSX.Element {
  const { field, onCommit } = props;
  const [draft, setDraft] = useState(field.value);
  const [error, setError] = useState('');

  useEffect(() => {
    setDraft(field.value);
    setError('');
  }, [field.value, field.testId]);

  const commit = (): void => {
    const result = onCommit(field.key, draft);
    if (result === true) {
      setError('');
      return;
    }
    // 被拒绝：回滚到已保存值并展示原因，避免把非法文本留在输入框里。
    setDraft(field.value);
    setError(result);
  };

  return (
    <TextField
      fullWidth
      multiline={!field.singleLine && (draft.length > 14 || (field.placeholder?.length ?? 0) > 14)}
      minRows={1}
      maxRows={4}
      size="small"
      label={field.label}
      InputLabelProps={{ shrink: true }}
      value={draft}
      placeholder={field.placeholder ?? ''}
      error={error !== ''}
      helperText={error || undefined}
      onChange={(event) => {
        setDraft(event.target.value);
        if (error !== '') setError('');
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          // 字段级 Esc 只撤销当前字段的未提交输入；消费掉事件，避免同时关闭整个交通详情抽屉。
          event.preventDefault();
          event.stopPropagation();
          setDraft(field.value);
          setError('');
          return;
        }
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        commit();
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
}

/** 交通段详情栏。 */
export function SegmentDetailPanel(props: SegmentDetailPanelProps): JSX.Element {
  const { open, dayNo, fromName, toName, mode, fields, onClose, onModeChange, onFieldCommit, onRemoveSegment } =
    props;
  const narrow = useIsNarrowViewport();
  return (
    <Drawer
      anchor={narrow ? 'bottom' : 'right'}
      open={open}
      onClose={onClose}
      PaperProps={{
        className: narrow
          ? 'ta-place-drawer ta-place-drawer--bottom ta-detail-panel'
          : 'ta-place-drawer ta-detail-panel',
        role: 'dialog',
        'aria-modal': true,
        'aria-label': '交通详情',
      }}
    >
      <div className="ta-place-panel" data-testid="segment-detail-panel">
        {narrow ? <div className="ta-sheet-handle" aria-hidden="true" /> : null}
        <div className="ta-place-panel__head">
          <strong className="ta-place-panel__title">交通详情</strong>
          <span className="ta-place-panel__day">第 {dayNo} 天</span>
        </div>
        <div className="ta-place-panel__hint">
          修改先记在当前编辑里，完成后点上方「保存」才会生效；也可以点卡片上的方式标签快速切换。
        </div>

        <div className="ta-place-panel__body">
          <div className="ta-place-panel__route">
            {fromName} → {toName}
          </div>
          <section className="ta-place-panel__section">
            {fields.length === 0 ? (
              <p className="ta-place-panel__hint">这段交通由行程自动生成，暂不能在这里编辑。</p>
            ) : (
              <>
                <TextField
                  select
                  fullWidth
                  size="small"
                  label="交通方式"
                  InputLabelProps={{ shrink: true }}
                  value={mode}
                  onChange={(event) => {
                    const next = event.target.value as TripMoveMode;
                    if ((TRIP_MOVE_MODES as readonly string[]).includes(next)) onModeChange(next);
                  }}
                  SelectProps={{ inputProps: { 'data-testid': 'segment-edit-mode', 'aria-label': '交通方式' } }}
                  sx={{ mb: 2.5 }}
                >
                  {TRIP_MOVE_MODES.map((item) => (
                    <MenuItem key={item} value={item}>
                      {TRIP_MOVE_MODE_LABELS[item]}
                    </MenuItem>
                  ))}
                </TextField>
                {fields.map((field) => (
                  <DraftField
                    key={`${fromName}>${toName}:${field.testId}`}
                    field={field}
                    onCommit={onFieldCommit}
                  />
                ))}
              </>
            )}
          </section>
        </div>

        <div className="ta-place-panel__foot">
          <Button
            variant="text"
            color="inherit"
            data-testid="segment-remove"
            aria-label="移除交通"
            onClick={onRemoveSegment}
            disabled={fields.length === 0}
          >
            移除交通
          </Button>
          <Button
            variant="contained"
            onClick={onClose}
            data-testid="segment-detail-close"
            aria-label="关闭交通详情"
            sx={{ ml: 'auto' }}
          >
            关闭
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

export default SegmentDetailPanel;
