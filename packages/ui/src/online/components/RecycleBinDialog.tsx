/**
 * 计划回收站对话框。
 * ---------------------------------------------------------------
 * 列出当前用户拥有的已删除计划并允许恢复；恢复成功后通知列表刷新。
 */
import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemText from '@mui/material/ListItemText';
import { useOnlineServices, type OnlineDeletedPlanSummary } from '../services.js';
import { formatDateTime } from '../lib/date.js';
import { BackDialog as Dialog } from './BackOverlays.js';

export interface RecycleBinDialogProps {
  open: boolean;
  onClose: () => void;
  onRestored: () => void | Promise<void>;
}

/** 计划回收站对话框。 */
export function RecycleBinDialog({ open, onClose, onRestored }: RecycleBinDialogProps): JSX.Element {
  const services = useOnlineServices();
  const [plans, setPlans] = useState<OnlineDeletedPlanSummary[] | null>(null);
  const [error, setError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    setPlans(null);
    setError('');
    void services.plans
      .listDeletedPlans()
      .then((items) => {
        if (active) setPlans(items);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setPlans([]);
        setError(cause instanceof Error ? cause.message : '读取回收站失败');
      });
    return () => {
      active = false;
    };
  }, [open, reloadToken, services]);

  const restore = async (planId: string): Promise<void> => {
    if (restoringId) return;
    setError('');
    setRestoringId(planId);
    try {
      await services.plans.restorePlan(planId);
      setPlans((current) => (current ?? []).filter((item) => item.id !== planId));
      await onRestored();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '恢复计划失败');
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth data-testid="recycle-bin-dialog">
      <DialogTitle sx={{ fontSize: 17, fontWeight: 700 }}>回收站</DialogTitle>
      <DialogContent>
        <p style={{ fontSize: 13, color: 'var(--sub)', lineHeight: 1.7, marginTop: 0 }}>
          已删除的计划可在这里恢复；超过保留期的计划会被自动清理。
        </p>
        {plans === null ? (
          <div className="ta-muted ta-small" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <CircularProgress size={14} aria-hidden="true" />
            正在读取回收站…
          </div>
        ) : null}
        {error ? (
          <div className="ta-notice ta-notice--danger" role="alert" data-testid="recycle-bin-error">
            <div className="ta-notice__body">{error}</div>
            {plans !== null && plans.length === 0 ? (
              <div className="ta-notice__actions">
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => setReloadToken((value) => value + 1)}
                  data-testid="recycle-bin-retry"
                >
                  重试
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {plans !== null && plans.length === 0 && !error ? (
          <div className="ta-muted ta-small" data-testid="recycle-bin-empty">
            回收站为空
          </div>
        ) : null}
        {plans !== null && plans.length > 0 ? (
          <List dense disablePadding>
            {plans.map((plan) => (
              <ListItem
                key={plan.id}
                disableGutters
                secondaryAction={
                  <Button
                    size="small"
                    variant="outlined"
                    disabled={restoringId !== null}
                    onClick={() => void restore(plan.id)}
                    data-testid={`recycle-restore-${plan.id}`}
                  >
                    {restoringId === plan.id ? '恢复中…' : '恢复'}
                  </Button>
                }
              >
                <ListItemText
                  primary={plan.title}
                  secondary={plan.deleted_at ? `删除于 ${formatDateTime(plan.deleted_at)}` : undefined}
                />
              </ListItem>
            ))}
          </List>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} data-testid="recycle-bin-close">
          关闭
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export default RecycleBinDialog;
