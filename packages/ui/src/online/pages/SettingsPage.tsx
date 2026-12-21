/**
 * 本地设置页：本地空间/工作区、备份恢复，以及本地模式下完整的 AI / 更新 / 同步设置。
 * 账号模式下仅保留本机空间与备份，个人 AI 与同步统一在个人管理页，避免重复配置。
 */
import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { AI_PROTOCOL_LABELS, type AiProtocol } from '@tripatlas/core/ai';
import type { WorkspaceSpaceView } from '@tripatlas/core/contracts/services';
import type { WorkspaceInfo } from '@tripatlas/core';
import {
  AiConfigFields,
  DEFAULT_AI_FORM_GENERATION,
  aiGenerationInputFromForm,
  validateAiGenerationForm,
  type AiFormValue,
} from '../components/AiConfigFields.js';
import { AppUpdateCard } from '../components/AppUpdateCard.js';
import { useOnlineServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import type { AiConnectionTestView, UserAiConfigView } from '../types/ai.js';
import { downloadText } from '../lib/clipboard.js';
import { getHostPort, pickHostFiles } from '../host.js';
import { formatDateTime } from '../lib/date.js';
import { SyncPanel } from './SyncPanel.js';

const EMPTY_AI_FORM: AiFormValue = {
  protocol: 'openai_chat',
  base_url: '',
  model: '',
  api_key: '',
  ...DEFAULT_AI_FORM_GENERATION,
};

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

/** 本地设置页。 */
export function SettingsPage(): JSX.Element {
  const services = useOnlineServices();
  const workspaceAdmin = services.workspace;
  const dataAdmin = services.data;
  const sync = services.sync;
  const accountsEnabled = useAppFeature('accounts');
  // 账号模式下更新入口在个人管理页；仅账号能力缺失（本地模式）时在设置页展示，避免重复。
  const showAppUpdate = useAppFeature('appUpdate') && !accountsEnabled;

  // 工作空间
  const [info, setInfo] = useState<WorkspaceInfo | null>(null);
  const [name, setName] = useState('');
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  // 多本地空间
  const [spaces, setSpaces] = useState<WorkspaceSpaceView[]>([]);
  const [newSpaceName, setNewSpaceName] = useState('');
  const [spacesBusy, setSpacesBusy] = useState(false);
  const [spacesNotice, setSpacesNotice] = useState<string | null>(null);
  const [spacesError, setSpacesError] = useState<string | null>(null);
  const [deleteSpaceId, setDeleteSpaceId] = useState<string | null>(null);

  // 个人 AI
  const [aiConfig, setAiConfig] = useState<UserAiConfigView | null>(null);
  const [aiForm, setAiForm] = useState<AiFormValue>(EMPTY_AI_FORM);
  const [aiLoading, setAiLoading] = useState(true);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNotice, setAiNotice] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiTestResult, setAiTestResult] = useState<AiConnectionTestView | null>(null);
  const [removeAiOpen, setRemoveAiOpen] = useState(false);

  // 本地备份/恢复
  const [dataBusy, setDataBusy] = useState(false);
  const [dataNotice, setDataNotice] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);

  const loadWorkspace = useCallback(async (): Promise<void> => {
    if (!workspaceAdmin) return;
    try {
      const next = await workspaceAdmin.info();
      setInfo(next);
      setName(next.name);
    } catch (cause) {
      setWorkspaceError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [workspaceAdmin]);

  const loadSpaces = useCallback(async (): Promise<void> => {
    if (!workspaceAdmin?.listSpaces) return;
    try {
      setSpaces(await workspaceAdmin.listSpaces());
    } catch (cause) {
      setSpacesError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [workspaceAdmin]);

  const loadAi = useCallback(async (): Promise<void> => {
    setAiLoading(true);
    setAiError(null);
    try {
      const next = await services.ai.getMyAiConfig();
      setAiConfig(next);
      setAiForm(formFromView(next));
    } catch (cause) {
      setAiError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAiLoading(false);
    }
  }, [services]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    void loadSpaces();
  }, [loadSpaces]);

  useEffect(() => {
    if (accountsEnabled) {
      setAiLoading(false);
      return;
    }
    void loadAi();
  }, [accountsEnabled, loadAi]);

  const handleCreateSpace = async (): Promise<void> => {
    if (!workspaceAdmin?.createSpace) return;
    const trimmed = newSpaceName.trim();
    if (!trimmed) return;
    setSpacesBusy(true);
    setSpacesError(null);
    setSpacesNotice(null);
    try {
      const created = await workspaceAdmin.createSpace(trimmed);
      setNewSpaceName('');
      setSpaces(await workspaceAdmin.listSpaces?.() ?? []);
      setSpacesNotice(`已创建本地空间「${created.name}」，切换到该空间后开始独立使用。`);
    } catch (cause) {
      setSpacesError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSpacesBusy(false);
    }
  };

  const handleSwitchSpace = async (spaceId: string): Promise<void> => {
    if (!workspaceAdmin?.switchSpace) return;
    setSpacesBusy(true);
    setSpacesError(null);
    setSpacesNotice(null);
    try {
      await workspaceAdmin.switchSpace(spaceId);
      setSpacesNotice('已切换本地空间，正在重新加载…');
      getHostPort().reloadApp?.();
    } catch (cause) {
      setSpacesError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSpacesBusy(false);
    }
  };

  const handleDeleteSpace = async (): Promise<void> => {
    if (!workspaceAdmin?.deleteSpace || !deleteSpaceId) return;
    setSpacesBusy(true);
    setSpacesError(null);
    setSpacesNotice(null);
    try {
      await workspaceAdmin.deleteSpace(deleteSpaceId);
      setDeleteSpaceId(null);
      setSpaces(await workspaceAdmin.listSpaces?.() ?? []);
      setSpacesNotice('本地空间已删除。');
    } catch (cause) {
      setSpacesError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSpacesBusy(false);
    }
  };

  const handleRename = async (): Promise<void> => {
    if (!workspaceAdmin) return;
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      const updated = await workspaceAdmin.rename(name.trim());
      setInfo(updated);
      setName(updated.name);
      setWorkspaceNotice('空间名称已保存。');
    } catch (cause) {
      setWorkspaceError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorkspaceBusy(false);
    }
  };

  const validateAi = (needKey: boolean): string | null => {
    if (!aiForm.base_url.trim()) return '请填写 Base URL';
    if (!aiForm.model.trim()) return '请填写模型名称';
    if (needKey && !aiForm.api_key.trim()) return '请填写 API Key';
    const generationError = validateAiGenerationForm(aiForm);
    if (generationError) return generationError;
    return null;
  };

  const handleSaveAi = async (): Promise<void> => {
    const validation = validateAi(!aiConfig?.has_key);
    if (validation) {
      setAiError(validation);
      return;
    }
    setAiBusy(true);
    setAiNotice(null);
    setAiError(null);
    try {
      const saved = await services.ai.saveMyAiConfig({
        protocol: aiForm.protocol,
        base_url: aiForm.base_url.trim(),
        model: aiForm.model.trim(),
        ...(aiForm.api_key.trim() ? { api_key: aiForm.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(aiForm),
      });
      setAiConfig(saved);
      setAiForm(formFromView(saved));
      setAiTestResult(null);
      setAiNotice('已保存个人 AI 配置。');
    } catch (cause) {
      setAiError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAiBusy(false);
    }
  };

  const handleTestAi = async (): Promise<void> => {
    const validation = validateAi(!aiConfig?.has_key);
    if (validation) {
      setAiError(validation);
      return;
    }
    setAiBusy(true);
    setAiNotice(null);
    setAiError(null);
    setAiTestResult(null);
    try {
      const result = await services.ai.testMyAiConfig({
        protocol: aiForm.protocol,
        base_url: aiForm.base_url.trim(),
        model: aiForm.model.trim(),
        ...(aiForm.api_key.trim() ? { api_key: aiForm.api_key.trim() } : {}),
        ...aiGenerationInputFromForm(aiForm),
      });
      setAiTestResult(result);
      try {
        setAiConfig(await services.ai.getMyAiConfig());
      } catch {
        // 附加信息刷新失败不影响测试结果
      }
    } catch (cause) {
      setAiError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAiBusy(false);
    }
  };

  const handleRemoveAi = async (): Promise<void> => {
    setAiBusy(true);
    setAiError(null);
    setAiNotice(null);
    try {
      await services.ai.removeMyAiConfig();
      setAiConfig({
        configured: false,
        protocol: null,
        base_url: '',
        model: '',
        has_key: false,
        key_hint: null,
        reasoning_effort: 'provider_default',
        max_tokens_mode: 'auto',
        max_tokens: null,
        timeout_mode: 'auto',
        timeout_seconds: null,
        last_test: { ok: null, code: null, tested_at: null },
      });
      setAiForm(EMPTY_AI_FORM);
      setAiTestResult(null);
      setRemoveAiOpen(false);
      setAiNotice('已清除个人 AI 配置。');
    } catch (cause) {
      setAiError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAiBusy(false);
    }
  };

  const savedAiSnapshot = aiConfig
    ? JSON.stringify({
        protocol: aiConfig.protocol ?? 'openai_chat',
        base_url: aiConfig.base_url.trim(),
        model: aiConfig.model.trim(),
        reasoning_effort: aiConfig.reasoning_effort,
        max_tokens_mode: aiConfig.max_tokens_mode,
        max_tokens: aiConfig.max_tokens_mode === 'custom' && aiConfig.max_tokens !== null ? String(aiConfig.max_tokens) : '',
        timeout_mode: aiConfig.timeout_mode,
        timeout_seconds: aiConfig.timeout_mode === 'custom' && aiConfig.timeout_seconds !== null ? String(aiConfig.timeout_seconds) : '',
      })
    : '';
  const aiFormSnapshot = JSON.stringify({
    protocol: aiForm.protocol,
    base_url: aiForm.base_url.trim(),
    model: aiForm.model.trim(),
    reasoning_effort: aiForm.reasoning_effort,
    max_tokens_mode: aiForm.max_tokens_mode,
    max_tokens: aiForm.max_tokens_mode === 'custom' ? aiForm.max_tokens : '',
    timeout_mode: aiForm.timeout_mode,
    timeout_seconds: aiForm.timeout_mode === 'custom' ? aiForm.timeout_seconds : '',
  });
  const aiDirty = Boolean(aiConfig) && (aiForm.api_key.trim() !== '' || aiFormSnapshot !== savedAiSnapshot);

  const handleExportBackup = async (): Promise<void> => {
    if (!dataAdmin) return;
    setDataBusy(true);
    setDataError(null);
    setDataNotice(null);
    try {
      const file = await dataAdmin.exportBackup();
      await downloadText(file.filename, file.json, 'application/json;charset=utf-8');
      setDataNotice(`已导出备份：${file.filename}`);
    } catch (cause) {
      setDataError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDataBusy(false);
    }
  };

  const handleRestoreFile = async (file: File | undefined): Promise<void> => {
    if (!dataAdmin || !file) return;
    setDataBusy(true);
    setDataError(null);
    setDataNotice(null);
    try {
      const text = await file.text();
      const result = await dataAdmin.restoreBackup(text);
      setDataNotice(`恢复完成：${result.plans} 个计划、${result.expenses} 条账单、${result.versions} 个版本。正在重新加载…`);
      getHostPort().reloadApp?.();
    } catch (cause) {
      setDataError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDataBusy(false);
    }
  };

  const chooseRestoreFile = async (): Promise<void> => {
    try {
      const files = await pickHostFiles({ accept: 'application/json,.json', multiple: false });
      await handleRestoreFile(files[0]);
    } catch (cause) {
      setDataError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleClearAll = async (): Promise<void> => {
    if (!dataAdmin) return;
    setDataBusy(true);
    setDataError(null);
    setDataNotice(null);
    try {
      await dataAdmin.clearAllData();
      setClearOpen(false);
      setDataNotice('已清空本地数据，正在重新加载…');
      getHostPort().reloadApp?.();
    } catch (cause) {
      setDataError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDataBusy(false);
    }
  };

  return (
    <Box sx={{ maxWidth: 860, mx: 'auto', width: '100%', px: { xs: 2, md: 3 }, py: 3 }} data-testid="settings-page">
      <Stack spacing={2}>
        <div>
          <Typography variant="h5" component="h1" sx={{ fontWeight: 700 }}>
            {accountsEnabled ? '本机空间与备份' : '设置'}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {accountsEnabled
              ? '仅管理保存在这台设备上的本地空间、工作区名称与备份恢复。'
              : '本地空间设置只保存在这台设备；备份可随时导出与恢复。'}
          </Typography>
        </div>

        {workspaceAdmin ? (
          <Paper variant="outlined" sx={{ p: 2 }} data-testid="workspace-settings-card">
            <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 1 }}>
              工作空间
            </Typography>
            {info ? (
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                空间 ID：{info.id} · 创建于 {formatDateTime(info.createdAt)}
              </Typography>
            ) : null}
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <TextField
                size="small"
                fullWidth
                label="空间名称"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={workspaceBusy}
                inputProps={{ 'data-testid': 'workspace-name-input', maxLength: 40 }}
              />
              <Button
                variant="contained"
                onClick={() => void handleRename()}
                disabled={workspaceBusy || name.trim().length === 0}
                data-testid="workspace-rename-submit"
              >
                保存名称
              </Button>
            </Stack>
            {workspaceError ? <Alert severity="error" sx={{ mt: 1 }}>{workspaceError}</Alert> : null}
            {workspaceNotice ? <Alert severity="success" sx={{ mt: 1 }}>{workspaceNotice}</Alert> : null}
          </Paper>
        ) : null}

        {workspaceAdmin?.listSpaces ? (
          <Paper variant="outlined" sx={{ p: 2 }} data-testid="workspace-spaces-card">
            <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
              本地空间
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
              每个空间拥有独立的 SQLite 数据库、附件目录、备份与同步凭证命名空间；同一设备上同一账号同一时刻只允许一个空间处于绑定态。
            </Typography>
            <Stack spacing={1} sx={{ mb: 1.5 }}>
              {spaces.map((space) => (
                <Box
                  key={space.id}
                  data-testid={`space-row-${space.id}`}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 1,
                    flexWrap: 'wrap',
                    border: '1px solid var(--line)',
                    borderRadius: 1,
                    p: 1,
                  }}
                >
                  <Box>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>
                      {space.name}
                      {space.active ? '（当前）' : ''}
                      {space.bound ? ' · 已绑定账号' : ''}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      空间 ID：{space.id}
                    </Typography>
                  </Box>
                  <Stack direction="row" spacing={1}>
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() => void handleSwitchSpace(space.id)}
                      disabled={spacesBusy || space.active}
                      data-testid={`space-switch-${space.id}`}
                    >
                      切换
                    </Button>
                    <Button
                      size="small"
                      variant="text"
                      color="error"
                      onClick={() => setDeleteSpaceId(space.id)}
                      disabled={spacesBusy || space.active || space.bound}
                      data-testid={`space-delete-${space.id}`}
                    >
                      删除
                    </Button>
                  </Stack>
                </Box>
              ))}
            </Stack>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <TextField
                size="small"
                fullWidth
                label="新空间名称"
                value={newSpaceName}
                onChange={(event) => setNewSpaceName(event.target.value)}
                disabled={spacesBusy}
                inputProps={{ 'data-testid': 'new-space-name-input', maxLength: 40 }}
              />
              <Button
                variant="contained"
                onClick={() => void handleCreateSpace()}
                disabled={spacesBusy || newSpaceName.trim().length === 0}
                data-testid="space-create-submit"
              >
                新建空间
              </Button>
            </Stack>
            {spacesError ? <Alert severity="error" sx={{ mt: 1 }} data-testid="spaces-error">{spacesError}</Alert> : null}
            {spacesNotice ? <Alert severity="success" sx={{ mt: 1 }} data-testid="spaces-notice">{spacesNotice}</Alert> : null}
            <Dialog open={Boolean(deleteSpaceId)} onClose={() => setDeleteSpaceId(null)} data-testid="space-delete-dialog">
              <DialogTitle>删除本地空间</DialogTitle>
              <DialogContent>
                <DialogContentText>
                  将删除该空间的本地数据库与附件，且不可恢复。正在使用的空间或已绑定同步账号的空间不能删除。
                </DialogContentText>
              </DialogContent>
              <DialogActions>
                <Button onClick={() => setDeleteSpaceId(null)}>取消</Button>
                <Button color="error" variant="contained" onClick={() => void handleDeleteSpace()} data-testid="space-delete-confirm">
                  确认删除
                </Button>
              </DialogActions>
            </Dialog>
          </Paper>
        ) : null}

        {dataAdmin ? (
          <Paper variant="outlined" sx={{ p: 2 }} data-testid="backup-settings-card">
            <Typography variant="subtitle1" sx={{ fontWeight: 700, mb: 0.5 }}>
              备份与恢复
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
              导出包含计划、行程、账单、成员与附件内容的完整备份 JSON；恢复会替换当前本机数据。
            </Typography>
            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
              <Button variant="contained" onClick={() => void handleExportBackup()} disabled={dataBusy} data-testid="backup-export">
                导出备份
              </Button>
              <Button variant="outlined" onClick={() => void chooseRestoreFile()} disabled={dataBusy} data-testid="backup-restore">
                选择备份恢复
              </Button>
              <Button variant="text" color="error" onClick={() => setClearOpen(true)} disabled={dataBusy} data-testid="clear-all-data">
                清空全部本地数据
              </Button>
            </Stack>
            {dataError ? <Alert severity="error" sx={{ mt: 1 }} data-testid="backup-error">{dataError}</Alert> : null}
            {dataNotice ? <Alert severity="success" sx={{ mt: 1 }} data-testid="backup-notice">{dataNotice}</Alert> : null}
          </Paper>
        ) : null}

        {!accountsEnabled ? (
        <Paper variant="outlined" className="ta-generate-block" data-testid="settings-ai-card">
          <div className="ta-generate-block__head">
            <div>
              <div className="ta-generate-block__title">我的 AI 服务</div>
              <p className="ta-generate-block__hint">
                Key 只写不读；配置保存在本机安全存储。未配置时可继续离线使用全部本地数据功能。
              </p>
            </div>
          </div>
          {aiLoading ? (
            <Typography variant="body2" color="text.secondary">正在读取 AI 配置…</Typography>
          ) : (
            <>
              <div className="ta-meta-chips" data-testid="settings-ai-status">
                {aiConfig?.configured ? (
                  <>
                    <span className="ta-meta-chip ta-meta-chip--ok">当前已配置</span>
                    {aiConfig.protocol ? (
                      <span className="ta-meta-chip">{AI_PROTOCOL_LABELS[aiConfig.protocol as AiProtocol]}</span>
                    ) : null}
                    <span className="ta-meta-chip">{aiConfig.model}</span>
                    <span className="ta-meta-chip">Key {aiConfig.key_hint ?? '••••'}</span>
                  </>
                ) : (
                  <span className="ta-meta-chip">尚未配置个人 AI 服务</span>
                )}
                {aiConfig?.last_test.tested_at ? (
                  <span className={aiConfig.last_test.ok ? 'ta-meta-chip ta-meta-chip--ok' : 'ta-meta-chip ta-meta-chip--warn'}>
                    最近测试：{aiConfig.last_test.ok ? '通过' : `失败（${aiConfig.last_test.code ?? '未知原因'}）`}（{formatDateTime(aiConfig.last_test.tested_at)}）
                  </span>
                ) : null}
              </div>
              <AiConfigFields
                value={aiForm}
                onChange={(patch) => {
                  setAiForm((prev) => ({ ...prev, ...patch }));
                  setAiNotice(null);
                  setAiError(null);
                }}
                hasSavedKey={Boolean(aiConfig?.has_key)}
                keyHint={aiConfig?.key_hint ?? null}
                testIdPrefix="settings-ai"
                disabled={aiBusy}
                onListModels={(input) => services.ai.listMyAiModels(input)}
              />
              {aiError ? <Alert severity="error" sx={{ mt: 1.5 }} data-testid="settings-ai-error">{aiError}</Alert> : null}
              {aiNotice ? <Alert severity="success" sx={{ mt: 1.5 }} data-testid="settings-ai-notice">{aiNotice}</Alert> : null}
              {aiTestResult ? (
                <Alert severity={aiTestResult.ok ? 'success' : 'error'} sx={{ mt: 1.5 }} data-testid="settings-ai-test-result">
                  {aiTestResult.ok
                    ? `连接成功（${aiTestResult.latency_ms} ms）`
                    : `连接失败：${aiTestResult.message}${aiTestResult.code ? `（${aiTestResult.code}）` : ''}`}
                </Alert>
              ) : null}
              <div className="ta-generate-actions">
                <Button variant="contained" onClick={() => void handleSaveAi()} disabled={aiBusy} data-testid="settings-ai-save">
                  {aiBusy ? '处理中…' : '保存配置'}
                </Button>
                <Button variant="outlined" onClick={() => void handleTestAi()} disabled={aiBusy} data-testid="settings-ai-test">
                  测试连接
                </Button>
                {aiConfig?.configured ? (
                  <Button variant="text" color="error" onClick={() => setRemoveAiOpen(true)} disabled={aiBusy} data-testid="settings-ai-remove">
                    清除配置
                  </Button>
                ) : null}
              </div>
              {aiDirty ? (
                <p className="ta-generate-dirty ta-small ta-muted" data-testid="settings-ai-dirty">
                  有未保存的修改。
                </p>
              ) : null}
            </>
          )}
        </Paper>
        ) : null}

        {showAppUpdate ? <AppUpdateCard /> : null}
        {!accountsEnabled && sync ? <SyncPanel sync={sync} /> : null}
      </Stack>

      {!accountsEnabled ? (
      <Dialog open={removeAiOpen} onClose={() => setRemoveAiOpen(false)}>
        <DialogTitle>清除个人 AI 配置？</DialogTitle>
        <DialogContent>
          <DialogContentText>清除后需要重新填写 API Key 才能再次使用 AI 生成。</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemoveAiOpen(false)} disabled={aiBusy}>取消</Button>
          <Button color="error" onClick={() => void handleRemoveAi()} disabled={aiBusy} data-testid="settings-ai-remove-confirm">
            确认清除
          </Button>
        </DialogActions>
      </Dialog>
      ) : null}

      <Dialog open={clearOpen} onClose={() => setClearOpen(false)}>
        <DialogTitle>清空全部本地数据？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            将删除本机全部计划、行程版本、账单、成员、草稿与附件，且无法撤销；操作前建议先导出备份。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setClearOpen(false)} disabled={dataBusy}>取消</Button>
          <Button color="error" onClick={() => void handleClearAll()} disabled={dataBusy} data-testid="clear-all-confirm">
            确认清空
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

export default SettingsPage;
