import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  PlatformAdapter,
  SyncBindPreviewView,
  SyncBindResultView,
  SyncChangeEvent,
  SyncConnectionView,
  SyncDeviceView,
  SyncPassResultView,
  SyncPort,
  SyncStatusView,
  SyncUnbindResultView,
} from '@tripatlas/core';
import {
  SYNC_BIND_CONFIRM_CANCEL_NOTE,
  SYNC_LOGIN_NOTE,
  SYNC_LOGOUT_NOTE,
  buildLocalSyncBindPreviewSummary,
  buildLocalSyncConnectionView,
  buildLocalSyncPassSummary,
  buildLocalSyncStatusView,
  buildLocalSyncUnbindSummary,
  buildSyncRemoveLocalCopyConfirmationCopy,
  buildSyncUnbindConfirmationCopy,
  describeLocalSyncError,
  localSyncDeviceStateLabel,
  localSyncRebindOtherAccountWarning,
} from '@tripatlas/core/sync';

import { useConfirm } from './ConfirmDialog.js';
import { formatShortTime } from './uiHelpers.js';

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export interface SyncCenterViewProps {
  readonly sync: SyncPort;
  readonly platform?: PlatformAdapter;
  readonly onBack: () => void;
  readonly onOpenConflicts: () => void;
  readonly onDataChanged: () => Promise<void> | void;
}

/**
 * 本地壳同步中心（设置内入口）：连接/登录、绑定预览、同步状态、设备、解绑与移除本机副本。
 *
 * 只通过注入的 SyncPort 与 PlatformAdapter 访问同步与网络状态；不依赖路由、MUI、Emotion 或在线壳。
 */
export function SyncCenterView({
  sync,
  platform,
  onBack,
  onOpenConflicts,
  onDataChanged,
}: SyncCenterViewProps) {
  const [connection, setConnection] = useState<SyncConnectionView | null>(null);
  const [status, setStatus] = useState<SyncStatusView | null>(null);
  const [devices, setDevices] = useState<SyncDeviceView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dataNotice, setDataNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);
  const { confirm, dialog } = useConfirm();

  const [showConnectForm, setShowConnectForm] = useState(false);
  const [serverUrl, setServerUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('我的手机');

  const [preview, setPreview] = useState<SyncBindPreviewView | null>(null);
  const [bindResult, setBindResult] = useState<SyncBindResultView | null>(null);
  const [lastPass, setLastPass] = useState<SyncPassResultView | null>(null);
  const [unbindConfirm, setUnbindConfirm] = useState(false);
  const [unbindResult, setUnbindResult] = useState<SyncUnbindResultView | null>(null);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [removeResult, setRemoveResult] = useState<string | null>(null);
  // 记住解绑前的账号，重新绑定到其他账号时在预览中再次强调上传范围。
  const [previousAccountId, setPreviousAccountId] = useState<string | null>(null);
  const connectionRef = useRef<SyncConnectionView | null>(null);
  connectionRef.current = connection;
  const refreshRequestId = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const requestId = ++refreshRequestId.current;
    const [nextConnection, nextStatus] = await Promise.all([
      sync.readConnection(),
      sync.readStatus(),
    ]);
    if (requestId !== refreshRequestId.current) return;
    setConnection(nextConnection);
    setStatus(nextStatus);
    if (nextConnection.serverUrl) setServerUrl((prev) => prev || nextConnection.serverUrl || '');
    if (nextConnection.phase === 'connected_signed_in' && !nextConnection.requiresRelogin) {
      try {
        const nextDevices = await sync.listDevices();
        if (requestId === refreshRequestId.current) setDevices(nextDevices);
      } catch {
        if (requestId === refreshRequestId.current) setDevices([]);
      }
    } else {
      setDevices([]);
    }
  }, [sync]);

  const refreshSafe = useCallback(async (): Promise<void> => {
    try {
      await refresh();
    } catch (err) {
      setError(describeLocalSyncError(err));
    }
  }, [refresh]);

  useEffect(() => {
    void refreshSafe();
  }, [refreshSafe]);

  useEffect(() => {
    let active = true;
    const platformRef = platform;
    if (!platformRef) return;
    const update = (value: boolean) => {
      if (active) setOnline(value);
    };
    platformRef.isOnline().then(update).catch(() => {});
    const unsubscribe = platformRef.subscribeOnline?.(update);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [platform]);

  useEffect(() => {
    const handle = (event: SyncChangeEvent) => {
      if (event.type === 'connection') {
        setConnection(event.connection);
        if (event.connection.serverUrl) setServerUrl((prev) => prev || event.connection.serverUrl || '');
      } else if (event.type === 'status') {
        setStatus(event.status);
      } else if (event.type === 'binding') {
        if (event.state === 'unbound') {
          setPreview(null);
          setBindResult(null);
        }
        void refreshSafe();
      } else if (event.type === 'conflict') {
        void refreshSafe();
      } else if (event.type === 'maintenance') {
        setStatus((prev) =>
          prev
            ? { ...prev, maintenance: { active: event.active, reason: event.reason }, readOnly: event.active }
            : prev,
        );
      } else if (event.type === 'data-changed') {
        if (event.reason === 'bootstrap') {
          setDataNotice(
            `已按账号计划库重新合并 ${event.planIds.length} 个计划；被彻底清除的计划已从本机隔离，未发送修改仍保留在发件箱。`,
          );
        } else if (event.reason === 'purge') {
          setDataNotice(`已接收账号计划库的清除结果：清理 ${event.planIds.length} 个计划的本机副本并隔离相关待发修改。`);
        } else if (event.reason === 'pull') {
          setDataNotice(`已拉取并合并远端修改：涉及 ${event.planIds.length} 个计划，计划页数据已刷新。`);
        } else if (event.reason === 'unbind') {
          setDataNotice('已解除绑定：本地数据保留为独立空间，同步游标、冲突与待发修改已清理。');
        }
        void Promise.resolve(onDataChanged()).catch((err: unknown) => setError(describeLocalSyncError(err)));
      }
    };
    return sync.subscribe(handle);
  }, [sync, refreshSafe, onDataChanged]);

  async function runAction(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(describeLocalSyncError(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleConnect(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await runAction(async () => {
      setNotice(null);
      const url = serverUrl.trim();
      if (!url) throw new Error('请输入同步服务器地址（必须为 HTTPS）');
      const view = await sync.connect(url);
      setServerUrl(view.serverUrl ?? url);
      setConnection(view);
      setShowConnectForm(false);
      setStatus(await sync.readStatus());
      setNotice(
        view.phase === 'connected_signed_out'
          ? `已连接 ${view.serverUrl ?? url}；仅连接与登录不会上传、下载或改变本地空间。`
          : '已连接同步服务器。',
      );
      await refresh();
    });
  }

  async function handleSignIn(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await runAction(async () => {
      setNotice(null);
      if (!email.trim() || !password) throw new Error('请输入账号邮箱与密码');
      const relogin = connectionRef.current?.requiresRelogin === true;
      const view = relogin
        ? await sync.relogin({ email: email.trim(), password })
        : await sync.signIn({
            email: email.trim(),
            password,
            ...(deviceLabel.trim() ? { deviceLabel: deviceLabel.trim() } : {}),
          });
      setPassword('');
      setConnection(view);
      setStatus(await sync.readStatus());
      await refresh();
      setNotice(
        relogin
          ? '已重新登录：同账号设备凭证已重新签发，待发送修改可继续同步。'
          : '已登录：登录只建立账号会话与设备凭证，不会上传、下载或改变本地空间；只有确认绑定后才开启同步。',
      );
    });
  }

  async function handleSignOut(): Promise<void> {
    await runAction(async () => {
      setNotice(null);
      const view = await sync.signOut();
      setConnection(view);
      setDevices([]);
      setPassword('');
      setPreview(null);
      setBindResult(null);
      await refresh();
      setNotice(SYNC_LOGOUT_NOTE);
    });
  }

  async function handleBeginBind(): Promise<void> {
    await runAction(async () => {
      setNotice(null);
      setError(null);
      setBindResult(null);
      setLastPass(null);
      const nextPreview = await sync.beginBind();
      setPreview(nextPreview);
      setNotice('已生成绑定预览：确认前不会发布任何基线操作，请核对令牌、配额、合并统计与确认要点。');
      await refresh();
    });
  }

  async function handleConfirmBind(): Promise<void> {
    if (!preview) return;
    await runAction(async () => {
      setNotice(null);
      setError(null);
      try {
        const result = await sync.confirmBind({
          bindingSessionId: preview.bindingSessionId,
          previewHash: preview.previewHash,
        });
        setBindResult(result);
        setPreview(null);
        setNotice(
          `绑定完成：账号计划库 ${result.libraryId}· 第 ${result.epoch} 代 · 基线操作 ${result.baselineOps} 条 · 入同步库计划 ${result.boundPlanIds.length} 个${
            result.openConflictCount > 0 ? ` · 待解决冲突 ${result.openConflictCount} 个` : ''
          }。`,
        );
        await refresh();
        await Promise.resolve(onDataChanged());
        const pass = await sync.syncNow({ reason: 'bind' });
        setLastPass(pass);
        await refresh();
        if (pass.changedPlanIds.length > 0) await Promise.resolve(onDataChanged());
      } catch (err) {
        if (errorCodeOf(err) === 'PREVIEW_STALE') {
          setPreview(null);
          const refreshed = await sync.beginBind();
          setPreview(refreshed);
          setError('绑定预览已失效（本地空间或账号计划库发生变化），已自动重新生成预览，请重新核对后再确认。');
          await refresh();
          return;
        }
        throw err;
      }
    });
  }

  async function handleCancelBind(): Promise<void> {
    if (!preview) return;
    await runAction(async () => {
      setNotice(null);
      try {
        await sync.cancelBind({ bindingSessionId: preview.bindingSessionId });
        setPreview(null);
        setNotice(`已取消绑定预览：${SYNC_BIND_CONFIRM_CANCEL_NOTE}`);
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === 'PREVIEW_STALE' || code === 'BIND_SESSION_NOT_FOUND') {
          setPreview(null);
          setNotice(`预览已过期或已失效：${SYNC_BIND_CONFIRM_CANCEL_NOTE}`);
          return;
        }
        throw err;
      }
    });
  }

  async function handleSyncNow(): Promise<void> {
    await runAction(async () => {
      setNotice(null);
      const result = await sync.syncNow({ reason: 'manual' });
      setLastPass(result);
      await refresh();
      if (result.changedPlanIds.length > 0) await Promise.resolve(onDataChanged());
      if (result.outcome === 'paused') {
        setNotice('当前处于维护状态或本地空间只读：本次同步已暂停，本地数据与待发送修改均已保留。');
      } else if (result.outcome === 'unbound') {
        setNotice('尚未绑定账号计划库，未发起同步。');
      } else if (result.failure) {
        setNotice(null);
      } else if (result.degraded) {
        setNotice(null);
      } else {
        setNotice('手动同步已完成，本地数据与同步状态已刷新。');
      }
    });
  }

  async function revokeDevice(device: SyncDeviceView): Promise<void> {
    const ok = await confirm({
      message: device.isThisDevice
        ? '确定撤销当前设备凭证？撤销后本机同步停止，本地数据与未发送修改不会被自动删除，需要同账号重新登录恢复。'
        : `确定撤销设备「${device.label}」？该设备将停止同步，但不会自动删除其本地数据。`,
      confirmLabel: '撤销设备',
      danger: true,
    });
    if (!ok) return;
    await runAction(async () => {
      setNotice(null);
      await sync.revokeDevice({ credentialId: device.credentialId });
      await refresh();
      setNotice(
        device.isThisDevice
          ? '当前设备凭证已撤销：本地副本、绑定与未发送修改仍保留，同账号重新登录后可恢复同步。'
          : `设备「${device.label}」已撤销。`,
      );
    });
  }

  async function confirmUnbind(): Promise<void> {
    await runAction(async () => {
      setNotice(null);
      const accountId = connectionRef.current?.account?.accountId ?? null;
      const result = await sync.unbind({ mode: online ? 'online' : 'offline_clear_pending' });
      setUnbindResult(result);
      setUnbindConfirm(false);
      if (result.mode === 'online') {
        if (accountId) setPreviousAccountId(accountId);
        setPreview(null);
        setBindResult(null);
      }
      await refresh();
      if (result.mode === 'online') await Promise.resolve(onDataChanged());
    });
  }

  async function confirmRemoveLocalCopy(): Promise<void> {
    await runAction(async () => {
      setNotice(null);
      await sync.removeLocalCopy({ confirmed: true });
      setRemoveConfirm(false);
      setRemoveResult(
        '已移除本机副本并清空同步元数据；账号计划库与其他设备不受影响。当前空间为未绑定空空间，备份恢复后将保持未绑定。',
      );
      setPreview(null);
      setBindResult(null);
      setDevices([]);
      await refresh();
      await Promise.resolve(onDataChanged());
    });
  }

  const connectionView = connection ? buildLocalSyncConnectionView(connection) : null;
  const statusView = status ? buildLocalSyncStatusView(status) : null;
  const previewView = preview ? buildLocalSyncBindPreviewSummary(preview) : null;
  const passView = lastPass ? buildLocalSyncPassSummary(lastPass) : null;
  const unbindSummary = unbindResult ? buildLocalSyncUnbindSummary(unbindResult) : null;
  const unbindCopy = buildSyncUnbindConfirmationCopy({ online });
  const removeCopy = buildSyncRemoveLocalCopyConfirmationCopy();
  const bound = status?.binding === 'bound';
  const signedIn = connection?.phase === 'connected_signed_in' && !connection.requiresRelogin;
  const maintenanceBlocked = status?.readOnly === true || status?.maintenance.active === true;
  const accountMismatch =
    previousAccountId !== null &&
    connection?.account?.accountId !== undefined &&
    previousAccountId !== connection.account.accountId;

  return (
    <div className="ta-sync-center" data-testid="sync-center">
      <div className="ta-detail-head">
        <button type="button" onClick={onBack} data-testid="sync-center-back">← 返回设置</button>
        <div className="ta-detail-title">
          <h2>账号同步</h2>
          <p className="ta-muted ta-small">登录只建立连接；显式确认“合并此空间并开启同步”才会绑定并上传。</p>
        </div>
        <button type="button" disabled={busy} onClick={() => void refreshSafe()}>刷新</button>
      </div>

      {error && <p role="alert" className="ta-error" data-testid="sync-error">{error}</p>}
      {notice && <p role="status" className="ta-notice" data-testid="sync-notice">{notice}</p>}
      {dataNotice && <p role="status" className="ta-notice" data-testid="sync-data-notice">{dataNotice}</p>}
      {!online && (
        <p className="ta-offline-banner" role="status">
          当前离线：登录、绑定、同步与设备管理暂不可用；本地数据仍可正常查看和修改，离线解绑只说明未发送操作的保留去向。
        </p>
      )}
      {maintenanceBlocked && (
        <p className="ta-sync-banner" role="status" data-testid="sync-maintenance-notice">
          本地空间正在维护{status?.maintenance.reason ? `（${status.maintenance.reason}）` : ''}：同步与绑定只读，备份、恢复或清空完成后再继续。
        </p>
      )}

      <section className="ta-card" data-testid="sync-connection-card">
        <h3>连接与登录</h3>
        {connectionView && (
          <div className="ta-sync-summary" data-testid="sync-connection-summary">
            <p><strong>连接状态：</strong><span data-testid="sync-phase">{connectionView.phaseLabel}</span>{!connectionView.compatible && connection?.protocolVersion !== null ? '（协议不兼容，请升级或更换服务端）' : ''}</p>
            <p><strong>服务器：</strong>{connectionView.serverText}</p>
            <p><strong>账号：</strong>{connectionView.accountText}</p>
            <p><strong>本机设备凭证：</strong>{connectionView.deviceText}</p>
            <p className="ta-muted ta-small">{connectionView.protocolText}</p>
            {connectionView.failureText && <p role="alert" className="ta-error">{connectionView.failureText}</p>}
            {connectionView.note && <p className="ta-muted ta-small">{connectionView.note}</p>}
          </div>
        )}
        {connection && connection.phase !== 'disconnected' && !showConnectForm && (
          <div className="ta-actions">
            <button type="button" disabled={busy} onClick={() => setShowConnectForm(true)}>更换服务器地址</button>
            {signedIn && (
              <button type="button" disabled={busy || maintenanceBlocked} onClick={() => void handleSignOut()} data-testid="sync-signout">
                退出登录
              </button>
            )}
          </div>
        )}
        {(showConnectForm || !connection || connection.phase === 'disconnected') && (
          <form className="ta-form" onSubmit={(event) => void handleConnect(event)} data-testid="sync-connect-form">
            <label>
              同步服务器地址（必须 HTTPS）
              <input
                value={serverUrl}
                onChange={(event) => setServerUrl(event.target.value)}
                placeholder="https://sync.example.com"
                autoComplete="off"
                required
              />
            </label>
            <div className="ta-actions">
              <button type="submit" className="ta-primary" disabled={busy || !online}>
                {busy ? '处理中…' : '连接并协商协议'}
              </button>
              {connection && connection.phase !== 'disconnected' && (
                <button type="button" disabled={busy} onClick={() => setShowConnectForm(false)}>取消</button>
              )}
            </div>
          </form>
        )}

        {connection && connection.phase !== 'disconnected' && (!signedIn || connection.requiresRelogin) && (
          <form className="ta-form" onSubmit={(event) => void handleSignIn(event)} data-testid="sync-login-form">
            <h4>{connection.requiresRelogin ? '重新登录同一账号以恢复同步' : '登录账号（不会上传或改变本地空间）'}</h4>
            {connection.requiresRelogin && (
              <p className="ta-muted ta-small">
                本机已绑定账号的其他会话仍保留；重新登录只重新签发设备凭证，不自动删除本地数据、冲突或待发送修改。
              </p>
            )}
            <label>
              邮箱
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="username"
                placeholder="you@example.com"
                required
              />
            </label>
            <label>
              密码
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            {!connection.requiresRelogin && (
              <label>
                设备名称
                <input value={deviceLabel} onChange={(event) => setDeviceLabel(event.target.value)} placeholder="我的手机" />
              </label>
            )}
            <div className="ta-actions">
              <button type="submit" className="ta-primary" disabled={busy || !online}>
                {connection.requiresRelogin ? '重新登录并恢复同步' : '登录'}
              </button>
            </div>
            <p className="ta-muted ta-small">{SYNC_LOGIN_NOTE}</p>
            {connection.phase === 'connected_paused' && !connection.requiresRelogin && (
              <p className="ta-muted ta-small">当前账号会话已暂停；如为本机已绑定账号，请直接重新登录同一账号。</p>
            )}
          </form>
        )}
      </section>

      <section className="ta-card" data-testid="sync-status-card">
        <h3>同步状态</h3>
        {statusView ? (
          <div className="ta-sync-summary" data-testid="sync-status-summary">
            <p><strong>绑定：</strong>{statusView.bindingLabel}</p>
            <p><strong>状态：</strong>{statusView.runtimeLabel}</p>
            <p>{statusView.pendingText} · {statusView.conflictText}</p>
            <p>{statusView.libraryText} · {statusView.cursorText}</p>
            {statusView.readOnlyNotice && <p className="ta-sync-banner" role="status">{statusView.readOnlyNotice}</p>}
            {statusView.failureText && <p role="alert" className="ta-error">{statusView.failureText}</p>}
            {statusView.lastErrorText && <p role="status" className="ta-sync-banner">{statusView.lastErrorText}</p>}
          </div>
        ) : (
          <p className="ta-muted">正在读取同步状态…</p>
        )}
        <div className="ta-actions">
          <button
            type="button"
            className="ta-primary"
            disabled={busy || !online || !bound || maintenanceBlocked}
            onClick={() => void handleSyncNow()}
            data-testid="sync-now"
          >
            {busy ? '同步中…' : '立即同步（手动触发）'}
          </button>
          <button type="button" disabled={busy} onClick={onOpenConflicts} data-testid="sync-open-conflicts">
            查看冲突与解决{status ? `（${status.openConflictCount}）` : ''}
          </button>
        </div>
        {status?.runtime?.state === 'repairing' && (
          <p className="ta-sync-banner" role="status">
            账号计划库代次已变化或需要重新合并：请手动同步以重新预览合并；服务端拒绝时只降级提示，待发送修改仍保留。
          </p>
        )}
        {passView && (
          <div className="ta-sync-result" data-testid="sync-pass-result">
            <p><strong>上次同步结果：</strong>{passView.outcomeLabel} · {passView.detailText}</p>
            {passView.degradedText && <p role="status" className="ta-sync-banner">{passView.degradedText}</p>}
            {passView.failureText && <p role="alert" className="ta-error">{passView.failureText}</p>}
          </div>
        )}
      </section>

      {bound && signedIn && (
        <section className="ta-card" data-testid="sync-bind-card">
          <h3>绑定与解绑</h3>
          <p className="ta-muted">
            当前本地空间已绑定账号计划库。解绑只清理绑定关系、游标、快照、冲突与待发送修改，本地业务数据与远端账号计划库均保留。
          </p>
          {signedIn && (
            <>
              {!unbindConfirm && (
                <div className="ta-actions">
                  <button type="button" disabled={busy || maintenanceBlocked} onClick={() => setUnbindConfirm(true)} data-testid="sync-unbind-start">
                    解除绑定…
                  </button>
                </div>
              )}
              {unbindConfirm && (
                <div className="ta-confirm-box" data-testid="sync-unbind-confirm">
                  <p><strong>{unbindCopy.title}{!online ? '（当前离线，仅说明未发送操作去向）' : ''}</strong></p>
                  <ul className="ta-sync-list">
                    {unbindCopy.points.map((point) => <li key={point}>{point}</li>)}
                  </ul>
                  <div className="ta-actions">
                    <button type="button" className="ta-danger" disabled={busy} onClick={() => void confirmUnbind()}>
                      {online ? unbindCopy.confirmLabel : '离线解除绑定说明'}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setUnbindConfirm(false)}>
                      {unbindCopy.cancelLabel}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
          {!online && (
            <p className="ta-sync-banner" role="status">
              当前离线：解除绑定不会清除本机绑定、游标或待发送修改；请联网后再执行在线解除绑定。
            </p>
          )}
        </section>
      )}

      {unbindSummary && (
        <div className="ta-sync-result" data-testid="sync-unbind-result">
          <p><strong>{unbindSummary.modeLabel}</strong></p>
          <p>{unbindSummary.clearedText}</p>
          <p>{unbindSummary.retainedText}</p>
          {unbindSummary.note && <p role="status" className="ta-sync-banner">{unbindSummary.note}</p>}
        </div>
      )}

      {signedIn && !bound && connectionView?.compatible && (
        <section className="ta-card" data-testid="sync-bind-preview-card">
          <h3>首次绑定 / 合并空间</h3>
          <p className="ta-muted">
            首次合并按计划 ID 取并集；任何一端缺失计划不会删除另一端。同名但 ID 不同的计划保留两份，并发修改保留全部候选。
          </p>
          {!preview && (
            <div className="ta-actions">
              <button
                type="button"
                className="ta-primary"
                disabled={busy || !online || maintenanceBlocked}
                onClick={() => void handleBeginBind()}
                data-testid="sync-bind-begin"
              >
                {busy ? '生成预览中…' : '开始绑定预览（不会上传或建立绑定）'}
              </button>
            </div>
          )}
          {preview && previewView && (
            <div className="ta-sync-preview" data-testid="sync-bind-preview">
              <h4>{previewView.title}</h4>
              <p><strong>预览令牌：</strong><code data-testid="sync-bind-preview-token">{previewView.tokenText}</code></p>
              <p className="ta-muted ta-small">会话 {preview.bindingSessionId} · 预览哈希 {previewView.previewHash} · 清单哈希 {previewView.manifestHash}</p>
              <p><strong>合并统计：</strong>{previewView.statsText}</p>
              <p><strong>配额：</strong>{previewView.quotaText}</p>
              <p><strong>上传预计：</strong>{previewView.uploadText}</p>
              <p className="ta-muted ta-small">预览过期时间：{formatShortTime(previewView.expiresAt)}（{previewView.expiresAt}）</p>
              {(preview.localPlanCount > 0 || accountMismatch) && (
                <p role="alert" className="ta-sync-banner" data-testid="sync-rebind-warning">
                  {accountMismatch ? '注意：这是解绑后重新绑定到另一个账号。' : '注意：'}
                  {localSyncRebindOtherAccountWarning(true)}
                </p>
              )}
              <div className="ta-sync-confirm-points" data-testid="sync-bind-confirmation">
                <h4>{previewView.confirmationTitle}</h4>
                <ul className="ta-sync-list">
                  {previewView.confirmationPoints.map((point, index) => <li key={index}>{point}</li>)}
                </ul>
              </div>
              <div className="ta-actions">
                <button
                  type="button"
                  className="ta-primary"
                  disabled={busy || !online || maintenanceBlocked}
                  onClick={() => void handleConfirmBind()}
                  data-testid="sync-bind-confirm"
                >
                  {busy ? '正在发布并建立绑定…' : '确认合并并开启同步'}
                </button>
                <button type="button" disabled={busy} onClick={() => void handleCancelBind()} data-testid="sync-bind-cancel">
                  取消预览
                </button>
              </div>
              <p className="ta-muted ta-small">{previewView.cancelNote}</p>
            </div>
          )}
        </section>
      )}

      {bindResult && (
        <div className="ta-sync-result" data-testid="sync-bind-result">
          <p>
            <strong>绑定结果：</strong>计划库 {bindResult.libraryId} · 第 {bindResult.epoch} 代 · 基线操作 {bindResult.baselineOps} 条 · 计划 {bindResult.boundPlanIds.length} 个 · 冲突 {bindResult.openConflictCount} 个
            {bindResult.idempotent ? ' · 幂等重放' : ''}
          </p>
        </div>
      )}

      {signedIn && (
        <section className="ta-card" data-testid="sync-devices-card">
          <h3>设备管理</h3>
          <p className="ta-muted">设备凭证保存在系统安全存储中；撤销设备不会自动删除其本地数据或未发送修改。</p>
          {devices.length === 0 ? (
            <p className="ta-muted">暂无设备凭证记录。</p>
          ) : (
            <ul className="ta-record-list">
              {devices.map((device) => (
                <li key={device.credentialId}>
                  <div className="ta-record-main">
                    <strong>{device.label}{device.isThisDevice ? '（当前设备）' : ''}</strong>
                    <span className="ta-muted ta-small">
                      凭证 {device.tokenHint} · {localSyncDeviceStateLabel(device.revokedAt ? 'revoked' : 'active')} · 创建于 {formatShortTime(device.createdAt)}
                      {device.lastUsedAt ? ` · 最近使用 ${formatShortTime(device.lastUsedAt)}` : ''}
                      {device.revokedAt ? ` · 撤销于 ${formatShortTime(device.revokedAt)}` : ''}
                    </span>
                  </div>
                  <div className="ta-record-actions">
                    <button
                      type="button"
                      disabled={busy || Boolean(device.revokedAt) || !online}
                      onClick={() => void revokeDevice(device)}
                    >
                      撤销设备
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="ta-actions">
            <button type="button" disabled={busy || !online} onClick={() => void refreshSafe()}>刷新设备列表</button>
          </div>
        </section>
      )}

      {bound && (
        <section className="ta-card ta-danger-card" data-testid="sync-remove-card">
          <h3>移除本机副本</h3>
          <p className="ta-muted">
            仅删除本机计划数据与同步元数据，不会删除账号计划库中的计划或其他设备的数据；本机未发送的修改、冲突与草稿会一并清除。
          </p>
          {!removeConfirm && (
            <div className="ta-actions">
              <button type="button" className="ta-danger" disabled={busy || maintenanceBlocked} onClick={() => setRemoveConfirm(true)} data-testid="sync-remove-start">
                移除本机副本…
              </button>
            </div>
          )}
          {removeConfirm && (
            <div className="ta-confirm-box ta-confirm-final" data-testid="sync-remove-confirm">
              <p><strong>{removeCopy.title}</strong>（单独确认，不会影响远端与其他设备）</p>
              <ul className="ta-sync-list">
                {removeCopy.points.map((point) => <li key={point}>{point}</li>)}
              </ul>
              <div className="ta-actions">
                <button type="button" className="ta-danger" disabled={busy} onClick={() => void confirmRemoveLocalCopy()}>
                  {removeCopy.confirmLabel}
                </button>
                <button type="button" disabled={busy} onClick={() => setRemoveConfirm(false)}>
                  {removeCopy.cancelLabel}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {removeResult && <p role="status" className="ta-notice" data-testid="sync-remove-result">{removeResult}</p>}
      {dialog}
    </div>
  );
}
