/**
 * 行程/草稿共用的编辑工具栏。
 * ---------------------------------------------------------------
 * 行程页与草稿工作台使用同一套操作形态，避免一处是文字按钮、另一处是图标按钮：
 * - 未编辑：单个「编辑」入口；
 * - 编辑中：图标式撤销/重做（可用时显示）+ 文字「取消」「保存」；
 * - 普通字段只在显式保存时落库，坐标编辑由地图单独自动保存。
 */
import Button from '@mui/material/Button';
import { Icon } from './Icon.js';

export interface ItineraryEditToolbarProps {
  /** 当前用户是否可编辑（无权限时不渲染任何控件）。 */
  canEdit: boolean;
  /** 是否处于编辑会话中。 */
  editing: boolean;
  /** 工作副本相对已保存内容是否有改动。 */
  dirty: boolean;
  /** 是否正在保存。 */
  saving: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** 存在保存冲突时禁止普通保存。 */
  inConflict?: boolean;
  /** 测试 id 前缀：itinerary 或 draft。 */
  testIdPrefix: 'itinerary' | 'draft';
  onEdit: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onCancel: () => void;
  onSave: () => void;
}

export function ItineraryEditToolbar({
  canEdit,
  editing,
  dirty,
  saving,
  canUndo,
  canRedo,
  inConflict = false,
  testIdPrefix,
  onEdit,
  onUndo,
  onRedo,
  onCancel,
  onSave,
}: ItineraryEditToolbarProps): JSX.Element | null {
  if (!canEdit) return null;
  if (!editing) {
    return (
      <Button
        size="small"
        variant="outlined"
        className="ta-trip-edit-toggle"
        startIcon={<Icon name="pencil" size={15} />}
        aria-label="开启编辑"
        aria-pressed={false}
        title="开启编辑（修改后需手动保存）"
        onClick={onEdit}
        data-testid={`${testIdPrefix}-edit-toggle`}
        sx={{ minHeight: 32, height: 32, py: 0, px: 1.25, fontSize: 12.5, whiteSpace: 'nowrap' }}
      >
        <span className="ta-action-label">编辑</span>
      </Button>
    );
  }
  return (
    <>
      {canUndo ? (
        <Button
          size="small"
          variant="outlined"
          className="ta-trip-tool-btn"
          aria-label="撤销"
          title="撤销"
          onClick={onUndo}
          data-testid={`${testIdPrefix}-edit-undo`}
          sx={{ minWidth: 32, width: 32, height: 32, minHeight: 32, p: 0 }}
        >
          <Icon name="undo" size={15} />
        </Button>
      ) : null}
      {canRedo ? (
        <Button
          size="small"
          variant="outlined"
          className="ta-trip-tool-btn"
          aria-label="重做"
          title="重做"
          onClick={onRedo}
          data-testid={`${testIdPrefix}-edit-redo`}
          sx={{ minWidth: 32, width: 32, height: 32, minHeight: 32, p: 0 }}
        >
          <Icon name="redo" size={15} />
        </Button>
      ) : null}
      <Button
        size="small"
        variant="text"
        className="ta-trip-cancel-btn"
        aria-label="取消编辑"
        title="取消编辑，放弃未保存的修改"
        onClick={onCancel}
        data-testid={`${testIdPrefix}-edit-cancel`}
        sx={{ minHeight: 32, height: 32, py: 0, px: 1, fontSize: 12.5, whiteSpace: 'nowrap' }}
      >
        <span className="ta-trip-btn-label">取消</span>
      </Button>
      <Button
        size="small"
        variant="contained"
        disableElevation
        className={`ta-trip-save-btn${dirty ? ' ta-trip-save-btn--dirty' : ''}`}
        aria-label="保存修改"
        title="保存修改"
        disabled={!dirty || saving || inConflict}
        onClick={onSave}
        data-testid={`${testIdPrefix}-edit-save`}
        sx={{ minHeight: 32, height: 32, py: 0, px: 1.25, fontSize: 12.5, whiteSpace: 'nowrap' }}
      >
        <span className="ta-trip-btn-label">{saving ? '保存中…' : '保存'}</span>
      </Button>
    </>
  );
}
