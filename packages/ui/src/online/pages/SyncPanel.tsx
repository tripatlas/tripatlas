/**
 * 本地设置页的同步中心面板：连接、登录、绑定预览、手动同步、设备管理、解绑与移除本机副本。
 * 只通过注入的 SyncPort 访问同步能力；在线端使用管理接口，不渲染本面板。
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router-dom';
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
import {
  compareSemverVersions,
  type SyncBindPreviewView,
  type SyncBindResultView,
  type SyncChangeEvent,
  type SyncConnectionView,
  type SyncDeviceView,
  type SyncPassResultView,
  type SyncPort,
  type SyncStatusView,
} from '@tripatlas/core';
import { describeLocalSyncError, type SyncConflictView } from '@tripatlas/core/sync';
import { getHostPort } from '../host.js';
import { buildReturnState } from '../lib/navigation.js';
import { useContextAppServices } from '../services.js';
import { useAppFeature } from '../appCapabilities.js';
import { SignOutDialog } from '../components/SignOutDialog.js';

/** 读取同步失败错误码（SyncPortError 或带 code 的宿主错误）。 */
function syncErrorCode(cause: unknown): string | null {
  if (!cause || typeof cause !== 'object') return null;
  const record = cause as { code?: unknown; details?: { code?: unknown } };
  if (typeof record.code === 'string') return record.code;
  if (record.details && typeof record.details === 'object' && typeof record.details.code === 'string') {
    return record.details.code;
  }
  return null;
}

/**
 * 最近一次绑定结果/提示按 SyncPort 实例暂存：
 * 绑定成功后能力档案变化会触发应用壳重挂，绑定结果必须在重挂后的面板中继续可见。
 */
interface SyncPanelOutcome {
  bindResult: SyncBindResultView | null;
  notice: string | null;
}
const outcomesBySync = new WeakMap<SyncPort, SyncPanelOutcome>();
const outcomeListeners = new WeakMap<SyncPort, Set<() => void>>();
function readOutcome(sync: SyncPort): SyncPanelOutcome {
  return outcomesBySync.get(sync) ?? { bindResult: null, notice: null };
}
function writeOutcome(sync: SyncPort, patch: Partial<SyncPanelOutcome>): void {
  outcomesBySync.set(sync, { ...readOutcome(sync), ...patch });
  for (const listener of outcomeListeners.get(sync) ?? []) listener();
}
function subscribeOutcome(sync: SyncPort, listener: () => void): () => void {
  let listeners = outcomeListeners.get(sync);
  if (!listeners) {
    listeners = new Set();
    outcomeListeners.set(sync, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

/** 同步中心属性。 */
export interface SyncPanelProps {
  sync: SyncPort;
  /** 数据被同步改变后的回调（默认刷新应用）。 */
  onDataChanged?: () => void | Promise<void>;
}

/** 同步中心面板。 */
export function SyncPanel({ sync, onDataChanged }: SyncPanelProps): JSX.Element {
  const services = useContextAppServices();
  const location = useLocation();
  const canUpdateClient = useAppFeature('appUpdate') && Boolean(services?.appUpdate);
  const [connection, setConnection] = useState<SyncConnectionView | null>(null);
  const [status, setStatus] = useState<SyncStatusView | null>(null);
  const [devices, setDevices] = useState<SyncDeviceView[]>([]);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<SyncConflictView[]>([]);
  const [preview, setPreview] = useState<SyncBindPreviewView | null>(null);
  const [bindResult, setBindResultState] = useState<SyncBindResultView | null>(
    () => readOutcome(sync).bindResult,
  );
  const [lastPass, setLastPass] = useState<SyncPassResultView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [retryingRead, setRetryingRead] = useState(false);
  const [notice, setNoticeState] = useState<string | null>(() => readOutcome(sync).notice);
  const commitBindResult = useCallback(
    (next: SyncBindResultView | null): void => {
      writeOutcome(sync, { bindResult: next });
      setBindResultState(next);
    },
    [sync],
  );
  const setNotice = useCallback(
    (next: string | null): void => {
      writeOutcome(sync, { notice: next });
      setNoticeState(next);
    },
    [sync],
  );
  const [busy, setBusy] = useState(false);
  const [serverUrl, setServerUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('我的手机');
  const [unbindOpen, setUnbindOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [changeServerOpen, setChangeServerOpen] = useState(false);
  const [changeServerUrl, setChangeServerUrl] = useState('');
  const [signOutOpen, setSignOutOpen] = useState(false);
  const requestId = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const id = ++requestId.current;
    let snapshot: [SyncConnectionView, SyncStatusView, SyncConflictView[]];
    try {
      snapshot = await Promise.all([
        sync.readConnection(),
        sync.readStatus(),
        sync.listConflicts().catch(() => []),
      ]);
    } catch (cause) {
      if (id === requestId.current) setReadError(describeLocalSyncError(cause));
      return;
    }
    if (id !== requestId.current) return;
    const [nextConnection, nextStatus, nextConflicts] = snapshot;
    setConnection(nextConnection);
    setStatus(nextStatus);
    setConflicts(nextConflicts);
    setReadError(null);
    if (nextConnection?.serverUrl) setServerUrl((prev) => prev || nextConnection.serverUrl || '');
    if (nextConnection?.phase === 'connected_signed_in' && !nextConnection.requiresRelogin) {
      try {
        const nextDevices = await sync.listDevices();
        if (id === requestId.current) {
          setDevices(nextDevices);
          setDevicesError(null);
        }
      } catch (cause) {
        if (id === requestId.current) {
          setDevices([]);
          setDevicesError(describeLocalSyncError(cause));
        }
      }
    } else {
      setDevices([]);
      setDevicesError(null);
    }
  }, [sync]);

  const retryRead = async (): Promise<void> => {
    setRetryingRead(true);
    try {
      await refresh();
    } finally {
      setRetryingRead(false);
    }
  };

  useEffect(() => {
    const syncOutcome = (): void => {
      const saved = readOutcome(sync);
      setBindResultState(saved.bindResult);
      setNoticeState(saved.notice);
    };
    syncOutcome();
    const unsubscribe = subscribeOutcome(sync, syncOutcome);
    void refresh();
    return () => {
      requestId.current += 1;
      unsubscribe();
    };
  }, [refresh, sync]);

  useEffect(() => {
    const handle = (event: SyncChangeEvent): void => {
      if (event.type === 'data-changed' || event.type === 'binding' || event.type === 'conflict') {
        void refresh();
        if (event.type === 'data-changed') {
          if (event.removedPlanIds && event.removedPlanIds.length > 0) {
            setNotice(`已清理 ${event.removedPlanIds.length} 个共享计划本地副本（成员移除、账号解绑或计划不可用）。`);
          }
          void Promise.resolve(onDataChanged?.()).catch(() => undefined);
        }
      } else if (event.type === 'connection') {
        setConnection(event.connection);
      } else if (event.type === 'status') {
        setStatus(event.status);
      }
    };
    return sync.subscribe(handle);
  }, [sync, refresh, onDataChanged]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(describeLocalSyncError(cause));
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run(async () => {
      setNotice(null);
      const url = serverUrl.trim();
      if (!url) throw new Error('请输入同步服务器地址（必须为 HTTPS）');
      const view = await sync.connect(url);
      setConnection(view);
      setServerUrl(view.serverUrl ?? url);
      setNotice('已连接同步服务器；仅连接不会上传、下载或改变本地空间。');
      await refresh();
    });
  };

  const openChangeServer = (): void => {
    setError(null);
    setChangeServerUrl(connection?.serverUrl ?? serverUrl);
    setChangeServerOpen(true);
  };

  const handleChangeServer = (): void => {
    void run(async () => {
      setNotice(null);
      const url = changeServerUrl.trim();
      if (!url) throw new Error('请输入同步服务器地址（必须为 HTTPS）');
      await sync.disconnect();
      setChangeServerOpen(false);
      setServerUrl(url);
      const view = await sync.connect(url);
      setConnection(view);
      setServerUrl(view.serverUrl ?? url);
      setNotice('已更换同步服务器；本地计划与待发送修改仍然保留，请登录并绑定到新服务器。');
      await refresh();
    });
  };

  const handleSignIn = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run(async () => {
      setNotice(null);
      if (!email.trim() || !password) throw new Error('请输入账号邮箱与密码');
      const relogin = connection?.requiresRelogin === true;
      const view = relogin
        ? await sync.relogin({ email: email.trim(), password })
        : await sync.signIn({
            email: email.trim(),
            password,
            ...(deviceLabel.trim() ? { deviceLabel: deviceLabel.trim() } : {}),
          });
      setPassword('');
      setConnection(view);
      setNotice('登录成功；绑定前不会上传或合并任何数据。');
      await refresh();
    });
  };

  const handleBeginBind = (): void => {
    void run(async () => {
      setNotice(null);
      commitBindResult(null);
      setPreview(await sync.beginBind());
    });
  };

  /**
   * 确认绑定时若服务端返回 409 PREVIEW_STALE（例如另一台设备刚推送过修改），
   * 按失败策略自动重新预览，让用户基于最新清单再次确认；不静默重试确认。
   */
  const handleConfirmBind = (): void => {
    if (!preview) return;
    void (async () => {
      setBusy(true);
      setError(null);
      try {
        setNotice(null);
        const result = await sync.confirmBind({
          bindingSessionId: preview.bindingSessionId,
          previewHash: preview.previewHash,
        });
        commitBindResult(result);
        setPreview(null);
        setLastPass(await sync.syncNow({ reason: 'bind' }));
        setNotice('绑定完成，已执行首次同步。');
        await refresh();
      } catch (cause) {
        const message = describeLocalSyncError(cause);
        if (syncErrorCode(cause) === 'PREVIEW_STALE') {
          commitBindResult(null);
          try {
            const fresh = await sync.beginBind();
            setPreview(fresh);
            setError(message);
            setNotice('绑定预览已更新，请确认最新清单后再绑定。');
          } catch (repreviewCause) {
            setPreview(null);
            setError(describeLocalSyncError(repreviewCause));
          }
        } else {
          setError(message);
        }
      } finally {
        setBusy(false);
      }
    })();
  };

  const handleCancelBind = (): void => {
    if (!preview) return;
    void run(async () => {
      await sync.cancelBind({ bindingSessionId: preview.bindingSessionId });
      setPreview(null);
    });
  };

  const handleSyncNow = (): void => {
    void run(async () => {
      setNotice(null);
      const pass = await sync.syncNow({ reason: 'manual' });
      setLastPass(pass);
      if (pass.notices && pass.notices.length > 0) setNotice(pass.notices.join(' '));
      await refresh();
    });
  };

  const handleRevokeDevice = (device: SyncDeviceView): void => {
    void run(async () => {
      await sync.revokeDevice({ credentialId: device.credentialId });
      setNotice(`已撤销设备「${device.label}」。`);
      await refresh();
    });
  };

  const handleSignOut = (): void => {
    void run(async () => {
      await sync.signOut();
      commitBindResult(null);
      setSignOutOpen(false);
      await refresh();
    });
  };

  const handleUnbind = (): void => {
    void run(async () => {
      const online = connection?.phase === 'connected_signed_in';
      const result = await sync.unbind({ mode: online ? 'online' : 'offline_clear_pending' });
      setUnbindOpen(false);
      commitBindResult(null);
      setNotice(result.note ?? '已解除绑定；本地数据保留为独立空间。');
      await refresh();
    });
  };

  const handleRemoveLocalCopy = (): void => {
    void run(async () => {
      await sync.removeLocalCopy({ confirmed: true });
      setRemoveOpen(false);
      commitBindResult(null);
      setNotice('已移除本机副本，正在重新加载…');
      getHostPort().reloadApp?.();
    });
  };

  const readFailure = readError ? (
    <Alert severity="error" data-testid="sync-read-error">
      <div>读取同步状态失败：{readError}</div>
      <Button
        size="small"
        variant="outlined"
        onClick={() => void retryRead()}
        disabled={busy || retryingRead}
      >
        重试读取
      </Button>
    </Alert>
  ) : null;

  if (!connection || !status) {
    return (
      <Paper variant="outlined" sx={{ p: 2 }} data-testid="sync-panel">
        {readFailure ?? (
          <Typography variant="body2" color="text.secondary">
            正在读取同步状态…
          </Typography>
        )}
      </Paper>
    );
  }

  const signedOut = connection.phase === 'connected_signed_out' || connection.requiresRelogin;
  const signedIn = connection.phase === 'connected_signed_in' && !connection.requiresRelogin;
  const bound = status.binding === 'bound';
  const activeDevices = devices
    .filter((device) => !device.revokedAt)
    .sort((left, right) => Number(right.isThisDevice) - Number(left.isThisDevice));
  const conflictPlanId = conflicts[0]?.planId ?? null;
  const failure = connection.failure ?? status?.failure ?? lastPass?.failure ?? null;
  const failureCode = failure?.code ?? null;
  const clientVersion = connection.clientVersion ?? failure?.clientVersion ?? null;
  const minClientVersion = failure?.minClientVersion ?? connection.minClientVersion ?? null;
  const recommendedClientVersion =
    failure?.recommendedClientVersion ?? connection.recommendedClientVersion ?? null;
  const clientVsMin =
    clientVersion && minClientVersion ? compareSemverVersions(clientVersion, minClientVersion) : null;
  const clientTooOld =
    failureCode === 'CLIENT_VERSION_TOO_OLD' ||
    (!connection.clientCompatible &&
      clientVsMin !== null &&
      clientVsMin < 0 &&
      failureCode !== 'UNSUPPORTED_PROTOCOL_VERSION' &&
      failureCode !== 'UNSUPPORTED_MERGE_RULES_VERSION');
  const serverTooOld =
    failureCode === 'UNSUPPORTED_PROTOCOL_VERSION' ||
    failureCode === 'UNSUPPORTED_MERGE_RULES_VERSION';
  const clientVsRecommended =
    clientVersion && recommendedClientVersion
      ? compareSemverVersions(clientVersion, recommendedClientVersion)
      : null;
  const recommendedNewer =
    !clientTooOld && clientVsRecommended !== null && clientVsRecommended < 0;

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="sync-panel">
      <Stack spacing={2}>
        <div>
          <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
            账号同步
          </Typography>
          <Typography variant="body2" color="text.secondary">
            连接账号并绑定后才会同步；同步不替代本地备份；本地独立使用不需要登录或服务器地址。
          </Typography>
        </div>

        {readFailure}
        {error ? (
          <Alert severity="error" onClose={() => setError(null)} data-testid="sync-error">
            {error}
          </Alert>
        ) : null}
        {notice ? (
          <Alert severity="success" onClose={() => setNotice(null)} data-testid="sync-notice">
            {notice}
          </Alert>
        ) : null}

        <Stack spacing={1} data-testid="sync-connection-summary">
          <Typography variant="body2">
            服务器：{connection.serverUrl ?? '未连接'}
            {connection.account ? ` · 账号：${connection.account.displayName || connection.account.email}` : ''}
          </Typography>
          <Typography variant="body2">
            绑定状态：{bound ? `已绑定${status?.libraryId ? `（${status.libraryId}）` : ''}` : '未绑定'}
            {status ? ` · 待发送 ${status.pendingCount} 条 · 冲突 ${status.openConflictCount} 个` : ''}
            {status?.readOnly ? ' · 维护中只读' : ''}
          </Typography>
        </Stack>

        {clientTooOld ? (
          <Alert severity="warning" data-testid="sync-version-block">
            <div>
              服务端要求客户端版本 ≥ {minClientVersion ?? '未知'}
              {clientVersion ? `，当前 v${clientVersion}` : ''}。请升级客户端后再开启同步；本地数据与离线功能不受影响。
            </div>
            {canUpdateClient ? (
              <Button
                size="small"
                variant="outlined"
                sx={{ mt: 1 }}
                onClick={() => void services?.appUpdate?.checkNow()}
                data-testid="sync-version-upgrade"
              >
                检查客户端更新
              </Button>
            ) : null}
          </Alert>
        ) : null}

        {serverTooOld ? (
          <Alert severity="warning" data-testid="sync-version-server-old">
            当前服务端的同步协议版本较旧，请联系服务管理员升级服务端后再试；本地数据不受影响。
            {connection.serverVersion ? `（服务端 v${connection.serverVersion}）` : ''}
          </Alert>
        ) : null}

        {recommendedNewer && recommendedClientVersion ? (
          <Alert severity="info" data-testid="sync-version-recommended">
            <div>
              服务端推荐升级客户端到 v{recommendedClientVersion}
              {clientVersion ? `（当前 v${clientVersion}）` : ''}；不升级也可以继续同步。
            </div>
            {canUpdateClient ? (
              <Button
                size="small"
                variant="outlined"
                sx={{ mt: 1 }}
                onClick={() => void services?.appUpdate?.checkNow()}
                data-testid="sync-version-upgrade-recommended"
              >
                检查客户端更新
              </Button>
            ) : null}
          </Alert>
        ) : null}

        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ xs: 'flex-start', sm: 'center' }}>
          <Button
            variant="outlined"
            size="small"
            onClick={openChangeServer}
            disabled={busy || bound}
            data-testid="sync-change-server"
          >
            {bound ? '更换服务器（请先解除绑定）' : '更换服务器'}
          </Button>
          <Typography variant="caption" color="text.secondary" data-testid="sync-server-change-hint">
            {bound
              ? '已绑定状态下需先解除绑定，才能更换同步服务器。'
              : '断开当前服务器后可重新连接新地址；本地计划与待发送修改不会被删除。'}
          </Typography>
        </Stack>

        {connection.phase === 'disconnected' || !connection.serverUrl ? (
          <Box component="form" onSubmit={handleConnect} data-testid="sync-connect-form">
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <TextField
                size="small"
                fullWidth
                label="同步服务器地址"
                placeholder="https://sync.example.com"
                value={serverUrl}
                onChange={(event) => setServerUrl(event.target.value)}
                disabled={busy}
                inputProps={{ 'data-testid': 'sync-server-url' }}
              />
              <Button type="submit" variant="contained" disabled={busy} data-testid="sync-connect-submit">
                连接服务器
              </Button>
            </Stack>
          </Box>
        ) : null}

        {signedOut ? (
          <Box component="form" onSubmit={handleSignIn} data-testid="sync-signin-form">
            <Stack spacing={1}>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                <TextField
                  size="small"
                  fullWidth
                  label="邮箱"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={busy}
                  inputProps={{ 'data-testid': 'sync-email' }}
                />
                <TextField
                  size="small"
                  fullWidth
                  label="密码"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  disabled={busy}
                  inputProps={{ 'data-testid': 'sync-password' }}
                />
              </Stack>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                <TextField
                  size="small"
                  fullWidth
                  label="设备名称"
                  value={deviceLabel}
                  onChange={(event) => setDeviceLabel(event.target.value)}
                  disabled={busy}
                />
                <Button type="submit" variant="contained" disabled={busy} data-testid="sync-signin-submit">
                  {connection.requiresRelogin ? '重新登录' : '登录'}
                </Button>
              </Stack>
            </Stack>
          </Box>
        ) : null}

        {signedIn ? (
          <Stack spacing={1.5}>
            {!bound ? (
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button variant="contained" onClick={handleBeginBind} disabled={busy} data-testid="sync-bind-begin">
                  开始绑定并预览
                </Button>
                <Button
                  variant="text"
                  color="warning"
                  onClick={() => {
                    setError(null);
                    setSignOutOpen(true);
                  }}
                  disabled={busy}
                  data-testid="sync-signout-open"
                >
                  退出登录
                </Button>
              </Stack>
            ) : (
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button variant="contained" onClick={handleSyncNow} disabled={busy || !status?.canSync} data-testid="sync-now">
                  立即同步
                </Button>
                {status?.openConflictCount && conflictPlanId ? (
                  <Button
                    component={Link}
                    to={`/plans/${encodeURIComponent(conflictPlanId)}/conflicts`}
                    state={buildReturnState(location)}
                    variant="outlined"
                  >
                    查看同步冲突（{status.openConflictCount}）
                  </Button>
                ) : null}
                <Button variant="outlined" color="warning" onClick={() => setUnbindOpen(true)} disabled={busy} data-testid="sync-unbind">
                  解除绑定
                </Button>
              </Stack>
            )}

            {lastPass ? (
              <Alert severity={lastPass.failure ? 'warning' : 'info'} data-testid="sync-pass-result">
                同步结果：{lastPass.outcome} · 推送 {lastPass.pushedOps} · 拉取 {lastPass.pulledOps}
                {lastPass.failure ? ` · ${lastPass.failure.message}` : ''}
              </Alert>
            ) : null}
          </Stack>
        ) : null}

        {preview ? (
          <Alert severity="warning" data-testid="sync-bind-preview" data-preview-hash={preview.previewHash}>
            <Stack spacing={1}>
              <Typography variant="subtitle2">{preview.confirmation.title}</Typography>
              {preview.confirmation.points.map((point) => (
                <Typography key={point} variant="body2">
                  · {point}
                </Typography>
              ))}
              <Typography variant="body2" data-testid="sync-bind-preview-stats">
                本地计划 {preview.stats.localPlans} · 远端独有 {preview.stats.remoteOnlyPlans} · 同名同 ID {preview.stats.sameIdPlans} ·
                预计上传 {Math.ceil(preview.estimatedUploadBytes / 1024)} KB · 冲突 {preview.conflictsIntroduced}
              </Typography>
              <Stack direction="row" spacing={1}>
                <Button variant="contained" onClick={handleConfirmBind} disabled={busy} data-testid="sync-bind-confirm">
                  确认绑定并同步
                </Button>
                <Button variant="text" onClick={handleCancelBind} disabled={busy}>
                  取消
                </Button>
              </Stack>
            </Stack>
          </Alert>
        ) : null}

        {bindResult ? (
          <Alert severity="success" data-testid="sync-bind-result">
            绑定成功：{bindResult.boundPlanIds.length} 个计划，基线操作 {bindResult.baselineOps} 条，冲突{' '}
            {bindResult.openConflictCount} 个。
          </Alert>
        ) : null}

        {signedIn && devicesError ? (
          <Alert severity="warning" data-testid="sync-devices-error">
            <div>已登录设备暂时无法加载：{devicesError}</div>
            <Button
              size="small"
              variant="outlined"
              sx={{ mt: 1 }}
              onClick={() => void refresh()}
              disabled={busy}
              data-testid="sync-devices-retry"
            >
              重试
            </Button>
          </Alert>
        ) : null}

        {signedIn && activeDevices.length > 0 ? (
          <Stack spacing={1} data-testid="sync-devices">
            <Typography variant="subtitle2">已登录设备</Typography>
            {activeDevices.map((device) => (
              <Stack key={device.credentialId} direction="row" spacing={1} alignItems="center">
                <Typography variant="body2" sx={{ flex: 1 }}>
                  {device.label} {device.isThisDevice ? '（本机）' : ''} · {device.tokenHint}
                </Typography>
                <Button
                  size="small"
                  color="error"
                  onClick={() => handleRevokeDevice(device)}
                  disabled={busy}
                  data-testid={`sync-device-revoke-${device.credentialId}`}
                >
                  撤销
                </Button>
              </Stack>
            ))}
          </Stack>
        ) : null}

        {bound ? (
          <Button variant="text" color="error" onClick={() => setRemoveOpen(true)} disabled={busy} data-testid="sync-remove-local">
            移除本机副本
          </Button>
        ) : null}
      </Stack>

      <SignOutDialog
        open={signOutOpen}
        syncEnabled
        busy={busy}
        error={error}
        onClose={() => {
          if (!busy) setSignOutOpen(false);
        }}
        onConfirm={handleSignOut}
      />

      <Dialog open={unbindOpen} onClose={() => setUnbindOpen(false)}>
        <DialogTitle>解除同步绑定？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            解绑会清理同步游标、冲突与待发修改；本地数据与远端计划库都会保留为独立副本。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setUnbindOpen(false)} disabled={busy}>
            取消
          </Button>
          <Button color="warning" onClick={handleUnbind} disabled={busy} data-testid="sync-unbind-confirm">
            确认解绑
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={removeOpen} onClose={() => setRemoveOpen(false)}>
        <DialogTitle>移除本机副本？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            这会清空本机业务数据与同步凭证（远端已绑定的计划库不受影响）。如只是想停止同步，请使用「解除绑定」。
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemoveOpen(false)} disabled={busy}>
            取消
          </Button>
          <Button color="error" onClick={handleRemoveLocalCopy} disabled={busy} data-testid="sync-remove-local-confirm">
            确认移除
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={changeServerOpen} onClose={() => setChangeServerOpen(false)}>
        <DialogTitle>更换同步服务器？</DialogTitle>
        <DialogContent>
          <DialogContentText>
            仅断开当前服务器连接并切换到新地址；本地计划、绑定与待发送修改不会被删除。已绑定状态下需先解除绑定。
          </DialogContentText>
          {!bound && (status?.pendingCount ?? 0) > 0 ? (
            <Alert severity="warning" sx={{ mt: 1 }} data-testid="sync-change-server-warning">
              当前有 {status?.pendingCount} 条待发送修改；更换服务器不会自动上传，如需保留在原服务器请先完成同步。
            </Alert>
          ) : null}
          <TextField
            size="small"
            fullWidth
            margin="dense"
            label="新的同步服务器地址"
            placeholder="https://sync.example.com"
            value={changeServerUrl}
            onChange={(event) => setChangeServerUrl(event.target.value)}
            disabled={busy}
            inputProps={{ 'data-testid': 'sync-change-server-url' }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setChangeServerOpen(false)} disabled={busy}>
            取消
          </Button>
          <Button
            variant="contained"
            onClick={handleChangeServer}
            disabled={busy || bound}
            data-testid="sync-change-server-confirm"
          >
            断开并更换服务器
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
}

export default SyncPanel;
