/**
 * 退出登录确认对话框。
 * ---------------------------------------------------------------
 * 个人管理页与同步面板共用；默认焦点落在「取消」，避免误触退出。
 * 文案区分普通账号模式与注入同步端口的本机设备模式。
 */
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';

export interface SignOutDialogProps {
  open: boolean;
  /** 是否启用本机同步（决定退出后的影响说明）。 */
  syncEnabled?: boolean;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

/** 退出登录确认对话框。 */
export function SignOutDialog({
  open,
  syncEnabled = false,
  busy = false,
  error = null,
  onClose,
  onConfirm,
}: SignOutDialogProps): JSX.Element {
  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onClose}
      maxWidth="xs"
      aria-labelledby="signout-dialog-title"
    >
      <DialogTitle id="signout-dialog-title" sx={{ fontSize: 17, fontWeight: 700 }}>
        退出登录？
      </DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13.5, lineHeight: 1.7 }}>
          {syncEnabled
            ? '退出后将暂停同步，并撤销本机设备凭证；本机计划、绑定关系与未发送的修改都会保留。之后重新登录同一账号即可恢复同步，服务器上的数据不会被删除。'
            : '退出后需要重新登录才能访问在线计划与协作内容；服务器上的数据不会被删除。'}
        </DialogContentText>
        {error ? (
          <Alert severity="error" sx={{ mt: 1.5 }} data-testid="signout-error">
            {error}
          </Alert>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy} autoFocus data-testid="signout-cancel">
          取消
        </Button>
        <Button
          color="warning"
          variant="contained"
          onClick={onConfirm}
          disabled={busy}
          data-testid="signout-confirm"
        >
          {busy ? '正在退出…' : '确认退出'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default SignOutDialog;
