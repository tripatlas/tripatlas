/**
 * 网页登录态移交给 Android App 的确认对话框。
 *
 * 深链只携带一次性短时 code 与服务端地址；在用户确认前不兑换、不写凭证。
 */
import { useSyncExternalStore } from 'react';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import { useContextAppServices } from '../services.js';

/** 全局移交确认弹窗；仅移动宿主注入 appHandoff 服务时生效。 */
export function AppHandoffPrompt(): JSX.Element | null {
  const services = useContextAppServices();
  const service = services?.appHandoff;
  const view = useSyncExternalStore(
    (listener) => (service ? service.subscribe(listener) : () => undefined),
    () => service?.getView() ?? null,
  );
  if (!service || !view || !view.pending) return null;
  const busy = view.phase === 'confirming' || view.phase === 'exchanging';
  const endpoint = (() => {
    if (!view.serverUrl) return null;
    try {
      const parsed = new URL(view.serverUrl);
      return {
        scheme: parsed.protocol.replace(/:$/, ''),
        host: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : ''),
        full: view.serverUrl,
      };
    } catch {
      return null;
    }
  })();
  return (
    <Dialog open onClose={() => (busy ? undefined : service.dismiss())} maxWidth="xs" fullWidth data-testid="app-handoff-dialog">
      <DialogTitle>在 App 中登录网页账号</DialogTitle>
      <DialogContent>
        <DialogContentText>
          即将为服务器 <strong>{view.serverUrl ?? '未知地址'}</strong> 上的 Android 客户端换取登录凭证。
          这一步只同步登录身份，不会上传或改写本地行程数据；绑定账号计划库仍需你在 App 中确认。
        </DialogContentText>
        {endpoint ? (
          <div className="ta-notice" style={{ marginTop: 12 }} data-testid="app-handoff-endpoint">
            <div className="ta-notice__body">
              <div>协议：<strong data-testid="app-handoff-scheme">{endpoint.scheme}</strong></div>
              <div>主机：<strong data-testid="app-handoff-host">{endpoint.host}</strong></div>
              <div>端口：<strong data-testid="app-handoff-port">{endpoint.port}</strong></div>
              <div>完整地址：<strong data-testid="app-handoff-server">{endpoint.full}</strong></div>
            </div>
          </div>
        ) : null}
        {view.error ? (
          <div className="ta-notice ta-notice--danger" style={{ marginTop: 12 }} data-testid="app-handoff-error">
            <div className="ta-notice__body">{view.error}</div>
          </div>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={() => service.dismiss()} data-testid="app-handoff-cancel">
          取消
        </Button>
        <Button variant="contained" disabled={busy} onClick={() => void service.confirm()} data-testid="app-handoff-confirm">
          {busy ? '正在登录…' : '确认登录'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
