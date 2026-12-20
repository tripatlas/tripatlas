/**
 * Web 客户端下载入口（登录页与个人管理页共用）。
 *
 * 入口由 `clientDownload` 能力与宿主注入的下载服务共同决定；浏览器平台推断、
 * 线路测速与打开 App 都由 Web 宿主实现，共享 UI 不读取 navigator / window。
 */
import { useEffect, useSyncExternalStore } from 'react';
import Button from '@mui/material/Button';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import { useAppFeature } from '../appCapabilities.js';
import { useContextAppServices } from '../services.js';

function formatSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

function useClientDownload() {
  const enabled = useAppFeature('clientDownload');
  const services = useContextAppServices();
  const service = services?.clientDownload;
  const view = useSyncExternalStore(
    (listener) => (service ? service.subscribe(listener) : () => undefined),
    () => service?.getView() ?? null,
  );
  useEffect(() => {
    if (!enabled || !service) return;
    void service.probe();
  }, [enabled, service]);
  return { enabled, service, view };
}

/** 个人管理页卡片。 */
export function ClientDownloadCard(): JSX.Element | null {
  const { enabled, service, view } = useClientDownload();
  if (!enabled || !service || !view || view.status === 'unsupported' || !view.artifact) return null;
  const artifact = view.artifact;
  const sizeText = formatSize(artifact.size);
  const probing = view.status === 'probing';
  const selected = view.routes.find((route) => route.sourceId === view.selectedSourceId) ?? null;

  return (
    <Paper variant="outlined" sx={{ p: 2, mb: 2 }} data-testid="client-download-card">
      <Typography sx={{ fontWeight: 700, mb: 0.5 }}>Android 客户端</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        在手机上使用更顺手：支持离线保存、系统返回键与后台同步。
        {sizeText ? ` 安装包约 ${sizeText}。` : ''}
      </Typography>
      {probing ? (
        <div>
          <Typography variant="caption" color="text.secondary">正在选择最快的下载线路…</Typography>
          <LinearProgress sx={{ mt: 0.5 }} />
        </div>
      ) : (
        <>
          {view.routes.length > 1 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 }}>
              <span className="ta-small ta-muted">下载线路：</span>
              {view.routes.map((route) => (
                <Button
                  key={route.sourceId}
                  size="small"
                  variant={route.sourceId === view.selectedSourceId ? 'contained' : 'outlined'}
                  onClick={() => service.selectSource(route.sourceId)}
                  data-testid={`client-download-source-${route.sourceId}`}
                >
                  {route.label}
                  {route.direct ? ' 直连' : ''}
                </Button>
              ))}
            </div>
          ) : null}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            {view.canOpenApp ? (
              <Button
                variant="contained"
                size="small"
                disabled={view.appOpening}
                onClick={() => void service.openApp()}
                data-testid="client-open-app"
              >
                {view.appOpening ? '正在打开 App…' : '在 App 中打开'}
              </Button>
            ) : null}
            <Button
              variant={view.canOpenApp ? 'outlined' : 'contained'}
              size="small"
              onClick={() => service.download()}
              data-testid="client-download-button"
            >
              {view.canOpenApp ? '下载 APK' : '下载 Android 客户端'}
            </Button>
            {artifact.notesUrl ? (
              <Button
                component="a"
                href={artifact.notesUrl}
                target="_blank"
                rel="noreferrer"
                size="small"
                data-testid="client-release-notes"
              >
                版本说明与校验值
              </Button>
            ) : null}
          </div>
          {selected && !selected.direct ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
              当前使用镜像线路：{selected.label}（下载源仍为 GitHub Releases）
            </Typography>
          ) : null}
          {view.canOpenApp ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
              已安装 App 时会在 App 中打开登录；未安装时会自动改为下载安装包。
            </Typography>
          ) : null}
          {view.error ? (
            <div className="ta-notice ta-notice--danger" style={{ marginTop: 10 }}>
              <div className="ta-notice__body">{view.error}</div>
              <div className="ta-notice__actions">
                <Button size="small" variant="outlined" onClick={() => void service.probe(true)}>
                  重试
                </Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </Paper>
  );
}

/** 登录页紧凑入口。 */
export function ClientDownloadLink(): JSX.Element | null {
  const { enabled, service, view } = useClientDownload();
  if (!enabled || !service || !view || view.status === 'unsupported' || !view.artifact) return null;
  const probing = view.status === 'probing';
  return (
    <div style={{ marginTop: 14 }} data-testid="client-download-link">
      <div className="ta-small ta-muted" style={{ marginBottom: 8 }}>
        需要 Android 客户端？{probing ? '正在选择最快的下载线路…' : ''}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {view.canOpenApp ? (
          <Button
            variant="contained"
            size="small"
            disabled={view.appOpening || probing}
            onClick={() => void service.openApp()}
            data-testid="login-open-app"
          >
            {view.appOpening ? '正在打开 App…' : '在 App 中打开'}
          </Button>
        ) : null}
        <Button
          variant={view.canOpenApp ? 'outlined' : 'contained'}
          size="small"
          disabled={probing}
          onClick={() => service.download()}
          data-testid="login-download-client"
        >
          下载 Android 客户端
        </Button>
      </div>
      {view.error ? (
        <div className="ta-notice ta-notice--danger" style={{ marginTop: 10, flexDirection: 'column' }}>
          <div className="ta-notice__body">{view.error}</div>
        </div>
      ) : null}
    </div>
  );
}
