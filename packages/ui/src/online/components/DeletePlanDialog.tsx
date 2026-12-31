/**
 * 删除计划确认对话框。
 * ---------------------------------------------------------------
 * 计划列表页与计划详情页共用同一确认文案与操作按钮，
 * 删除为软删除，保留期内可从回收站恢复。
 */

import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';

export interface DeletePlanDialogProps {
  open: boolean;
  planTitle: string;
  onClose: () => void;
  onConfirm: () => void;
}

/** 删除计划确认对话框。 */
export function DeletePlanDialog({
  open,
  planTitle,
  onClose,
  onConfirm,
}: DeletePlanDialogProps): JSX.Element {
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs">
      <DialogTitle sx={{ fontSize: 17, fontWeight: 700 }}>删除「{planTitle}」？</DialogTitle>
      <DialogContent>
        <p style={{ fontSize: 13.5, color: 'var(--sub)', lineHeight: 1.7 }}>
          移入回收站后，保留期内可恢复，过期自动清理。
        </p>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>取消</Button>
        <Button
          color="error"
          variant="contained"
          data-testid="plan-delete-confirm"
          onClick={onConfirm}
        >
          移入回收站
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default DeletePlanDialog;
