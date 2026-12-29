/**
 * 本地设置页：本地空间/工作区、备份恢复，以及本地模式下完整的 AI / 更新 / 同步设置。
 * 账号模式下仅保留本机空间与备份，个人 AI 与同步统一在个人管理页，避免重复配置。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { WorkspaceSpaceView } from '@tripatlas/core/contracts/services';
import type { WorkspaceInfo } from '@tripatlas/core';
import { AiConfigProfiles } from '../components/AiConfigProfiles.js';
import { AppUpdateCard } from '../components/AppUpdateCard.js';
import { useOnlineServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import { downloadText } from '../lib/clipboard.js';
import { getHostPort, pickHostFiles } from '../host.js';
import { formatDateTime } from '../lib/date.js';
import { TaskReturnBar } from '../components/TaskReturnBar.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { returnIntentFromState, returnToSourceEntry, sanitizeReturnTo } from '../lib/navigation.js';
import { SyncPanel } from './SyncPanel.js';
import {
  preflightBackupJson,
  type BackupPreflightSummary,
} from '../lib/backupPreflight.js';

/** 本地设置页。 */
export function SettingsPage(): JSX.Element {
  const services = useOnlineServices();
  const location = useLocation();
  const navigate = useNavigate();
  const locationState =
    location.state && typeof location.state === 'object'
      ? (location.state as { returnTo?: unknown })
      : null;
  const taskReturnTo = sanitizeReturnTo(locationState?.returnTo);
  const focusAi = new URLSearchParams(location.search).get('focus') === 'ai';
  const aiCardRef = useRef<HTMLDivElement | null>(null);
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

  // 本地备份/恢复
  const [dataBusy, setDataBusy] = useState(false);
  const [dataNotice, setDataNotice] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [restorePlan, setRestorePlan] = useState<{
    filename: string;
    text: string;
    summary: BackupPreflightSummary;
  } | null>(null);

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

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    void loadSpaces();
  }, [loadSpaces]);

  useEffect(() => {
    if (!focusAi || accountsEnabled) return;
    const card = aiCardRef.current;
    if (!card) return;
    card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    const title = card.querySelector<HTMLElement>('.ta-generate-block__title');
    title?.focus?.({ preventScroll: true });
  }, [accountsEnabled, focusAi, location.key]);

  useBackRoute(
    () => {
      if (taskReturnTo) {
        returnToSourceEntry(navigate, location, {
          fallback: taskReturnTo,
          intent: returnIntentFromState(location.state),
        });
      }
    },
    Boolean(taskReturnTo),
  );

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

  /** 选择备份文件：先读取并完成格式/版本/表结构预检，待用户确认后再执行替换。 */
  const chooseRestoreFile = async (): Promise<void> => {
    if (!dataAdmin) return;
    let file: File | undefined;
    try {
      const files = await pickHostFiles({ accept: 'application/json,.json', multiple: false });
      file = files[0];
    } catch (cause) {
      setDataError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    if (!file) return;
    setDataBusy(true);
    setDataError(null);
    setDataNotice(null);
    try {
      const text = await file.text();
      const summary = preflightBackupJson(text);
      setRestorePlan({ filename: file.name, text, summary });
    } catch (cause) {
      setDataError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDataBusy(false);
    }
  };

  /** 二次确认后执行恢复。提交前失败可回滚；提交后若附件收尾失败，数据已替换，需重新打开应用继续。 */
  const handleConfirmRestore = async (): Promise<void> => {
    if (!dataAdmin || !restorePlan) return;
    setDataBusy(true);
    setDataError(null);
    setDataNotice(null);
    try {
      const result = await dataAdmin.restoreBackup(restorePlan.text);
      setRestorePlan(null);
      setDataNotice(`恢复完成：${result.plans} 个计划、${result.expenses} 条账单、${result.versions} 个版本。正在重新加载…`);
      getHostPort().reloadApp?.();
    } catch (cause) {
      setRestorePlan(null);
      setDataError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDataBusy(false);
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
      <TaskReturnBar />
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
        <Paper
          id="ai"
          ref={aiCardRef}
          variant="outlined"
          className={`ta-generate-block ta-scroll-target${focusAi ? ' ta-focus-highlight' : ''}`}
          data-testid="settings-ai-card"
        >
          <div className="ta-generate-block__head">
            <div>
              <div className="ta-generate-block__title" tabIndex={-1}>
                我的 AI 服务
              </div>
              <p className="ta-generate-block__hint">
                可保存多组 AI 配置，同一时间最多启用一组；Key 加密保存，页面与接口都不会回传明文。
              </p>
            </div>
          </div>
          <AiConfigProfiles
            scope="personal"
            testIdPrefix="settings-ai"
            adapter={{
              list: () => services.ai.getMyAiConfigs(),
              create: (input) => services.ai.createMyAiConfig(input),
              update: (id, input) => services.ai.updateMyAiConfig(id, input),
              remove: (id) => services.ai.deleteMyAiConfig(id),
              enable: (id) => services.ai.enableMyAiConfig(id),
              disable: (id) => services.ai.disableMyAiConfig(id),
              test: (input) => services.ai.testMyAiConfig(input),
              listModels: (input) => services.ai.listMyAiModels(input),
              ...(services.ai.getAiCatalog ? { getCatalog: () => services.ai.getAiCatalog!() } : {}),
            }}
          />
        </Paper>
        ) : null}

        {showAppUpdate ? <AppUpdateCard /> : null}
        {!accountsEnabled && sync ? <SyncPanel sync={sync} /> : null}
      </Stack>

      <Dialog
        open={restorePlan !== null}
        onClose={() => {
          if (!dataBusy) setRestorePlan(null);
        }}
        data-testid="restore-backup-dialog"
      >
        <DialogTitle>确认恢复备份？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            将使用备份文件{restorePlan ? `「${restorePlan.filename}」` : ''}替换当前本机全部数据，且无法撤销；操作前建议先导出当前备份。
          </DialogContentText>
          {restorePlan ? (
            <DialogContentText sx={{ mt: 1.5 }} data-testid="restore-backup-summary">
              {restorePlan.summary.workspaceName ? `空间：${restorePlan.summary.workspaceName}；` : ''}
              {restorePlan.summary.exportedAt ? `导出时间：${formatDateTime(restorePlan.summary.exportedAt)}；` : ''}
              包含 {restorePlan.summary.plans} 个计划、{restorePlan.summary.expenses} 条账单、
              {restorePlan.summary.versions} 个行程版本、{restorePlan.summary.attachments} 个附件
              （共 {restorePlan.summary.totalRows} 条记录）。
            </DialogContentText>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRestorePlan(null)} disabled={dataBusy}>
            取消
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => void handleConfirmRestore()}
            disabled={dataBusy}
            data-testid="restore-backup-confirm"
          >
            {dataBusy ? '恢复中…' : '确认恢复'}
          </Button>
        </DialogActions>
      </Dialog>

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
