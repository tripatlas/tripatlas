/**
 * 删除计划确认对话框。
 * ---------------------------------------------------------------
 * 计划列表页与计划详情页共用同一确认文案与操作按钮，
 * 删除为软删除：10 秒内可在提示条上撤销，之后仍可从回收站恢复。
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
          删除后 10 秒内可以在提示条上撤销；之后仍可从计划列表的「回收站」恢复。超过保留期的计划会被自动清理。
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
          确认删除
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default DeletePlanDialog;
