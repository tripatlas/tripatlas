/**
 * 个人管理页。
 *
 * 当前包含账号信息与个人 AI 配置：Key 只写不读，保存后只显示末四位；
 * 「测试连接」只验证鉴权 / 模型 / 网络，不携带任何行程数据。
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Paper from '@mui/material/Paper';
import { AI_PROTOCOL_LABELS, type AiProtocol } from '@tripatlas/core/ai';
import { AiConfigFields, DEFAULT_AI_FORM_GENERATION, aiGenerationInputFromForm, validateAiGenerationForm, type AiFormValue } from '../components/AiConfigFields.js';
import { McpAccessCard } from '../components/McpAccessCard.js';
import { AppUpdateCard } from '../components/AppUpdateCard.js';
import { ClientDownloadCard } from '../components/ClientDownloadCard.js';
import { SyncPanel } from './SyncPanel.js';
import { useSession } from '../session.js';
import { useOnlineServices } from '../services.js';
import type { OnlineAccountDeletionStatus } from '../services.js';
import type { AiConnectionTestView, UserAiConfigView } from '../types/ai.js';
import { formatDateTime } from '../lib/date.js';

const EMPTY_FORM: AiFormValue = {
  protocol: 'openai_chat',
  base_url: '',
  model: '',
  api_key: '',
  ...DEFAULT_AI_FORM_GENERATION,
};

/** 把已保存配置转成表单值（Key 永远不回填）。 */
function formFromView(view: UserAiConfigView): AiFormValue {
  return {
    protocol: view.protocol ?? 'openai_chat',
    base_url: view.base_url,
    model: view.model,
    api_key: '',
    reasoning_effort: view.reasoning_effort,
    max_tokens_mode: view.max_tokens_mode,
    max_tokens: view.max_tokens === null ? '' : String(view.max_tokens),
    timeout_mode: view.timeout_mode,
    timeout_seconds: view.timeout_seconds === null ? '' : String(view.timeout_seconds),
  };
}

/** 个人管理页。 */
export function AccountPage(): JSX.Element {
  const { session } = useSession();
  const services = useOnlineServices();
  const [config, setConfig] = useState<UserAiConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<AiFormValue>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiConnectionTestView | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [deletionStatus, setDeletionStatus] = useState<OnlineAccountDeletionStatus | null>(null);
  const [deletionLoading, setDeletionLoading] = useState(false);
  const [deletionLoadError, setDeletionLoadError] = useState<string | null>(null);
  const [deletionSaving, setDeletionSaving] = useState(false);
  const [deletionError, setDeletionError] = useState<string | null>(null);
  const [deletionNotice, setDeletionNotice] = useState<string | null>(null);
  const [confirmDeletion, setConfirmDeletion] = useState(false);
  const [confirmCancelDeletion, setConfirmCancelDeletion] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await services.ai.getMyAiConfig();
      setConfig(next);
      setForm(formFromView(next));
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [services]);

  const loadDeletionStatus = useCallback(async (): Promise<void> => {
    if (!services.account) return;
    setDeletionLoading(true);
    setDeletionLoadError(null);
    try {
      setDeletionStatus(await services.account.getStatus());
    } catch (cause) {
      setDeletionLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeletionLoading(false);
    }
  }, [services]);

  useEffect(() => {
    void loadDeletionStatus();
  }, [loadDeletionStatus]);

  const handleRequestDeletion = async (): Promise<void> => {
    if (!services.account) return;
    setDeletionSaving(true);
    setDeletionError(null);
    setDeletionNotice(null);
    try {
      const next = await services.account.request();
      setDeletionStatus(next);
      setConfirmDeletion(false);
      setDeletionNotice('已提交注销申请，冷静期内可随时撤销。');
    } catch (cause) {
      setDeletionError(cause instanceof Error ? cause.message : String(cause));
      setConfirmDeletion(false);
      try {
        setDeletionStatus(await services.account.getStatus());
      } catch {
        // 刷新阻塞项失败不影响展示本次错误。
      }
    } finally {
      setDeletionSaving(false);
    }
  };

  const handleCancelDeletion = async (): Promise<void> => {
    if (!services.account) return;
    setDeletionSaving(true);
    setDeletionError(null);
    setDeletionNotice(null);
    try {
      const next = await services.account.cancel();
      setDeletionStatus(next);
      setConfirmCancelDeletion(false);
      setDeletionNotice('已撤销注销申请，账号保持正常可用。');
    } catch (cause) {
      setDeletionError(cause instanceof Error ? cause.message : String(cause));
      setConfirmCancelDeletion(false);
    } finally {
      setDeletionSaving(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  const updateForm = (patch: Partial<AiFormValue>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
    setNotice(null);
    setError(null);
  };

  /** 提交给接口的公共校验。 */
  const validateForm = (needKey: boolean): string | null => {
    if (!form.base_url.trim()) return '请填写 Base URL。';
    if (!form.model.trim()) return '请填写模型名称。';
    if (needKey && !form.api_key.trim()) return '请填写 API Key。';
    const generationError = validateAiGenerationForm(form);
    if (generationError) return generationError;
    return null;
  };

  const handleSave = async (): Promise<void> => {
    const hasSavedKey = Boolean(config?.has_key);
    const validation = validateForm(!hasSavedKey);
    if (validation) {
      setError(validation);
      return;
    }
    setSaving(true);
    setNotice(null);
    setError(null);
    try {
      const body = {
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        model: form.model.trim(),
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(form),
      };
      const saved = await services.ai.saveMyAiConfig(body);
      setConfig(saved);
      setForm(formFromView(saved));
      setTestResult(null);
      setNotice('已保存。个人 AI 配置只会用于你自己发起的平台内生成。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    const hasSavedKey = Boolean(config?.has_key);
    const validation = validateForm(!hasSavedKey);
    if (validation) {
      setError(validation);
      return;
    }
    setTesting(true);
    setNotice(null);
    setError(null);
    setTestResult(null);
    try {
      const result = await services.ai.testMyAiConfig({
        protocol: form.protocol,
        base_url: form.base_url.trim(),
        model: form.model.trim(),
        ...(form.api_key.trim() ? { api_key: form.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(form),
      });
      setTestResult(result);
      // 用已保存配置测试时，服务端会刷新最近测试时间；同步一下展示。
      if (config?.has_key && !form.api_key.trim()) {
        try {
          setConfig(await services.ai.getMyAiConfig());
        } catch {
          // 最近测试时间只是附加信息，刷新失败不影响本次测试结论。
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTesting(false);
    }
  };

  const handleRemove = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await services.ai.removeMyAiConfig();
      setConfig({
        configured: false,
        protocol: null,
        base_url: '',
        model: '',
        has_key: false,
        key_hint: null,
        last_test: { ok: null, code: null, tested_at: null },
        reasoning_effort: 'provider_default',
        max_tokens_mode: 'auto',
        max_tokens: null,
        timeout_mode: 'auto',
        timeout_seconds: null,
      });
      setForm(EMPTY_FORM);
      setTestResult(null);
      setConfirmRemove(false);
      setNotice('已清除个人 AI 配置。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const user = session?.user;
  const savedAiSnapshot = config
    ? JSON.stringify({
        protocol: config.protocol ?? 'openai_chat',
        base_url: config.base_url.trim(),
        model: config.model.trim(),
        reasoning_effort: config.reasoning_effort,
        max_tokens_mode: config.max_tokens_mode,
        max_tokens: config.max_tokens_mode === 'custom' && config.max_tokens !== null ? String(config.max_tokens) : '',
        timeout_mode: config.timeout_mode,
        timeout_seconds: config.timeout_mode === 'custom' && config.timeout_seconds !== null ? String(config.timeout_seconds) : '',
      })
    : '';
  const formAiSnapshot = JSON.stringify({
    protocol: form.protocol,
    base_url: form.base_url.trim(),
    model: form.model.trim(),
    reasoning_effort: form.reasoning_effort,
    max_tokens_mode: form.max_tokens_mode,
    max_tokens: form.max_tokens_mode === 'custom' ? form.max_tokens : '',
    timeout_mode: form.timeout_mode,
    timeout_seconds: form.timeout_mode === 'custom' ? form.timeout_seconds : '',
  });
  const aiDirty = Boolean(config) && (form.api_key.trim() !== '' || formAiSnapshot !== savedAiSnapshot);

  return (
    <div style={{ maxWidth: 860, margin: '0 auto' }} data-testid="account-page">
      <h1 style={{ margin: '0 0 14px', fontSize: 20 }}>个人管理</h1>

      {user ? (
        <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>账号信息</div>
          <div className="ta-small" data-testid="account-identity">
            昵称：{user.display_name} · 邮箱：{user.email ?? '未填写'}
            {user.platform_role === 'super_admin' ? ' · 平台超级管理员' : ''}
          </div>
        </Paper>
      ) : null}

      <Paper variant="outlined" className="ta-generate-block" sx={{ mb: 2 }} data-testid="my-ai-card">
        <div className="ta-generate-block__head">
          <div>
            <div className="ta-generate-block__title">我的 AI 服务</div>
            <p className="ta-generate-block__hint">
              供平台内 AI 生成使用；Key 加密保存，页面与接口都不会回传明文。
            </p>
          </div>
        </div>

        {loading ? (
          <div className="ta-skeleton" style={{ height: 140, marginTop: 12 }} />
        ) : loadError ? (
          <div className="ta-notice ta-notice--danger ta-notice--stack" style={{ marginTop: 12 }} data-testid="my-ai-load-error">
            <div className="ta-notice__body">读取失败：{loadError}</div>
            <div className="ta-notice__actions">
              <Button
                size="small"
                variant="outlined"
                onClick={() => void load()}
                data-testid="my-ai-reload"
              >
                重试读取
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="ta-meta-chips" data-testid="my-ai-status">
              {config?.configured ? (
                <>
                  <span className="ta-meta-chip ta-meta-chip--ok">当前已配置</span>
                  {config.protocol ? (
                    <span className="ta-meta-chip">{AI_PROTOCOL_LABELS[config.protocol as AiProtocol]}</span>
                  ) : null}
                  <span className="ta-meta-chip">{config.model}</span>
                  <span className="ta-meta-chip">Key {config.key_hint ?? '••••'}</span>
                </>
              ) : (
                <span className="ta-meta-chip">尚未配置个人 AI 服务</span>
              )}
              {config?.last_test.tested_at ? (
                <span className={config.last_test.ok ? 'ta-meta-chip ta-meta-chip--ok' : 'ta-meta-chip ta-meta-chip--warn'}>
                  最近测试：{config.last_test.ok ? '通过' : `失败（${config.last_test.code ?? '未知原因'}）`}（{formatDateTime(config.last_test.tested_at)}）
                </span>
              ) : null}
            </div>

            <AiConfigFields
              value={form}
              onChange={updateForm}
              hasSavedKey={Boolean(config?.has_key)}
              keyHint={config?.key_hint ?? null}
              testIdPrefix="my-ai"
              disabled={saving || testing}
              onListModels={(input) => services.ai.listMyAiModels(input)}
            />

            <div style={{ marginTop: 14, fontSize: 12.5, lineHeight: 1.8 }} className="ta-muted">
              只支持公网 HTTPS 地址。生成时仅发送计划资料（名称、出发地、目的地、日期 / 天数、人数、预算区间、偏好、备注）与你的补充要求，不发送账单、结算或成员账号信息。
              {config?.configured ? (
                <>
                  {' '}
                  保存后可从 <Link to="/templates?mode=platform">模板生成 → 平台内生成</Link> 发起。
                </>
              ) : null}
            </div>

            {error ? (
              <div className="ta-notice ta-notice--danger" style={{ marginTop: 12 }} data-testid="my-ai-error">
                {error}
              </div>
            ) : null}
            {notice ? (
              <div className="ta-notice ta-notice--info" style={{ marginTop: 12 }} data-testid="my-ai-notice">
                {notice}
              </div>
            ) : null}
            {testResult ? (
              <div
                className={testResult.ok ? 'ta-notice ta-notice--info' : 'ta-notice ta-notice--danger'}
                style={{ marginTop: 12 }}
                data-testid="my-ai-test-result"
              >
                {testResult.ok
                  ? `连接成功（${testResult.latency_ms} ms）`
                  : `连接失败：${testResult.message}${testResult.code ? `（${testResult.code}）` : ''}`}
              </div>
            ) : null}

            <div className="ta-generate-actions">
              <Button
                variant="contained"
                onClick={() => void handleSave()}
                disabled={saving || testing}
                data-testid="my-ai-save"
              >
                {saving ? '保存中…' : '保存配置'}
              </Button>
              <Button
                variant="outlined"
                onClick={() => void handleTest()}
                disabled={saving || testing}
                data-testid="my-ai-test"
              >
                {testing ? '测试中…' : '测试连接'}
              </Button>
              {config?.configured ? (
                <Button
                  variant="text"
                  color="error"
                  onClick={() => setConfirmRemove(true)}
                  disabled={saving || testing}
                  data-testid="my-ai-remove"
                >
                  清除配置
                </Button>
              ) : null}
            </div>
            {aiDirty ? (
              <p className="ta-generate-dirty ta-small ta-muted" data-testid="my-ai-dirty">
                有未保存的修改。
              </p>
            ) : null}
          </>
        )}
      </Paper>

      <McpAccessCard />

      {services.sync ? (
        <div style={{ marginTop: 16 }} data-testid="account-sync-section">
          <SyncPanel sync={services.sync} />
        </div>
      ) : null}

      {services.workspace || services.data ? (
        <Paper variant="outlined" sx={{ p: 2, mt: 2 }} data-testid="account-settings-entry">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 180 }}>
              <div style={{ fontWeight: 700, marginBottom: 4 }}>本机空间与备份</div>
              <div className="ta-small ta-muted">管理仅保存在这台设备上的本地空间、工作区名称与备份恢复。</div>
            </div>
            <Button
              component={Link}
              to="/settings"
              variant="outlined"
              size="small"
              data-testid="account-settings-link"
            >
              管理本机数据
            </Button>
          </div>
        </Paper>
      ) : null}

      <div style={{ marginTop: 16 }}>
        <AppUpdateCard />
        <ClientDownloadCard />
      </div>

      {services.account ? (
        <Paper variant="outlined" sx={{ p: 2, mb: 2 }} data-testid="account-deletion-card">
          <div style={{ fontWeight: 700, marginBottom: 8 }}>账号注销</div>
          {deletionLoading && !deletionStatus ? (
            <div className="ta-skeleton" style={{ height: 48 }} />
          ) : deletionLoadError ? (
            <div className="ta-notice ta-notice--danger" data-testid="account-deletion-load-error">
              <div className="ta-notice__body">读取注销状态失败：{deletionLoadError}</div>
              <div className="ta-notice__actions">
                <Button size="small" variant="outlined" onClick={() => void loadDeletionStatus()}>
                  重试读取
                </Button>
              </div>
            </div>
          ) : deletionStatus ? (
            <>
              <div className="ta-small" style={{ marginBottom: 8 }} data-testid="account-deletion-status">
                {deletionStatus.status === 'pending'
                  ? `已申请注销 · 预计 ${deletionStatus.scheduled_at ? formatDateTime(deletionStatus.scheduled_at) : '到期日待定'} 正式注销（${deletionStatus.cooling_off_days} 天冷静期，期间可撤销）`
                  : `未申请注销（冷静期 ${deletionStatus.cooling_off_days} 天）`}
              </div>
              {deletionStatus.blockers.length > 0 ? (
                <div
                  className="ta-notice ta-notice--danger"
                  style={{ marginBottom: 10 }}
                  data-testid="account-deletion-blockers"
                >
                  <div className="ta-notice__body">
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>暂不满足注销条件：</div>
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {deletionStatus.blockers.map((blocker, index) => (
                        <li key={`${blocker.code}-${index}`}>
                          {blocker.message}
                          {blocker.plans && blocker.plans.length > 0 ? (
                            <span className="ta-muted">
                              （{blocker.plans.slice(0, 5).map((plan) => plan.name).join('、')}
                              {blocker.plans.length > 5 ? '…' : ''}）
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}
              <div className="ta-small ta-muted" style={{ marginBottom: 12 }}>
                注销申请有冷静期，到期后系统会吊销登录态与设备凭证、解除协作账号链接并匿名化账号信息；个人 AI 配置等个人数据会同时清除。
              </div>
              {deletionError ? (
                <div
                  className="ta-notice ta-notice--danger"
                  style={{ marginBottom: 10 }}
                  data-testid="account-deletion-error"
                >
                  {deletionError}
                </div>
              ) : null}
              {deletionNotice ? (
                <div
                  className="ta-notice ta-notice--info"
                  style={{ marginBottom: 10 }}
                  data-testid="account-deletion-notice"
                >
                  {deletionNotice}
                </div>
              ) : null}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {deletionStatus.status === 'pending' ? (
                  <Button
                    variant="outlined"
                    onClick={() => setConfirmCancelDeletion(true)}
                    disabled={deletionSaving}
                    data-testid="account-deletion-cancel"
                  >
                    撤销注销申请
                  </Button>
                ) : (
                  <Button
                    variant="outlined"
                    color="error"
                    onClick={() => {
                      setDeletionError(null);
                      setConfirmDeletion(true);
                    }}
                    disabled={deletionSaving || deletionStatus.blockers.length > 0}
                    data-testid="account-deletion-request"
                  >
                    申请注销账号
                  </Button>
                )}
              </div>
            </>
          ) : null}
        </Paper>
      ) : null}

      <Dialog open={confirmDeletion} onClose={() => setConfirmDeletion(false)}>
        <DialogTitle>确认申请注销账号？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            提交后进入 {deletionStatus?.cooling_off_days ?? 7} 天冷静期，期间可随时撤销申请；
            到期后账号会被匿名化并无法恢复，所有登录态、设备凭证与协作账号链接都会被清除。
            请确认名下计划已转移或彻底删除。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmDeletion(false)} disabled={deletionSaving}>
            取消
          </Button>
          <Button
            color="error"
            onClick={() => void handleRequestDeletion()}
            disabled={deletionSaving}
            data-testid="account-deletion-confirm"
          >
            确认申请注销
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={confirmCancelDeletion} onClose={() => setConfirmCancelDeletion(false)}>
        <DialogTitle>撤销注销申请？</DialogTitle>
        <DialogContent>
          <DialogContentText>撤销后账号保持正常可用，之后仍可重新提交注销申请。</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmCancelDeletion(false)} disabled={deletionSaving}>
            保留申请
          </Button>
          <Button
            onClick={() => void handleCancelDeletion()}
            disabled={deletionSaving}
            data-testid="account-deletion-cancel-confirm"
          >
            确认撤销
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={confirmRemove} onClose={() => setConfirmRemove(false)}>
        <DialogTitle>清除个人 AI 配置？</DialogTitle>
        <DialogContent>
          <DialogContentText>清除后需要重新填写 API Key 才能再次使用个人 AI 生成。</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmRemove(false)} disabled={saving}>
            取消
          </Button>
          <Button color="error" onClick={() => void handleRemove()} disabled={saving} data-testid="my-ai-remove-confirm">
            确认清除
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default AccountPage;
