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
import { FloatingNotice, FloatingNotices } from '../components/FloatingNotice.js';
import { RouteLeaveGuard } from '../components/RouteLeaveGuard.js';
import { useOnlineServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import { downloadText } from '../lib/clipboard.js';
import { getHostPort, pickHostFiles } from '../host.js';
import { formatDateTime } from '../lib/date.js';
import { resetUiForSpaceChange } from '../lib/planUiStore.js';
import { TaskReturnBar } from '../components/TaskReturnBar.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { returnIntentFromState, returnToSourceEntry, sanitizeReturnTo } from '../lib/navigation.js';
import { SyncPanel } from './SyncPanel.js';
import {
  preflightBackupJson,
  type BackupPreflightSummary,
} from '../lib/backupPreflight.js';

type Target = Pick<WorkspaceSpaceView, 'id' | 'name'>;
type DataPlan = { target: Target; backup?: { filename: string; text: string; summary: BackupPreflightSummary } };

function attachmentStats(summary: BackupPreflightSummary): string {
  return `${summary.attachments} 条附件记录，已包含 ${summary.embeddedFiles} 个文件，${summary.missingFiles} 个文件未备份。`;
}

/** 同一服务在路由重挂后仍不能重复提交。 */
const pendingWorkspaces = new WeakMap<object, string>();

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
  const [deleteTarget, setDeleteTarget] = useState<Target | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteBusyRef = useRef(false);

  // 本地备份/恢复
  const [dataBusy, setDataBusy] = useState(false);
  const [dataNotice, setDataNotice] = useState<{ message: string; warning?: boolean } | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [plan, setPlan] = useState<DataPlan | null>(null);
  const [reloadRequired, setReloadRequired] = useState(() => dataAdmin && pendingWorkspaces.get(dataAdmin));
  const dataDisabled = dataBusy || spacesBusy || workspaceBusy || Boolean(reloadRequired);
  const restorePlan = plan?.backup;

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
      resetUiForSpaceChange();
      setReloadRequired('已切换空间，请重新打开应用后再操作。');
      setSpacesNotice('已切换本地空间，正在重新加载…');
      getHostPort().reloadApp?.();
    } catch (cause) {
      setSpacesError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSpacesBusy(false);
    }
  };

  const closeDeleteSpace = (): void => {
    if (!deleteBusyRef.current) setDeleteTarget(null);
  };

  const handleDeleteSpace = async (): Promise<void> => {
    if (!workspaceAdmin?.deleteSpace || !workspaceAdmin.listSpaces || !deleteTarget ||
        deleteBusyRef.current || spacesBusy || workspaceBusy || dataBusy) return;
    deleteBusyRef.current = true;
    setSpacesBusy(true);
    setDeleteError(null);
    setSpacesError(null);
    setSpacesNotice(null);
    try {
      const latestSpaces = await workspaceAdmin.listSpaces();
      const target = latestSpaces.find((space) => space.id === deleteTarget.id);
      if (!target || target.name !== deleteTarget.name || target.active || target.bound) {
        setSpaces(latestSpaces);
        setDeleteError('目标空间已变更或不能删除。请取消并重新核对本地空间。');
        return;
      }
      await workspaceAdmin.deleteSpace(deleteTarget.id);
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : String(cause));
      return;
    } finally {
      deleteBusyRef.current = false;
      setSpacesBusy(false);
    }
    setDeleteTarget(null);
    setSpaces((current) => current.filter((space) => space.id !== deleteTarget.id));
    setSpacesNotice('本地空间已删除。');
    void loadSpaces();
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
      await loadSpaces();
      setWorkspaceNotice('空间名称已保存。');
    } catch (cause) {
      setWorkspaceError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorkspaceBusy(false);
    }
  };

  // 多空间的库内工作区元数据可随备份替换，不能当作本机注册表身份。
  const readTarget = async (): Promise<Target> => {
    const active = workspaceAdmin?.listSpaces
      ? (await workspaceAdmin.listSpaces()).filter((space) => space.active)
      : workspaceAdmin ? [await workspaceAdmin.info()] : [];
    const target = active[0];
    if (active.length !== 1 || !target?.id?.trim() || !target.name?.trim()) {
      throw new Error('无法识别当前空间，请先核对本地空间名称和 ID，再重新打开应用。');
    }
    return { id: target.id, name: target.name };
  };

  const runDataAction = async (action: 'export' | 'restore' | 'clear' | 'confirm'): Promise<void> => {
    if (!dataAdmin || dataDisabled || (action === 'confirm' && !plan)) return;
    setDataBusy(true);
    setDataError(null);
    setDataNotice(null);
    try {
      if (action === 'restore') {
        const [file] = await pickHostFiles({ accept: 'application/json,.json', multiple: false });
        if (!file) return;
        const text = await file.text();
        const summary = preflightBackupJson(text);
        setPlan({ target: await readTarget(), backup: { filename: file.name, text, summary } });
        return;
      }
      if (action === 'clear') {
        setPlan({ target: await readTarget() });
        return;
      }
      if (plan) {
        const target = await readTarget();
        if (target.id !== plan.target.id || target.name !== plan.target.name) {
          throw new Error('当前空间已变更，操作已取消。请核对本地空间后重新操作。');
        }
      }
      if (action === 'export') {
        const file = await dataAdmin.exportBackup();
        const summary = preflightBackupJson(file.json);
        await downloadText(file.filename, file.json, 'application/json;charset=utf-8');
        const warning = summary.missingFiles > 0;
        setDataNotice({ warning, message: `已导出备份：${file.filename}。${attachmentStats(summary)}${warning ? '缺失文件无法从此备份恢复，请补齐附件后重新导出。' : '附件文件齐全。'}` });
        return;
      }
      // 提交前失败由数据层回滚；提交后若附件或绑定清理未完成，重启续做，不可重复写入。
      // 恢复不会补回备份缺失的文件，也不会沿用原同步绑定；继续同步需重新绑定。
      if (restorePlan) {
        const result = await dataAdmin.restoreBackup(restorePlan.text);
        setDataNotice({ message: `恢复完成：${result.plans} 个计划、${result.expenses} 条账单、${result.versions} 个版本。正在重新加载…` });
      } else {
        await dataAdmin.clearAllData();
        setDataNotice({ message: '已清空当前空间，正在重新加载…' });
      }
      getHostPort().reloadApp?.();
    } catch (cause) {
      const message = cause && typeof cause === 'object' && 'message' in cause ? String(cause.message) : String(cause);
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'WORKSPACE_COMMITTED_PENDING') {
        const warning = `${message} 请重新打开应用，不要重复恢复或清空。`;
        pendingWorkspaces.set(dataAdmin, warning);
        setReloadRequired(warning);
      } else {
        setDataError(message);
      }
    } finally {
      if (plan) setPlan(null);
      setDataBusy(false);
    }
  };

  return (
    <Box sx={{ maxWidth: 860, mx: 'auto', width: '100%', px: { xs: 2, md: 3 }, py: 3 }} data-testid="settings-page">
      <RouteLeaveGuard shouldBlock={() => deleteBusyRef.current} onBlocked={async () => false} />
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
                工作区 ID：{info.id} · 创建于 {formatDateTime(info.createdAt)}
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
                disabled={workspaceBusy || dataBusy || name.trim().length === 0}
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
                      disabled={spacesBusy || dataBusy || space.active}
                      data-testid={`space-switch-${space.id}`}
                    >
                      切换
                    </Button>
                    <Button
                      size="small"
                      variant="text"
                      color="error"
                      onClick={() => {
                        if (deleteBusyRef.current) return;
                        setDeleteError(null);
                        setDeleteTarget({ id: space.id, name: space.name });
                      }}
                      disabled={spacesBusy || workspaceBusy || dataBusy || space.active || space.bound}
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
            <Dialog open={deleteTarget !== null} onClose={closeDeleteSpace} data-testid="space-delete-dialog">
              <DialogTitle>删除本地空间</DialogTitle>
              <DialogContent>
                <Typography fontWeight={600}>将删除的本地空间：{deleteTarget?.name}</Typography>
                <Typography variant="body2" color="text.secondary">空间 ID：{deleteTarget?.id}</Typography>
                <DialogContentText>
                  将删除该空间的本地数据库与附件，且不可恢复。正在使用的空间或已绑定同步账号的空间不能删除。
                </DialogContentText>
                {deleteError ? <Alert severity="error">{deleteError}</Alert> : null}
              </DialogContent>
              <DialogActions>
                <Button autoFocus disabled={spacesBusy} onClick={closeDeleteSpace}>取消</Button>
                <Button color="error" variant="contained" disabled={spacesBusy || workspaceBusy || dataBusy} onClick={() => void handleDeleteSpace()} data-testid="space-delete-confirm">
                  {spacesBusy ? '删除中…' : `确认删除「${deleteTarget?.name}」`}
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
              备份包含当前空间的计划、行程、账单、成员和可读取的附件文件。卸载应用会删除本机数据，请先导出备份并核对附件。
            </Typography>
            <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
              <Button variant="contained" onClick={() => void runDataAction('export')} disabled={dataDisabled} data-testid="backup-export">
                导出备份
              </Button>
              <Button variant="outlined" onClick={() => void runDataAction('restore')} disabled={dataDisabled} data-testid="backup-restore">
                选择备份恢复
              </Button>
              <Button variant="text" color="error" onClick={() => void runDataAction('clear')} disabled={dataDisabled} data-testid="clear-all-data">
                清空当前空间
              </Button>
            </Stack>
            {reloadRequired || dataError ? <Alert severity="error" sx={{ mt: 1 }} data-testid="backup-error">{reloadRequired || dataError}</Alert> : null}
            {dataNotice ? (
              <FloatingNotices>
                <FloatingNotice open tone={dataNotice.warning ? 'warn' : 'success'} onClose={() => setDataNotice(null)} testId="backup-notice">
                  {dataNotice.message}
                </FloatingNotice>
              </FloatingNotices>
            ) : null}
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
        open={plan !== null}
        fullWidth
        maxWidth="sm"
        onClose={() => {
          if (!dataBusy) setPlan(null);
        }}
        data-testid={restorePlan ? 'restore-backup-dialog' : 'clear-all-dialog'}
      >
        <DialogTitle>{restorePlan ? '确认恢复备份？' : '清空当前空间？'}</DialogTitle>
        <DialogContent sx={{ overflowWrap: 'anywhere' }}>
          {restorePlan ? (
            <Box data-testid="restore-backup-summary" sx={{ mb: 2 }}>
              <Typography fontWeight={600}>备份来源：{restorePlan.summary.workspaceName || '未记录空间名称'}</Typography>
              <Typography variant="body2" color="text.secondary">
                {restorePlan.filename}{restorePlan.summary.exportedAt ? ` · ${formatDateTime(restorePlan.summary.exportedAt)}` : ''}
              </Typography>
              <DialogContentText sx={{ mt: 1 }}>
                {restorePlan.summary.plans} 个计划、{restorePlan.summary.expenses} 条账单、{restorePlan.summary.versions} 个行程版本（共 {restorePlan.summary.totalRows} 条记录）。
                {attachmentStats(restorePlan.summary)}
              </DialogContentText>
              {restorePlan.summary.missingFiles > 0 ? (
                <Alert severity="warning" sx={{ mt: 1 }}>缺失文件无法从此备份恢复。可返回来源空间补齐附件，重新导出后再恢复。</Alert>
              ) : null}
            </Box>
          ) : null}
          <Typography fontWeight={600}>{restorePlan ? '将覆盖' : '将清空'}的当前空间：{plan?.target.name}</Typography>
          <Typography variant="body2" color="text.secondary">空间 ID：{plan?.target.id}</Typography>
          <DialogContentText sx={{ mt: 1 }}>
            {restorePlan ? '备份将替换此空间的全部数据' : '将删除此空间的计划、行程版本、账单、成员、草稿与附件'}，无法撤销。操作后此空间将处于未绑定状态，如需同步请重新绑定。
          </DialogContentText>
        </DialogContent>
        <DialogActions disableSpacing sx={{ gap: 1, flexWrap: 'wrap', flexDirection: { xs: 'column', sm: 'row' }, alignItems: { xs: 'stretch', sm: 'center' } }}>
          <Button onClick={() => setPlan(null)} disabled={dataBusy}>
            {restorePlan?.summary.missingFiles ? '取消并返回补齐附件' : '取消'}
          </Button>
          <Button onClick={() => void runDataAction('export')} disabled={dataBusy}>先备份当前空间</Button>
          <Button
            color="error"
            variant="contained"
            sx={{ overflowWrap: 'anywhere' }}
            onClick={() => void runDataAction('confirm')}
            disabled={dataBusy}
            data-testid={restorePlan ? 'restore-backup-confirm' : 'clear-all-confirm'}
          >
            {dataBusy ? '处理中…' : `确认${restorePlan ? '替换' : '清空'}「${plan?.target.name}」`}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

export default SettingsPage;
