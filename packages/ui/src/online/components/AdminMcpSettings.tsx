/**
 * 平台管理 · MCP 接入配置（仅超级管理员可见）。
 * 控制公开 MCP 端点的总开关、对外公开地址与基础限流；保存由服务端写审计。
 */
import { useCallback, useEffect, useState, type InputHTMLAttributes } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import type { McpConfigView } from '../types/ai.js';
import { useOnlineServices } from '../services.js';

export function AdminMcpSettings(): JSX.Element {
  const services = useOnlineServices();
  const [config, setConfig] = useState<McpConfigView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [publicUrl, setPublicUrl] = useState('');
  const [rateLimit, setRateLimit] = useState('60');
  const [allowDirectWrite, setAllowDirectWrite] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback((next: McpConfigView): void => {
    setConfig(next);
    setEnabled(next.enabled);
    setPublicUrl(next.public_base_url ?? '');
    setRateLimit(String(next.rate_limit_per_minute));
    setAllowDirectWrite(next.allow_direct_write === true);
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      apply(await services.mcp.adminGetConfig());
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (): Promise<void> => {
    setNotice(null);
    setError(null);
    const limit = Number(rateLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 600) {
      setError('每分钟调用上限必须是 1–600 的整数。');
      return;
    }
    setBusy(true);
    try {
      const saved = await services.mcp.adminSaveConfig({
        enabled,
        public_base_url: publicUrl.trim() || null,
        rate_limit_per_minute: limit,
        allow_direct_write: allowDirectWrite,
      });
      apply(saved);
      setNotice(saved.enabled ? '已保存并开启 MCP 接入。' : '已保存；MCP 接入当前关闭。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <Paper variant="outlined" sx={{ p: 2 }}>
        <div className="ta-skeleton" style={{ height: 120 }} />
      </Paper>
    );
  }
  if (loadError || !config) {
    return (
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Alert severity="error" data-testid="admin-mcp-load-error">
          加载失败：{loadError ?? '未知错误'}
        </Alert>
        <Button size="small" sx={{ mt: 1 }} onClick={() => void load()}>
          重试
        </Button>
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="admin-mcp-settings">
      <div style={{ fontWeight: 700, marginBottom: 4 }}>MCP 接入</div>
      <div className="ta-muted ta-small" style={{ lineHeight: 1.8, marginBottom: 10 }}>
        开启后，用户可在「和 AI 改」中使用自己的连接令牌调用公开端点 <code>/api/mcp</code>。令牌默认只允许读取行程和提交待审草稿；直接写回正式版本的工具需在下方单独开启。
      </div>
      <FormControlLabel
        control={
          <Switch
            checked={enabled}
            onChange={(event) => {
              const next = event.target.checked;
              setEnabled(next);
              if (!next) setAllowDirectWrite(false);
            }}
            inputProps={{ 'data-testid': 'admin-mcp-enabled' } as InputHTMLAttributes<HTMLInputElement>}
          />
        }
        label={<span style={{ fontSize: 13 }}>开启 MCP 接入</span>}
      />
      <FormControlLabel
        sx={{ display: 'flex', mt: 0.5 }}
        control={
          <Switch
            checked={allowDirectWrite}
            disabled={!enabled}
            onChange={(event) => setAllowDirectWrite(event.target.checked)}
            inputProps={{ 'data-testid': 'admin-mcp-allow-direct-write' } as InputHTMLAttributes<HTMLInputElement>}
          />
        }
        label={<span style={{ fontSize: 13 }}>允许外部 AI 直接写回正式版本（默认关闭）</span>}
      />
      <div className="ta-muted ta-small" style={{ lineHeight: 1.7, marginBottom: 6 }} data-testid="admin-mcp-direct-write-hint">
        开启后外部 AI 可调用 create_version / adopt_draft 直接生成或采纳正式版本，跳过平台草稿预览；仅在你信任所用 AI 客户端并需要由它直接写回时开启。
      </div>
      <TextField
        size="small"
        fullWidth
        label="对外公开地址（可选）"
        value={publicUrl}
        onChange={(event) => setPublicUrl(event.target.value)}
        placeholder="https://tripatlas.example.com"
        helperText="用于生成展示给用户的端点地址；不填则使用当前访问地址。非本地环境需 https。"
        sx={{ mt: 1 }}
        inputProps={{ 'data-testid': 'admin-mcp-public-url' } as InputHTMLAttributes<HTMLInputElement>}
      />
      <TextField
        size="small"
        fullWidth
        type="number"
        label="每个用户每分钟调用上限"
        value={rateLimit}
        onChange={(event) => setRateLimit(event.target.value)}
        sx={{ mt: 1.5 }}
        inputProps={{ min: 1, max: 600, 'data-testid': 'admin-mcp-rate-limit' } as InputHTMLAttributes<HTMLInputElement>}
      />
      {notice ? (
        <Alert severity="success" sx={{ mt: 1.5 }} data-testid="admin-mcp-notice">
          {notice}
        </Alert>
      ) : null}
      {error ? (
        <Alert severity="error" sx={{ mt: 1.5 }} data-testid="admin-mcp-error">
          {error}
        </Alert>
      ) : null}
      <Button
        variant="contained"
        size="small"
        sx={{ mt: 2 }}
        disabled={busy}
        data-testid="admin-mcp-save"
        onClick={() => void save()}
      >
        {busy ? '保存中…' : '保存配置'}
      </Button>
    </Paper>
  );
}
