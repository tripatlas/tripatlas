/**
 * 交通段详情栏（路线级编辑）。
 * ---------------------------------------------------------------
 * 点交通卡片上的编辑图标打开这个右侧 Drawer，补充怎么走、提醒、线路、首末班
 * 与购票方式；交通方式本身仍由卡片上的方式标签循环切换。
 *
 * 与地点详情栏一致：文本输入采用「本地草稿 + 失焦 / 回车提交」，字段描述与
 * 补丁解析放在 `src/lib/segmentEditFields.ts`（不产出 JSX 的数据侧）。
 */

import { useEffect, useState, type ReactNode } from 'react';
import Button from '@mui/material/Button';
import Drawer from '@mui/material/Drawer';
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

/** 字段行骨架：标签 + 控件。 */
function FieldRow({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <label className="ta-form-field">
      <span className="ta-form-field__label">{label}</span>
      {children}
    </label>
  );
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
    <FieldRow label={field.label}>
      <input
        className="ta-form-input"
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

/** 交通段详情栏。 */
export function SegmentDetailPanel(props: SegmentDetailPanelProps): JSX.Element {
  const { open, dayNo, fromName, toName, fields, onClose, onFieldCommit } = props;
  return (
    <Drawer anchor="right" open={open} onClose={onClose} PaperProps={{ className: 'ta-place-drawer' }}>
      <div className="ta-place-panel" data-testid="segment-detail-panel">
        <div className="ta-place-panel__head">
          <div>
            <strong>交通详情</strong>
            <span className="ta-place-panel__day">第 {dayNo} 天</span>
          </div>
          <p className="ta-place-panel__hint">
            补充这段路的走法、线路与提醒；点卡片上的交通方式标签可切换飞机 / 火车 / 大巴等。
          </p>
        </div>

        <div className="ta-place-panel__body">
          <div className="ta-place-panel__route">
            {fromName} → {toName}
          </div>
          <section className="ta-place-panel__section">
            {fields.length === 0 ? (
              <p className="ta-place-panel__hint">这段交通由行程自动生成，暂不能在这里编辑。</p>
            ) : (
              fields.map((field) => (
                <DraftField key={field.testId} field={field} onCommit={onFieldCommit} />
              ))
            )}
          </section>
        </div>

        <div className="ta-place-panel__foot">
          <Button variant="outlined" onClick={onClose} data-testid="segment-detail-close">
            关闭
          </Button>
        </div>
      </div>
    </Drawer>
  );
}

export default SegmentDetailPanel;
