/**
 * 平台管理 · MCP 接入配置（仅超级管理员可见）。
 * 控制公开 MCP 端点的总开关、对外公开地址与基础限流；保存由服务端写审计。
 */
import { useCallback, useEffect, useState, type InputHTMLAttributes } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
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
  const [confirmDirectWrite, setConfirmDirectWrite] = useState(false);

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
      <Paper variant="outlined" className="ta-generate-block">
        <div className="ta-skeleton" style={{ height: 120 }} />
      </Paper>
    );
  }
  if (loadError || !config) {
    return (
      <Paper variant="outlined" className="ta-generate-block">
        <Alert severity="error" data-testid="admin-mcp-load-error">
          加载失败：{loadError ?? '未知错误'}
        </Alert>
        <Button size="small" sx={{ mt: 1 }} onClick={() => void load()}>
          重试
        </Button>
      </Paper>
    );
  }

  const dirty =
    enabled !== config.enabled ||
    publicUrl.trim() !== (config.public_base_url ?? '') ||
    Number(rateLimit) !== config.rate_limit_per_minute ||
    allowDirectWrite !== (config.allow_direct_write === true);

  return (
    <Paper variant="outlined" className="ta-generate-block" data-testid="admin-mcp-settings">
      <div className="ta-generate-block__head">
        <div>
          <div className="ta-generate-block__title">MCP 接入</div>
          <p className="ta-generate-block__hint">
            开启后，用户可在「和 AI 改」中使用自己的连接令牌调用公开端点 <code>/api/mcp</code>。令牌默认只允许读取行程和提交待审草稿；直接写回正式版本的工具需在下方单独开启。
          </p>
        </div>
      </div>

      <div className="ta-config-sections">
        <section className="ta-config-section">
          <div className="ta-config-section__title">接入开关</div>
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
        </section>

        <section className="ta-config-section">
          <div className="ta-config-section__title">安全与限制</div>
          <div className="ta-warn-zone">
            <FormControlLabel
              sx={{ display: 'flex', m: 0 }}
              control={
                <Switch
                  checked={allowDirectWrite}
                  disabled={!enabled}
                  onChange={(event) => {
                    if (event.target.checked) setConfirmDirectWrite(true);
                    else setAllowDirectWrite(false);
                  }}
                  inputProps={{ 'data-testid': 'admin-mcp-allow-direct-write' } as InputHTMLAttributes<HTMLInputElement>}
                />
              }
              label={<span style={{ fontSize: 13 }}>允许外部 AI 直接写回正式版本（默认关闭）</span>}
            />
            <p className="ta-warn-zone__hint" data-testid="admin-mcp-direct-write-hint">
              开启后外部 AI 可调用 create_version / adopt_draft 直接生成或采纳正式版本，跳过平台草稿预览；仅在你信任所用 AI 客户端并需要由它直接写回时开启。
            </p>
          </div>
          <TextField
            size="small"
            fullWidth
            label="对外公开地址（可选）"
            value={publicUrl}
            onChange={(event) => setPublicUrl(event.target.value)}
            placeholder="https://tripatlas.example.com"
            helperText="用于生成展示给用户的端点地址；不填则使用当前访问地址。非本地环境需 https。"
            inputProps={{ 'data-testid': 'admin-mcp-public-url' } as InputHTMLAttributes<HTMLInputElement>}
          />
          <TextField
            size="small"
            fullWidth
            type="number"
            label="每个用户每分钟调用上限"
            value={rateLimit}
            onChange={(event) => setRateLimit(event.target.value)}
            inputProps={{ min: 1, max: 600, 'data-testid': 'admin-mcp-rate-limit' } as InputHTMLAttributes<HTMLInputElement>}
          />
        </section>
      </div>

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
      <div className="ta-generate-actions">
        <Button
          variant="contained"
          size="small"
          disabled={busy}
          data-testid="admin-mcp-save"
          onClick={() => void save()}
        >
          {busy ? '保存中…' : '保存配置'}
        </Button>
      </div>
      {dirty ? (
        <p className="ta-generate-dirty ta-small ta-muted" data-testid="admin-mcp-dirty">
          有未保存的修改。
        </p>
      ) : null}

      <Dialog open={confirmDirectWrite} onClose={() => setConfirmDirectWrite(false)}>
        <DialogTitle>允许外部 AI 直接写回正式版本？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            开启后，外部 AI 可通过 create_version / adopt_draft 跳过草稿预览直接生成或采纳正式版本，误操作会立刻影响正式行程。确认仅在可信客户端中临时需要时开启。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmDirectWrite(false)}>取消</Button>
          <Button color="warning" data-testid="admin-mcp-direct-write-confirm" onClick={() => {
            setAllowDirectWrite(true);
            setConfirmDirectWrite(false);
          }}>
            确认开启
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}
