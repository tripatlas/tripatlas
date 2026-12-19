/**
 * 个人管理 · MCP 连接令牌卡片。
 * 令牌只属于当前用户，可生成 / 重置 / 吊销并复制配置；不会暴露给其他账号。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Paper from '@mui/material/Paper';
import { useOnlineServices } from '../services.js';
import type { McpAccessView } from '../types/ai.js';
import { buildMcpConfigText } from '../lib/aiAccess.js';
import { copyText } from '../lib/clipboard.js';
import { formatDateTime } from '../lib/date.js';
import { getHostPort } from '../host.js';

export function McpAccessCard(): JSX.Element {
  const services = useOnlineServices();
  const [access, setAccess] = useState<McpAccessView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      setAccess(await services.mcp.getMcpAccess());
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [services]);

  useEffect(() => {
    void load();
  }, [load]);

  // 其他页面通过 `/account#mcp` 跳转过来时定位到本卡片。
  useEffect(() => {
    if (getHostPort().getLocationHash?.() !== '#mcp') return;
    cardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, []);

  const handleRotate = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const next = await services.mcp.rotateMcpToken();
      setAccess(next);
      setNotice(next.has_token ? '已生成新的 MCP 连接令牌；旧令牌已失效。' : '已更新连接令牌。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      setAccess(await services.mcp.revokeMcpToken());
      setConfirmRevoke(false);
      setNotice('已吊销 MCP 连接令牌，已有外部客户端连接将失效。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (!access?.token) return;
    const ok = await copyText(buildMcpConfigText({ endpoint: access.endpoint, token: access.token }));
    setNotice(ok ? 'MCP 配置已复制' : '复制失败，请手动复制');
  };

  return (
    <Paper
      id="mcp"
      ref={cardRef}
      variant="outlined"
      sx={{ p: 2, mt: 2, scrollMarginTop: 12 }}
      data-testid="my-mcp-card"
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <div style={{ fontWeight: 700 }}>MCP 接入</div>
        <span className="ta-muted ta-small">
          供外部 AI 通过公开 MCP 服务读取行程并提交草稿；令牌只属于你的账号
        </span>
      </div>
      {loading ? (
        <div className="ta-skeleton" style={{ height: 80 }} />
      ) : loadError || !access ? (
        <Alert severity="error" data-testid="my-mcp-load-error">
          读取失败：{loadError ?? '未知错误'}
          <Button size="small" sx={{ ml: 1 }} onClick={() => void load()}>
            重试
          </Button>
        </Alert>
      ) : (
        <>
          <div className="ta-small" style={{ marginBottom: 8 }} data-testid="my-mcp-status">
            {access.enabled ? `MCP 已开启 · 端点：${access.endpoint}` : '管理员尚未开启 MCP 接入'}
            {access.has_token
              ? ` · 连接令牌：${access.token_hint ? `••••${access.token_hint}` : '已生成'}`
              : ' · 尚未生成连接令牌'}
          </div>
          {!access.enabled ? (
            <Alert severity="info" sx={{ mb: 1 }}>
              管理员开启 MCP 接入后，这里的令牌即可用于外部 AI 客户端。
            </Alert>
          ) : null}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              size="small"
              variant="contained"
              disabled={busy}
              data-testid="my-mcp-generate"
              onClick={() => void handleRotate()}
            >
              {access.has_token ? '重置连接令牌' : '生成连接令牌'}
            </Button>
            {access.has_token ? (
              <Button
                size="small"
                variant="outlined"
                disabled={busy || !access.token}
                data-testid="my-mcp-copy-config"
                onClick={() => void handleCopy()}
              >
                复制 MCP 配置
              </Button>
            ) : null}
            {access.has_token ? (
              <Button
                size="small"
                variant="text"
                color="error"
                disabled={busy}
                data-testid="my-mcp-revoke"
                onClick={() => setConfirmRevoke(true)}
              >
                吊销令牌
              </Button>
            ) : null}
          </div>
          {access.last_used_at ? (
            <div className="ta-small ta-muted" style={{ marginTop: 8 }} data-testid="my-mcp-last-used">
              最近使用：{formatDateTime(access.last_used_at)}
            </div>
          ) : null}
          {notice ? (
            <Alert severity="success" sx={{ mt: 1 }} data-testid="my-mcp-notice">
              {notice}
            </Alert>
          ) : null}
          {error ? (
            <Alert severity="error" sx={{ mt: 1 }} data-testid="my-mcp-error">
              {error}
            </Alert>
          ) : null}
        </>
      )}

      <Dialog open={confirmRevoke} onClose={() => setConfirmRevoke(false)}>
        <DialogTitle>吊销 MCP 连接令牌？</DialogTitle>
        <DialogContent>
          <DialogContentText>吊销后，已配置该令牌的外部 AI 客户端将无法继续连接，需要重新生成。</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmRevoke(false)} disabled={busy}>
            取消
          </Button>
          <Button color="error" disabled={busy} data-testid="my-mcp-revoke-confirm" onClick={() => void handleRevoke()}>
            确认吊销
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
