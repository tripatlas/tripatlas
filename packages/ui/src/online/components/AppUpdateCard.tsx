/**
 * Android 客户端「版本与更新」卡片。
 *
 * 仅在移动宿主注入更新服务且能力档案包含 `appUpdate` 时渲染；手动检查与自动检查
 * 都只访问 GitHub Releases 与配置镜像，不经过自托管服务端。
 */
import { useSyncExternalStore, type InputHTMLAttributes } from 'react';
import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import { useAppFeature } from '../appCapabilities.js';
import { useContextAppServices } from '../services.js';

function formatSize(bytes: number | null | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

/** 版本与更新卡片。 */
export function AppUpdateCard(): JSX.Element | null {
  const enabled = useAppFeature('appUpdate');
  const services = useContextAppServices();
  const service = services?.appUpdate;
  const view = useSyncExternalStore(
    (listener) => (service ? service.subscribe(listener) : () => undefined),
    () => service?.getView() ?? null,
  );
  if (!enabled || !service || !view) return null;

  const busy =
    view.phase === 'checking' || view.phase === 'downloading' || view.phase === 'installing';
  const progressPercent =
    view.download && view.download.total && view.download.total > 0
      ? Math.min(100, Math.round((view.download.received / view.download.total) * 100))
      : null;

  return (
    <Paper variant="outlined" sx={{ p: 2, mb: 2 }} data-testid="app-update-card">
      <Typography sx={{ fontWeight: 700, mb: 0.5 }}>版本与更新</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        当前版本 v{view.currentVersion}
        {view.currentVersionCode !== null ? `（${view.currentVersionCode}）` : ''}。更新检查只访问公开的 GitHub Releases 与镜像地址，不会上传账号或行程数据。
      </Typography>
      <FormControlLabel
        control={
          <Switch
            checked={view.autoCheck}
            disabled={view.phase === 'downloading' || view.phase === 'installing'}
            onChange={(event) => void service.setAutoCheck(event.target.checked)}
            inputProps={{ 'data-testid': 'app-update-auto-check' } as InputHTMLAttributes<HTMLInputElement>}
          />
        }
        label={<span className="ta-small">每天自动检查一次更新（启动或回到前台时）</span>}
        sx={{ mb: 1 }}
      />

      {view.phase === 'up-to-date' ? (
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 10 }} data-testid="app-update-up-to-date">
          <div className="ta-notice__body">已是最新版本。</div>
        </div>
      ) : null}

      {view.update && (view.phase === 'available' || view.phase === 'downloading' || view.phase === 'downloaded' || view.phase === 'installing' || view.phase === 'error') ? (
        <div style={{ marginBottom: 10 }} data-testid="app-update-available">
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            发现新版本 v{view.update.version}（{view.update.versionCode}）
            {view.update.size ? ` · ${formatSize(view.update.size)}` : ''}
          </Typography>
          {view.update.releasedAt ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
              发布时间：{view.update.releasedAt}
            </Typography>
          ) : null}
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            下载线路：{view.update.sourceLabel}
          </Typography>
          {view.update.notesUrl ? (
            <Button
              component="a"
              href={view.update.notesUrl}
              target="_blank"
              rel="noreferrer"
              size="small"
              data-testid="app-update-notes"
            >
              查看版本说明
            </Button>
          ) : null}
        </div>
      ) : null}

      {view.phase === 'downloading' ? (
        <div style={{ marginBottom: 10 }} data-testid="app-update-downloading">
          <LinearProgress
            variant={progressPercent === null ? 'indeterminate' : 'determinate'}
            value={progressPercent ?? undefined}
          />
          <Typography variant="caption" color="text.secondary">
            正在下载更新：{formatSize(view.download?.received)} / {formatSize(view.download?.total ?? view.update?.size)}
            {progressPercent !== null ? `（${progressPercent}%）` : ''}
          </Typography>
        </div>
      ) : null}

      {view.permissionRequired ? (
        <div className="ta-notice ta-notice--info" style={{ marginBottom: 10 }} data-testid="app-update-permission">
          <div className="ta-notice__body">
            需要允许本应用安装未知来源应用。授权后返回本页，再点击「安装更新」。
          </div>
          <div className="ta-notice__actions">
            <Button size="small" variant="outlined" onClick={() => void service.openInstallPermissionSettings()}>
              打开权限设置
            </Button>
          </div>
        </div>
      ) : null}

      {view.error ? (
        <div className="ta-notice ta-notice--danger" style={{ marginBottom: 10 }} data-testid="app-update-error">
          <div className="ta-notice__body">{view.error.message}</div>
          <div className="ta-notice__actions">
            <Button size="small" variant="outlined" disabled={busy} onClick={() => void service.retry()}>
              重试
            </Button>
          </div>
        </div>
      ) : null}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button
          variant="outlined"
          size="small"
          disabled={busy}
          onClick={() => void service.checkNow()}
          data-testid="app-update-check"
        >
          {view.phase === 'checking' ? '正在检查…' : '检查更新'}
        </Button>
        {view.update && (view.phase === 'available' || view.phase === 'error' || view.phase === 'downloading') ? (
          <Button
            variant="contained"
            size="small"
            disabled={busy}
            onClick={() => void service.downloadAndInstall()}
            data-testid="app-update-download"
          >
            {view.phase === 'downloading' ? '正在下载…' : '下载并安装'}
          </Button>
        ) : null}
        {view.phase === 'downloaded' ? (
          <Button
            variant="contained"
            size="small"
            disabled={busy}
            onClick={() => void service.installDownloaded()}
            data-testid="app-update-install"
          >
            {view.permissionRequired ? '重新安装' : '安装更新'}
          </Button>
        ) : null}
      </div>
    </Paper>
  );
}
