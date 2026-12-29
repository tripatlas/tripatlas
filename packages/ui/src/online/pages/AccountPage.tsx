/**
 * 个人管理页。
 *
 * 当前包含账号信息与个人 AI 配置：Key 只写不读，保存后只显示末四位；
 * 「测试连接」只验证鉴权 / 模型 / 网络，不携带任何行程数据。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import Paper from '@mui/material/Paper';
import { AiConfigProfiles } from '../components/AiConfigProfiles.js';
import { McpAccessCard } from '../components/McpAccessCard.js';
import { AppUpdateCard } from '../components/AppUpdateCard.js';
import { ClientDownloadCard } from '../components/ClientDownloadCard.js';
import { SignOutDialog } from '../components/SignOutDialog.js';
import { RouteLeaveGuard } from '../components/RouteLeaveGuard.js';
import { SyncPanel } from './SyncPanel.js';
import { useSession } from '../session.js';
import { useOnlineServices } from '../services.js';
import type { OnlineAccountDeletionStatus } from '../services.js';
import { formatDateTime } from '../lib/date.js';
import { TaskReturnBar } from '../components/TaskReturnBar.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { returnIntentFromState, returnToSourceEntry, sanitizeReturnTo } from '../lib/navigation.js';

/** 个人管理页。 */
export function AccountPage(): JSX.Element {
  const { session, signOut } = useSession();
  const user = session?.user;
  const services = useOnlineServices();
  const location = useLocation();
  const navigate = useNavigate();
  const locationState =
    location.state && typeof location.state === 'object'
      ? (location.state as { returnTo?: unknown; returnKey?: unknown })
      : null;
  const taskReturnTo = sanitizeReturnTo(locationState?.returnTo);
  const continueTaskState = taskReturnTo
    ? {
        returnTo: taskReturnTo,
        ...(typeof locationState?.returnKey === 'string' ? { returnKey: locationState.returnKey } : {}),
      }
    : undefined;
  const aiCardRef = useRef<HTMLDivElement | null>(null);
  const focusAi = new URLSearchParams(location.search).get('focus') === 'ai';
  const [deletionStatus, setDeletionStatus] = useState<OnlineAccountDeletionStatus | null>(null);
  const [deletionLoading, setDeletionLoading] = useState(false);
  const [deletionLoadError, setDeletionLoadError] = useState<string | null>(null);
  const [deletionSaving, setDeletionSaving] = useState(false);
  const [deletionError, setDeletionError] = useState<string | null>(null);
  const [deletionNotice, setDeletionNotice] = useState<string | null>(null);
  const [deletionTarget, setDeletionTarget] = useState<{ action: 'request' | 'cancel'; userId: string } | null>(null);
  const deletionBusyRef = useRef(false);
  const deletionAction = deletionTarget?.userId === user?.id ? deletionTarget?.action : undefined;
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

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

  useEffect(() => {
    if (!focusAi) return;
    const card = aiCardRef.current;
    if (!card) return;
    card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    const title = card.querySelector<HTMLElement>('.ta-generate-block__title');
    title?.focus?.({ preventScroll: true });
  }, [focusAi, location.key]);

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

  const openDeletionConfirmation = (action: 'request' | 'cancel'): void => {
    if (!user || deletionBusyRef.current) return;
    setDeletionError(null);
    setDeletionTarget({ action, userId: user.id });
  };

  const closeDeletionConfirmation = (): void => {
    if (!deletionBusyRef.current) setDeletionTarget(null);
  };

  const handleDeletion = async (): Promise<void> => {
    const account = services.account;
    if (!account || !deletionAction || !deletionStatus || deletionBusyRef.current) return;
    const requesting = deletionAction === 'request';
    if (requesting ? deletionStatus.status !== 'none' || deletionStatus.blockers.length > 0 : deletionStatus.status !== 'pending') return;
    deletionBusyRef.current = true;
    setDeletionSaving(true);
    setDeletionError(null);
    setDeletionNotice(null);
    try {
      const next = await (requesting ? account.request() : account.cancel());
      setDeletionStatus(next);
      setDeletionTarget(null);
      setDeletionNotice(requesting ? '已提交注销申请，冷静期内可随时撤销。' : '已撤销注销申请，账号保持正常可用。');
    } catch (cause) {
      setDeletionError(cause instanceof Error ? cause.message : String(cause));
      if (requesting) {
        try {
          setDeletionStatus(await account.getStatus());
        } catch {
          // 刷新阻塞项失败不影响展示本次错误。
        }
      }
    } finally {
      deletionBusyRef.current = false;
      setDeletionSaving(false);
    }
  };

  const handleSignOut = async (): Promise<void> => {
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
      setSignOutOpen(false);
    } catch (cause) {
      setSignOutError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <div style={{ maxWidth: 860, margin: '0 auto' }} data-testid="account-page">
      <RouteLeaveGuard shouldBlock={() => deletionBusyRef.current} onBlocked={async () => false} />
      <TaskReturnBar />
      <h1 style={{ margin: '0 0 14px', fontSize: 20 }}>个人管理</h1>

      {user ? (
        <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
          <div style={{ fontWeight: 700, marginBottom: 8 }}>账号信息</div>
          <div className="ta-small" data-testid="account-identity">
            昵称：{user.display_name} · 邮箱：{user.email ?? '未填写'}
            {user.platform_role === 'super_admin' ? ' · 平台超级管理员' : ''}
          </div>
          <Divider sx={{ my: 1.5 }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 200 }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>退出登录</div>
              <div className="ta-small ta-muted" data-testid="account-signout-hint">
                {services.sync
                  ? '暂停同步并撤销本机设备凭证；本机计划、绑定关系与未发送的修改都会保留，重新登录同一账号即可恢复同步。'
                  : '退出后需要重新登录才能访问在线计划与协作内容；服务器上的数据不会被删除。'}
              </div>
            </div>
            <Button
              variant="outlined"
              color="warning"
              size="small"
              onClick={() => {
                setSignOutError(null);
                setSignOutOpen(true);
              }}
              data-testid="account-signout-open"
            >
              退出登录
            </Button>
          </div>
        </Paper>
      ) : null}

      <Paper
        id="ai"
        ref={aiCardRef}
        variant="outlined"
        className={`ta-generate-block ta-scroll-target${focusAi ? ' ta-focus-highlight' : ''}`}
        sx={{ mb: 2 }}
        data-testid="my-ai-card"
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
          testIdPrefix="my-ai"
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
        <div style={{ marginTop: 14, fontSize: 12.5, lineHeight: 1.8 }} className="ta-muted">
          只支持公网 HTTPS 地址。生成时仅发送计划资料（名称、出发地、目的地、日期 / 天数、人数、预算区间、偏好、备注）与你的补充要求，不发送账单、结算或成员账号信息。启用后可到{' '}
          <Link to="/templates?mode=platform" state={continueTaskState}>
            模板生成 → 平台内生成
          </Link>{' '}
          发起。
        </div>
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
              state={continueTaskState}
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
                    onClick={() => openDeletionConfirmation('cancel')}
                    disabled={deletionSaving || !user}
                    data-testid="account-deletion-cancel"
                  >
                    撤销注销申请
                  </Button>
                ) : (
                  <Button
                    variant="outlined"
                    color="error"
                    onClick={() => openDeletionConfirmation('request')}
                    disabled={deletionSaving || !user || deletionStatus.blockers.length > 0}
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

      <SignOutDialog
        open={signOutOpen}
        syncEnabled={Boolean(services.sync)}
        busy={signingOut}
        error={signOutError}
        onClose={() => {
          if (!signingOut) setSignOutOpen(false);
        }}
        onConfirm={() => void handleSignOut()}
      />

      <Dialog open={deletionAction !== undefined} onClose={closeDeletionConfirmation}>
        <DialogTitle>{deletionAction === 'cancel' ? '撤销注销申请？' : '确认申请注销账号？'}</DialogTitle>
        <DialogContent>
          <DialogContentText>
            目标账号：{user?.display_name}{user?.email ? `（${user.email}）` : ''} · 账号 ID：{user?.id}
          </DialogContentText>
          {deletionAction === 'cancel' ? (
            <DialogContentText>撤销后账号保持正常可用，之后仍可重新提交注销申请。</DialogContentText>
          ) : (
            <DialogContentText>
              提交后进入 {deletionStatus?.cooling_off_days ?? 7} 天冷静期，期间可随时撤销申请；
              到期后账号会被匿名化并无法恢复，所有登录态、设备凭证与协作账号链接都会被清除。
              请确认名下计划已转移或彻底删除。
            </DialogContentText>
          )}
          {deletionError ? <Alert severity="error" data-testid="account-deletion-error">{deletionError}</Alert> : null}
        </DialogContent>
        <DialogActions>
          <Button autoFocus onClick={closeDeletionConfirmation} disabled={deletionSaving}>
            {deletionAction === 'cancel' ? '保留申请' : '取消'}
          </Button>
          <Button
            color={deletionAction === 'cancel' ? 'primary' : 'error'}
            onClick={() => void handleDeletion()}
            disabled={deletionSaving || !deletionStatus || (deletionAction === 'cancel'
              ? deletionStatus.status !== 'pending'
              : deletionStatus.status !== 'none' || deletionStatus.blockers.length > 0)}
            data-testid={deletionAction === 'cancel' ? 'account-deletion-cancel-confirm' : 'account-deletion-confirm'}
          >
            {deletionSaving ? '提交中…' : deletionAction === 'cancel' ? '确认撤销' : '确认申请注销'}
          </Button>
        </DialogActions>
      </Dialog>

    </div>
  );
}

export default AccountPage;
