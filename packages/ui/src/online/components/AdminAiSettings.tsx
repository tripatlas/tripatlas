/**
 * 平台管理 · AI 配置（仅超级管理员可见，由 AdminPage 的 Tab 挂载）。
 *
 * 全局配置默认关闭；管理员只能替换或清除 Key，不能读取原 Key。
 * 所有保存 / 测试 / 清除动作由服务端写审计，但审计不包含 Key。
 */
import { useCallback, useEffect, useState, type InputHTMLAttributes } from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import { AI_PROTOCOL_LABELS, type AiProtocol } from '@tripatlas/core/ai';
import type { AiConnectionTestView, PlatformAiConfigView } from '../types/ai.js';
import { useOnlineServices } from '../services.js';
import {
  AiConfigFields,
  DEFAULT_AI_FORM_GENERATION,
  aiGenerationInputFromForm,
  validateAiGenerationForm,
  type AiFormValue,
} from './AiConfigFields.js';
import { formatDateTime } from '../lib/date.js';

const EMPTY_FORM: AiFormValue = {
  protocol: 'openai_chat',
  base_url: '',
  model: '',
  api_key: '',
  ...DEFAULT_AI_FORM_GENERATION,
};

/** 平台 AI 配置面板。 */
export function AdminAiSettings(): JSX.Element {
  const services = useOnlineServices();
  const [config, setConfig] = useState<PlatformAiConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<AiFormValue>(EMPTY_FORM);
  const [enabled, setEnabled] = useState(false);
  const [dailyLimit, setDailyLimit] = useState('10');
  const [maxConcurrency, setMaxConcurrency] = useState('1');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiConnectionTestView | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const applyConfig = useCallback((next: PlatformAiConfigView): void => {
    setConfig(next);
    setForm({
      protocol: next.protocol ?? 'openai_chat',
      base_url: next.base_url,
      model: next.model,
      api_key: '',
      reasoning_effort: next.reasoning_effort,
      max_tokens_mode: next.max_tokens_mode,
      max_tokens: next.max_tokens === null ? '' : String(next.max_tokens),
      timeout_mode: next.timeout_mode,
      timeout_seconds: next.timeout_seconds === null ? '' : String(next.timeout_seconds),
    });
    setEnabled(next.enabled);
    setDailyLimit(String(next.daily_limit));
    setMaxConcurrency(String(next.max_concurrency));
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      applyConfig(await services.admin.getAiConfig());
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [applyConfig]);

  useEffect(() => {
    void load();
  }, [load]);

  const updateForm = (patch: Partial<AiFormValue>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
    setNotice(null);
    setError(null);
  };

  const validate = (needKey: boolean): { daily: number; concurrency: number } | null => {
    if (!form.base_url.trim()) {
      setError('请填写 Base URL。');
      return null;
    }
    if (!form.model.trim()) {
      setError('请填写模型名称。');
      return null;
    }
    if (needKey && !form.api_key.trim()) {
      setError('请填写 API Key。');
      return null;
    }
    const generationError = validateAiGenerationForm(form);
    if (generationError) {
      setError(generationError);
      return null;
    }
    const daily = Number(dailyLimit);
    if (!Number.isInteger(daily) || daily < 1 || daily > 100) {
      setError('每人每日次数必须是 1–100 的整数。');
      return null;
    }
    const concurrency = Number(maxConcurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) {
      setError('每人并发上限必须是 1–5 的整数。');
      return null;
    }
    return { daily, concurrency };
  };

  const handleSave = async (): Promise<void> => {
    const limits = validate(!config?.has_key);
    if (!limits) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const saved = await services.admin.saveAiConfig({
        enabled,
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        model: form.model.trim(),
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(form),
        daily_limit: limits.daily,
        max_concurrency: limits.concurrency,
      });
      applyConfig(saved);
      setTestResult(null);
      setNotice(saved.enabled ? '已保存并启用平台全局 AI。' : '已保存；平台全局 AI 当前未启用。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    if (!form.base_url.trim() || !form.model.trim() || (!config?.has_key && !form.api_key.trim())) {
      setError(!config?.has_key && !form.api_key.trim() ? '请填写 API Key。' : '请先填写 Base URL 和模型。');
      return;
    }
    setBusy(true);
    setNotice(null);
    setError(null);
    setTestResult(null);
    try {
      const result = await services.admin.testAiConfig({
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        model: form.model.trim(),
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(form),
      });
      setTestResult(result);
      if (config?.has_key && !form.api_key.trim()) {
        try {
          const refreshed = await services.admin.getAiConfig();
          setConfig(refreshed);
        } catch {
          // 最近测试时间只是附加信息。
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await services.admin.removeAiConfig();
      setConfirmRemove(false);
      setTestResult(null);
      setNotice('已清除平台全局 AI 配置。');
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <Paper variant="outlined" sx={{ p: 2 }}>
        <div className="ta-skeleton" style={{ height: 180 }} />
      </Paper>
    );
  }

  if (loadError || !config) {
    return (
      <Paper variant="outlined" sx={{ p: 2 }}>
        <div className="ta-notice ta-notice--danger" data-testid="admin-ai-load-error">
          加载失败：{loadError ?? '未知错误'}
          <Button size="small" sx={{ ml: 1 }} onClick={() => void load()}>
            重试
          </Button>
        </div>
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="admin-ai-settings">
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <div style={{ fontWeight: 700 }}>平台全局 AI</div>
        <span className="ta-muted ta-small">
          向有编辑权限的登录用户提供平台内生成；Key 加密保存且只写不读，所有变更写审计
        </span>
      </div>
      <div className="ta-small" style={{ marginBottom: 12 }} data-testid="admin-ai-status">
        当前状态：{config.configured ? (config.enabled ? '已启用' : '已配置但未启用') : '未配置'}
        {config.configured && config.protocol ? ` · ${AI_PROTOCOL_LABELS[config.protocol as AiProtocol]}` : ''}
        {config.configured && config.model ? ` · ${config.model}` : ''}
        {config.configured && config.has_key ? ` · Key ${config.key_hint ?? '••••'}` : ''}
        {config.last_test.tested_at
          ? ` · 最近测试：${config.last_test.ok ? '通过' : `失败（${config.last_test.code ?? '未知原因'}）`}（${formatDateTime(config.last_test.tested_at)}）`
          : ''}
      </div>

      <FormControlLabel
        control={
          <Switch
            checked={enabled}
            onChange={(event) => {
              setEnabled(event.target.checked);
              setNotice(null);
              setError(null);
            }}
            disabled={busy}
            inputProps={{ 'data-testid': 'admin-ai-enabled' } as InputHTMLAttributes<HTMLInputElement>}
          />
        }
        label={enabled ? '启用（用户发起平台生成时可选）' : '关闭（不提供平台生成来源）'}
        sx={{ mb: 1 }}
      />

      <AiConfigFields
        value={form}
        onChange={updateForm}
        hasSavedKey={config.has_key}
        keyHint={config.key_hint}
        testIdPrefix="admin-ai"
        disabled={busy}
        onListModels={(input) => services.admin.listAiModels(input)}
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 12 }}>
        <TextField
          size="small"
          type="number"
          label="每人每日次数上限"
          value={dailyLimit}
          onChange={(event) => setDailyLimit(event.target.value)}
          disabled={busy}
          inputProps={{ min: 1, max: 100, 'data-testid': 'admin-ai-daily-limit' } as InputHTMLAttributes<HTMLInputElement>}
          sx={{ width: 190 }}
        />
        <TextField
          size="small"
          type="number"
          label="每人并发上限"
          value={maxConcurrency}
          onChange={(event) => setMaxConcurrency(event.target.value)}
          disabled={busy}
          inputProps={{ min: 1, max: 5, 'data-testid': 'admin-ai-max-concurrency' } as InputHTMLAttributes<HTMLInputElement>}
          sx={{ width: 170 }}
        />
      </div>

      <div className="ta-small ta-muted" style={{ marginTop: 10, lineHeight: 1.8 }}>
        平台 Key 只用于「平台内生成」，不会下发给用户浏览器；个人用户的 Key 管理员同样不可见。每个来源的单次生成互不回退，平台来源按人按天计数（UTC 日切分，提交即计入）。
      </div>

      {error ? (
        <div className="ta-notice ta-notice--danger" style={{ marginTop: 12 }} data-testid="admin-ai-error">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="ta-notice ta-notice--info" style={{ marginTop: 12 }} data-testid="admin-ai-notice">
          {notice}
        </div>
      ) : null}
      {testResult ? (
        <div
          className={testResult.ok ? 'ta-notice ta-notice--info' : 'ta-notice ta-notice--danger'}
          style={{ marginTop: 12 }}
          data-testid="admin-ai-test-result"
        >
          {testResult.ok
            ? `连接成功（${testResult.latency_ms} ms）`
            : `连接失败：${testResult.message}${testResult.code ? `（${testResult.code}）` : ''}`}
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 }}>
        <Button variant="contained" onClick={() => void handleSave()} disabled={busy} data-testid="admin-ai-save">
          {busy ? '处理中…' : '保存配置'}
        </Button>
        <Button variant="outlined" onClick={() => void handleTest()} disabled={busy} data-testid="admin-ai-test">
          测试连接
        </Button>
        {config.configured ? (
          <Button
            variant="text"
            color="error"
            onClick={() => setConfirmRemove(true)}
            disabled={busy}
            data-testid="admin-ai-remove"
          >
            清除配置
          </Button>
        ) : null}
      </div>

      <Dialog open={confirmRemove} onClose={() => setConfirmRemove(false)}>
        <DialogTitle>清除平台全局 AI 配置？</DialogTitle>
        <DialogContent>
          <DialogContentText>清除后平台全局 AI 会立即关闭，所有用户的平台生成来源都不可用。</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmRemove(false)} disabled={busy}>
            取消
          </Button>
          <Button color="error" onClick={() => void handleRemove()} disabled={busy} data-testid="admin-ai-remove-confirm">
            确认清除
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}

export default AdminAiSettings;
