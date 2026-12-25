/**
 * 交通段详情栏（路线级编辑）。
 * ---------------------------------------------------------------
 * 点交通卡片上的编辑图标打开详情抽屉（桌面右侧 / 移动端底部），补充怎么走、
 * 提醒、线路、首末班与购票方式；交通方式本身仍由卡片上的方式标签循环切换。
 *
 * 与地点详情栏一致：文本输入采用「本地草稿 + 失焦 / 回车提交」，字段描述与
 * 补丁解析放在 `src/lib/segmentEditFields.ts`（不产出 JSX 的数据侧）。
 */

import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import { BackDrawer as Drawer } from './BackOverlays.js';
import TextField from '@mui/material/TextField';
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
  /** 文本表单项（由 `segmentEditFields` 生成）。 */
  fields: readonly SegmentEditField[];
  /** 关闭。 */
  onClose: () => void;
  /** 提交单个字段的文本；由宿主翻译成行程补丁。 */
  onFieldCommit: (key: string, text: string) => void;
}

/** 草稿输入：本地 state 跟随外部真源，失焦 / 回车才提交一次。 */
function DraftField(props: {
  field: SegmentEditField;
  onCommit: (key: string, text: string) => void;
}): JSX.Element {
  const { field, onCommit } = props;
  const [draft, setDraft] = useState(field.value);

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
      sx={{ mb: 2.5 }}
    />
  );
}

/** 交通段详情栏。 */
export function SegmentDetailPanel(props: SegmentDetailPanelProps): JSX.Element {
  const { open, dayNo, fromName, toName, fields, onClose, onFieldCommit } = props;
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
        <div className="ta-place-panel__hint">修改会自动保存；点卡片上的交通方式标签可切换方式。</div>

        <div className="ta-place-panel__body">
          <div className="ta-place-panel__route">
            {fromName} → {toName}
          </div>
          <section className="ta-place-panel__section">
            {fields.length === 0 ? (
              <p className="ta-place-panel__hint">这段交通由行程自动生成，暂不能在这里编辑。</p>
            ) : (
              fields.map((field) => (
                <DraftField
                  key={`${fromName}>${toName}:${field.testId}`}
                  field={field}
                  onCommit={onFieldCommit}
                />
              ))
            )}
          </section>
        </div>

        <div className="ta-place-panel__foot">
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
