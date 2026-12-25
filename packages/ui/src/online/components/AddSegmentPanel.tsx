/**
 * 添加交通抽屉（两相邻地点之间显式补一段交通）。
 * ---------------------------------------------------------------
 * 入口在行程编辑态卡片间的「＋ 交通」胶囊：它把新增交通的语气从
 * 「系统自动生成接驳」变成用户明确选择。提交后只写入当前编辑草稿
 * （与其它编辑一样需要点「保存」才生效）；已有交通的两地之间不显示入口。
 */

import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { TRIP_MOVE_MODES, TRIP_MOVE_MODE_LABELS, type TripMoveMode } from '@tripatlas/core';
import type { SegmentMovePatch, TripCost } from '@tripatlas/core/trip';
import { BackDrawer as Drawer } from './BackOverlays.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { parseSegmentCost, parseSegmentDuration } from '../lib/segmentEditFields.js';

/** 添加交通抽屉属性。 */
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

/** 添加交通抽屉。 */
export function AddSegmentPanel(props: AddSegmentPanelProps): JSX.Element {
  const { open, dayNo, fromName, toName, onCancel, onSubmit } = props;
  const narrow = useIsNarrowViewport();
  const [mode, setMode] = useState<TripMoveMode>(DEFAULT_MODE);
  const [how, setHow] = useState(TRIP_MOVE_MODE_LABELS[DEFAULT_MODE]);
  const [duration, setDuration] = useState('');
  const [cost, setCost] = useState('');
  const [howError, setHowError] = useState('');
  const [durationError, setDurationError] = useState('');
  const [costError, setCostError] = useState('');

  // 每次打开（或切换目标路段）回到干净草稿。
  useEffect(() => {
    if (!open) return;
    setMode(DEFAULT_MODE);
    setHow(TRIP_MOVE_MODE_LABELS[DEFAULT_MODE]);
    setDuration('');
    setCost('');
    setHowError('');
    setDurationError('');
    setCostError('');
  }, [open, dayNo, fromName, toName]);

  const handleModeChange = (next: TripMoveMode): void => {
    // 与详情面板同一规则：只有「怎么走」为空或仍是上一方式的默认名时才替换，保留用户自定义说明。
    const trimmedHow = how.trim();
    if (trimmedHow === '' || trimmedHow === TRIP_MOVE_MODE_LABELS[mode]) {
      setHow(TRIP_MOVE_MODE_LABELS[next]);
      setHowError('');
    }
    setMode(next);
  };

  const handleSubmit = (): void => {
    const trimmedHow = how.trim();
    const trimmedDuration = duration.trim();
    const trimmedCost = cost.trim();
    let invalid = false;
    if (trimmedHow === '') {
      setHowError('怎么走不能为空');
      invalid = true;
    }
    let durationMin: number | undefined;
    if (trimmedDuration !== '') {
      const parsed = parseSegmentDuration(trimmedDuration);
      if (!parsed.ok) {
        setDurationError(parsed.message);
        invalid = true;
      } else if (parsed.patch && typeof parsed.patch.duration_min === 'number') {
        durationMin = parsed.patch.duration_min;
      }
    }
    let parsedCost: TripCost | undefined;
    if (trimmedCost !== '') {
      const parsed = parseSegmentCost(trimmedCost);
      if (!parsed.ok) {
        setCostError(parsed.message);
        invalid = true;
      } else if (parsed.patch && parsed.patch.cost) {
        parsedCost = parsed.patch.cost;
      }
    }
    if (invalid) return;
    onSubmit({
      mode,
      how: trimmedHow,
      ...(durationMin !== undefined ? { duration_min: durationMin } : {}),
      ...(parsedCost ? { cost: parsedCost } : {}),
    });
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
        <div className="ta-place-panel__hint">添加后先记在当前编辑里，完成后点上方「保存」才会生效。</div>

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
              onChange={(event) => {
                const next = event.target.value as TripMoveMode;
                if ((TRIP_MOVE_MODES as readonly string[]).includes(next)) handleModeChange(next);
              }}
              SelectProps={{ inputProps: { 'data-testid': 'add-segment-mode', 'aria-label': '交通方式' } }}
              sx={{ mb: 2.5 }}
            >
              {TRIP_MOVE_MODES.map((item) => (
                <MenuItem key={item} value={item}>
                  {TRIP_MOVE_MODE_LABELS[item]}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              fullWidth
              size="small"
              label="怎么走"
              InputLabelProps={{ shrink: true }}
              value={how}
              placeholder="如：打车约 20 分钟"
              error={howError !== ''}
              helperText={howError || undefined}
              onChange={(event) => {
                setHow(event.target.value);
                if (howError !== '') setHowError('');
              }}
              inputProps={{ 'data-testid': 'add-segment-how', 'aria-label': '怎么走' }}
              FormHelperTextProps={{ 'data-testid': 'add-segment-how-error' } as never}
              sx={{ mb: howError !== '' ? 1.5 : 2.5 }}
            />
            <TextField
              fullWidth
              size="small"
              label="耗时（分钟）"
              InputLabelProps={{ shrink: true }}
              value={duration}
              placeholder="如：90（可留空）"
              inputMode="numeric"
              error={durationError !== ''}
              helperText={durationError || undefined}
              onChange={(event) => {
                setDuration(event.target.value);
                if (durationError !== '') setDurationError('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  handleSubmit();
                }
              }}
              inputProps={{ 'data-testid': 'add-segment-duration', 'aria-label': '耗时（分钟）' }}
              FormHelperTextProps={{ 'data-testid': 'add-segment-duration-error' } as never}
              sx={{ mb: durationError !== '' ? 1.5 : 2.5 }}
            />
            <TextField
              fullWidth
              size="small"
              label="费用（元）"
              InputLabelProps={{ shrink: true }}
              value={cost}
              placeholder="如：80、80-120，团体可写 300/组（默认按人）"
              inputMode="decimal"
              error={costError !== ''}
              helperText={costError || undefined}
              onChange={(event) => {
                setCost(event.target.value);
                if (costError !== '') setCostError('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  handleSubmit();
                }
              }}
              inputProps={{ 'data-testid': 'add-segment-cost', 'aria-label': '费用（元）' }}
              FormHelperTextProps={{ 'data-testid': 'add-segment-cost-error' } as never}
              sx={{ mb: costError !== '' ? 1.5 : 2.5 }}
            />
          </section>
        </div>

        <div className="ta-place-panel__foot">
          <Button variant="outlined" onClick={onCancel} data-testid="add-segment-cancel">
            取消
          </Button>
          <Button variant="contained" onClick={handleSubmit} data-testid="add-segment-submit">
            添加交通
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

export default AddSegmentPanel;
