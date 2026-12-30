/**
 * 计划详情页 · 团队 Tab。
 * ---------------------------------------------------------------
 * - 成员管理需要 `member:manage`；分享链接由拥有 `itinerary:export` 的成员创建并管理自己的链接，
 *   `share:manage`（owner/admin）可查看/撤销全部链接（前端裁剪只是体验优化，服务端同样强制）；
 * - 分享内容只含行程（按创建选项可含预算估算），不包含账单明细、结算与成员账目信息。
 */

import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import { BackDialog as Dialog } from '../components/BackOverlays.js';
import { FloatingNotice, FloatingNotices } from '../components/FloatingNotice.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormControl from '@mui/material/FormControl';
import FormHelperText from '@mui/material/FormHelperText';
import FormLabel from '@mui/material/FormLabel';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { loadShareSource } from '../lib/sharePreview.js';
import { PublicShareContent } from '../components/PublicShareContent.js';
import { Icon } from '../components/Icon.js';
import type { OnlinePublicPlanDTO } from '../types/share.js';
import { useActiveRefresh } from '../hooks/useActiveRefresh.js';
import { useOnlineServices } from '../services.js';
import { copyText } from '../lib/clipboard.js';
import { resolveShareUrl } from '../host.js';
import { completeTo } from '../lib/navigation.js';
import { useAppFeature } from '../appCapabilities.js';
import { MEMBER_ROLE_DESCRIPTIONS, MEMBER_ROLE_LABELS } from '../lib/capabilities.js';
import { formatRemaining, parseIsoDate, toIsoDate, todayIso } from '../lib/date.js';
import { money } from '../lib/format.js';
import PlatformDatePicker from '../components/PlatformDatePicker.js';
import type { InvitationResult } from '../types/drafts.js';
import type { Permissions } from '../hooks/usePermissions.js';
import type { ShareMode } from '../types/domain.js';
import type { Member, MemberRole } from '@tripatlas/core/types';
import { MEMBER_ROLES } from '@tripatlas/core/constants';

/**
 * 「改角色」下拉里可指派的角色。
 *
 * **不含 `owner`** —— 把成员提成拥有者属于「转移所有权」这条独立能力，
 * 必须走显式的转移流程，不能通过普通改角色顺带完成。
 */
const ASSIGNABLE_ROLES: readonly MemberRole[] = MEMBER_ROLES.filter((role) => role !== 'owner');

/** 默认分享有效期：今天起 7 天（本地日期 YYYY-MM-DD）。 */
function defaultShareExpiryDate(): string {
  const date = new Date();
  date.setDate(date.getDate() + 7);
  return toIsoDate(date);
}

/** 把「有效期至」日期（本地 YYYY-MM-DD）转成当天 23:59:59 的 ISO 时间；空值表示永久。 */
function shareExpiryToIso(date: string): string | null {
  const parsed = parseIsoDate(date);
  if (!parsed) return null;
  parsed.setHours(23, 59, 59, 999);
  return parsed.toISOString();
}

/** 团队 Tab 属性。 */
export interface TeamTabProps {
  /** 计划 id。 */
  planId: string;
  /** 权限。 */
  permissions: Permissions;
  /** 计划是否已进入同步库（账号成员与所有权写路径关闭，匿名成员走命令）。 */
  syncBound?: boolean;
  /** 当前分区是否可见（保活面板隐藏时为 false）；从隐藏切回可见时重新校验成员与分享链接。 */
  active?: boolean;
}

type BalanceCheck =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'uncertain'; message: string }
  | { status: 'ready'; net: number };

/** 只有成功读取快照后才允许确认；不完整快照可以明确告知风险，但不能引用其金额。 */
function useBalanceCheck(planId: string) {
  const services = useOnlineServices();
  const request = useRef(0);
  const [check, setCheck] = useState<BalanceCheck>({ status: 'loading' });
  const cancel = (): void => { request.current += 1; };
  const read = async (memberId: string | undefined): Promise<void> => {
    const current = ++request.current;
    setCheck({ status: 'loading' });
    try {
      const snapshot = await services.expenses.getSettlementSnapshot(planId);
      if (current !== request.current) return;
      if (!snapshot.complete || !snapshot.balanced) {
        const reasons = [
          !snapshot.complete && '结算尚未包含全部账单',
          !snapshot.balanced && '账单金额未对平',
        ].filter(Boolean);
        setCheck({ status: 'uncertain', message: reasons.join('，') });
      } else {
        const balance = snapshot.balances.find((item) => item.member_id === memberId);
        setCheck({ status: 'ready', net: balance?.net ?? 0 });
      }
    } catch (cause) {
      if (current !== request.current) return;
      setCheck({ status: 'error', message: cause instanceof Error ? cause.message : '读取余额失败' });
    }
  };
  return { check, read, cancel, blocked: check.status === 'loading' || check.status === 'error' };
}

function BalanceNotice({ action, check, name, retry }: {
  action: 'remove' | 'leave'; check: BalanceCheck; name?: string; retry: () => void;
}): JSX.Element {
  const removing = action === 'remove';
  const subject = removing ? `成员「${name}」` : '你';
  const operation = removing ? '移除' : '退出';
  const account = removing ? '成员账目' : '自己的账目';
  if (check.status === 'loading') {
    return <div data-testid={`${action}-balance-loading`} style={{ marginTop: 8 }}>正在核对{account}…</div>;
  }
  if (check.status === 'error') {
    return (
      <div className="ta-notice ta-notice--danger" data-testid={`${action}-balance-error`} style={{ marginTop: 8 }}>
        <div>无法核对{account}：{check.message}</div>
        <Button size="small" variant="outlined" sx={{ mt: 1 }} onClick={retry} data-testid={`${action}-balance-retry`}>
          重试
        </Button>
      </div>
    );
  }
  if (check.status === 'ready' && check.net === 0) {
    return removing ? (
      <div data-testid="remove-member-plain" style={{ marginTop: 8 }}>
        确认将「{name}」移出本计划？移除后对方不再出现在成员列表。
      </div>
    ) : (
      <div data-testid="leave-plan-plain" style={{ marginTop: 8 }}>
        确认退出该计划？退出后将解除账号链接，本机共享副本会在下次同步时清理。
      </div>
    );
  }
  return (
    <div className="ta-notice ta-notice--danger" data-testid={`${action}-balance-warning`} style={{ fontWeight: 600, marginTop: 8 }}>
      {check.status === 'uncertain'
        ? `${check.message}，暂时无法确认${subject}的余额。`
        : `${subject}尚有未结清余额（${check.net < 0 ? `应付 ${money(-check.net)}` : `应收 ${money(check.net)}`}）。`}
      {operation}后账目仍保留，仍可继续结算。
    </div>
  );
}

/** 团队 Tab。 */
export function TeamTab({ planId, permissions, syncBound = false, active = true }: TeamTabProps): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const publicShareEnabled = useAppFeature('publicShare');
  const collaborationEnabled = useAppFeature('collaboration');
  /** 手机端「创建分享链接」选项多，用全屏弹窗避免键盘遮挡。 */
  const isMobile = useMediaQuery('(max-width:768px)');
  const { data: members, reload, error: membersError } = useAsyncData<Member[]>(
    () => services.members.listMembers(planId, { refreshAccountDirectory: true }),
    [planId, services],
    active,
  );
  /** 可查看/导出行程的成员都能创建自己的分享链接；管理角色还能管理全部链接。 */
  const canShare = publicShareEnabled && Boolean(services.share) && permissions.can('itinerary:export');
  const canManageAllShares = permissions.can('share:manage');
  const { data: links, reload: reloadLinks, error: linksError } = useAsyncData(
    () => (canShare && services.share ? services.share.listShareLinks(planId) : Promise.resolve([])),
    [planId, services, canShare],
    canShare,
  );
  // 保活面板从其它分区切回时重新校验成员与分享链接。
  useActiveRefresh(active, () => {
    if (canShare) reloadLinks();
  });
  useEffect(() => {
    const sync = services.sync;
    if (!active || !syncBound || typeof sync?.subscribe !== 'function') return undefined;
    return sync.subscribe((event) => {
      if (event.type === 'binding' || (event.type === 'data-changed' && event.planIds.includes(planId))) void reload();
    });
  }, [active, planId, reload, services.sync, syncBound]);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteRole, setInviteRole] = useState<MemberRole>('participant');
  /** 邀请链接生成结果（提交后展示、可复制；受邀者接受后才成为成员）。 */
  const [inviteResult, setInviteResult] = useState<InvitationResult | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const inviteBusyRef = useRef(false);
  const [sharePlan, setSharePlan] = useState<string | null>(null);
  const shareOpen = sharePlan === planId && canShare && active;
  const [sharePassword, setSharePassword] = useState('');
  const invalidPassword = Boolean(sharePassword && !/^\d{4,6}$/.test(sharePassword));
  const [preview, setPreview] = useState<OnlinePublicPlanDTO | null>(null);
  const source = useAsyncData(() => loadShareSource(services, planId), [services, planId], shareOpen);
  const closeShare = (): void => {
    setPreview(null);
    setSharePassword('');
    setSharePlan(null);
  };
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const shareBusyRef = useRef(false);
  const [shareOptions, setShareOptions] = useState<{
    include_budget: boolean;
    show_members: boolean;
    /** 有效期至（本地 YYYY-MM-DD）；空串 = 永久有效。 */
    expires_date: string;
    /** 链接内容：跟随最新 / 冻结当前版本。 */
    mode: ShareMode;
  }>({
    include_budget: true,
    show_members: false,
    expires_date: defaultShareExpiryDate(),
    mode: 'latest',
  });
  const [copyResult, setCopyResult] = useState<{ url: string; ok: boolean } | null>(null);
  const copyRequest = useRef(0);
  const [revokeError, setRevokeError] = useState<{ linkId: string; message: string; trigger: HTMLButtonElement } | null>(null);
  const revokeAlert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const alert = revokeAlert.current;
    if (!alert || !revokeError || alert.closest('[hidden], [inert]')) return;
    const focused = alert.ownerDocument.activeElement;
    if (focused !== revokeError.trigger && focused !== alert.ownerDocument.body) return;
    alert.focus({ preventScroll: true });
    alert.scrollIntoView?.({ block: 'center' });
  }, [revokeError]);
  /** 刚创建的链接 id（列表刷新后给该行标「新创建」）。 */
  const [createdLinkId, setCreatedLinkId] = useState<string | null>(null);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferTarget, setTransferTarget] = useState<Pick<Member, 'id' | 'display_name'> | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const transferBusyRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** 解绑账号确认弹窗。 */
  const [unlinkTarget, setUnlinkTarget] = useState<Member | null>(null);
  const [unlinkBusy, setUnlinkBusy] = useState(false);
  const [unlinkError, setUnlinkError] = useState<string | null>(null);
  /** 退出计划确认弹窗。 */
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const leaveBalance = useBalanceCheck(planId);
  /** 待移除的成员（打开确认弹窗）；`null` = 关闭。 */
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null);
  const removeBalance = useBalanceCheck(planId);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  /** 已同步计划的匿名成员新增/编辑弹窗。 */
  const [anonymousForm, setAnonymousForm] = useState<{
    mode: 'add' | 'edit';
    memberId: string | null;
    displayName: string;
    role: 'admin' | 'participant';
    seq: string;
    busy: boolean;
    error: string | null;
  } | null>(null);

  const rows = members ?? [];
  // 撤销的链接记录保留在服务端，但不出现在「可用分享链接」列表里。
  const shareLinks = (links ?? []).filter((link) => !link.revoked);
  // 只为当前可见列表中最早到期的链接设置计时器，避免停留期间继续展示过期地址。
  const now = Date.now();
  const nextExpiry = shareLinks.reduce((next, link) => {
    const expiry = link.expires_at ? Date.parse(link.expires_at) : 0;
    return expiry > now ? Math.min(next, expiry) : next;
  }, Infinity);
  const [expiryTick, setExpiryTick] = useState(0);
  useEffect(() => {
    if (!active || !canShare || !Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setExpiryTick((tick) => tick + 1), Math.min(nextExpiry - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [active, canShare, nextExpiry, expiryTick]);
  /** 读取错误（任一数据源失败都提示；无分享权限时不请求分享链接，也不展示其错误）。 */
  const loadError = membersError ?? (canShare ? linksError : null);

  /** 邀请成员：生成邀请链接（不发昵称、不立刻加人）。 */
  const handleInvite = async (): Promise<void> => {
    if (inviteBusyRef.current) return;
    inviteBusyRef.current = true;
    setInviteBusy(true);
    setInviteError(null);
    setInviteResult(null);
    try {
      const result = await services.members.inviteMember(planId, inviteRole);
      setInviteResult(result);
    } catch (cause) {
      setInviteError(cause instanceof Error ? cause.message : '生成邀请链接失败');
    } finally {
      inviteBusyRef.current = false;
      setInviteBusy(false);
    }
  };

  /** 复制邀请链接。 */
  const handleCopyInvite = async (url: string): Promise<void> => {
    const full = resolveShareUrl(url);
    const ok = await copyText(full);
    setNotice(ok ? '邀请链接已复制' : `请手动复制：${full}`);
  };

  /** 修改角色。 */
  const handleRoleChange = async (memberId: string, role: MemberRole): Promise<void> => {
    try {
      await services.members.updateMemberRole(planId, memberId, role);
      if (syncBound) await services.sync?.syncNow({ reason: 'manual' }).catch(() => undefined);
      await reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '修改角色失败');
    }
  };

  const closeRemove = (): void => {
    removeBalance.cancel();
    setRemoveTarget(null);
  };

  const openRemove = (member: Member): void => {
    setRemoveTarget(member);
    setRemoveError(null);
    void removeBalance.read(member.id);
  };

  /** 确认移除成员（仅在已读取余额后允许带 confirm=true 提交）。 */
  const handleRemoveConfirm = async (): Promise<void> => {
    if (!removeTarget || removeBusy || removeBalance.blocked) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      if (removeTarget.is_anonymous && services.members.removeAnonymousMember) {
        await services.members.removeAnonymousMember(planId, removeTarget.id);
      } else {
        await services.members.removeMember(planId, removeTarget.id, true);
      }
      if (syncBound) await services.sync?.syncNow({ reason: 'manual' }).catch(() => undefined);
      closeRemove();
      await reload();
    } catch (cause) {
      setRemoveError(cause instanceof Error ? cause.message : '移除成员失败');
    } finally {
      setRemoveBusy(false);
    }
  };

  /** 保存匿名成员新增/修改（已同步计划走 member.add / member.update）。 */
  const handleSaveAnonymous = async (): Promise<void> => {
    if (!anonymousForm) return;
    const displayName = anonymousForm.displayName.trim();
    if (displayName.length === 0) {
      setAnonymousForm({ ...anonymousForm, error: '请填写显示名' });
      return;
    }
    let seq: number | undefined;
    if (anonymousForm.seq.trim().length > 0) {
      const parsed = Number(anonymousForm.seq);
      if (!Number.isInteger(parsed) || parsed < 0) {
        setAnonymousForm({ ...anonymousForm, error: '排序必须是非负整数' });
        return;
      }
      seq = parsed;
    }
    setAnonymousForm({ ...anonymousForm, busy: true, error: null });
    try {
      if (anonymousForm.mode === 'add') {
        await services.members.addAnonymousMember(planId, {
          displayName,
          role: anonymousForm.role,
          ...(seq !== undefined ? { seq } : {}),
        });
      } else if (anonymousForm.memberId) {
        await services.members.updateAnonymousMember(planId, anonymousForm.memberId, {
          displayName,
          role: anonymousForm.role,
          ...(seq !== undefined ? { seq } : {}),
        });
      }
      setAnonymousForm(null);
      await reload();
    } catch (cause) {
      setAnonymousForm((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              error: cause instanceof Error ? cause.message : '保存匿名成员失败',
            }
          : prev,
      );
    }
  };

  const closeTransfer = (): void => {
    if (!transferBusyRef.current) setTransferOpen(false);
  };

  /** 转移所有权。 */
  const handleTransfer = async (): Promise<void> => {
    if (!transferOpen || !transferTarget || transferBusyRef.current || !permissions.can('plan:transfer')) return;
    transferBusyRef.current = true;
    setTransferBusy(true);
    setTransferError(null);
    try {
      const transfer =
        syncBound && services.members.transferOwnership
          ? services.members.transferOwnership.bind(services.members)
          : services.plans.transferOwnership.bind(services.plans);
      try {
        await transfer(planId, transferTarget.id);
      } catch (cause) {
        setTransferError(cause instanceof Error ? cause.message : String(cause));
        return;
      }
      setNotice('所有权已转移。');
      setTransferOpen(false);
      await reload();
      await permissions.refresh().catch(() => setNotice('所有权已转移，权限刷新失败，请重新打开计划。'));
    } finally {
      transferBusyRef.current = false;
      setTransferBusy(false);
    }
  };

  /** 解绑成员账号链接（保留为匿名成员）。 */
  const handleUnlinkConfirm = async (): Promise<void> => {
    if (!unlinkTarget || !services.members.unlinkMember) return;
    setUnlinkBusy(true);
    setUnlinkError(null);
    try {
      await services.members.unlinkMember(planId, unlinkTarget.id);
      if (syncBound) await services.sync?.syncNow({ reason: 'manual' }).catch(() => undefined);
      setUnlinkTarget(null);
      setNotice('已解除账号链接，该成员保留为匿名成员；对方设备将失去共享副本访问权限。');
      await reload();
    } catch (cause) {
      setUnlinkError(cause instanceof Error ? cause.message : '解绑账号失败');
    } finally {
      setUnlinkBusy(false);
    }
  };

  const closeLeave = (): void => {
    leaveBalance.cancel();
    setLeaveOpen(false);
  };

  const openLeave = (): void => {
    setLeaveOpen(true);
    setLeaveError(null);
    void leaveBalance.read(permissions.myMemberId);
  };

  /** 确认退出计划。 */
  const handleLeaveConfirm = async (): Promise<void> => {
    if (!services.members.leavePlan || !leaveOpen || leaveBusy || leaveBalance.blocked) return;
    setLeaveBusy(true);
    setLeaveError(null);
    try {
      const check = leaveBalance.check;
      await services.members.leavePlan(planId, check.status === 'uncertain' || (check.status === 'ready' && check.net !== 0));
      closeLeave();
      completeTo(navigate, location, '/plans');
      return;
    } catch (cause) {
      setLeaveError(cause instanceof Error ? cause.message : '退出计划失败');
    } finally {
      setLeaveBusy(false);
    }
  };

  /** 打开发布分享链接弹窗（每次重置为推荐默认值）。 */
  const openShareDialog = (): void => {
    setShareOptions({
      include_budget: true,
      show_members: false,
      expires_date: defaultShareExpiryDate(),
      mode: 'latest',
    });
    setShareError(null);
    setSharePlan(planId);
  };

  /** 创建分享链接：成功后只刷新列表并标记新行，不再额外展示重复的链接框。 */
  const handleCreateLink = async (): Promise<void> => {
    if (shareBusyRef.current || invalidPassword || !shareOpen || preview) return;
    shareBusyRef.current = true;
    setShareBusy(true);
    setShareError(null);
    try {
      const created = await services.share.createShareLink(planId, {
        include_budget: shareOptions.include_budget,
        show_members: canManageAllShares ? shareOptions.show_members : false,
        include_notes: true,
        expires_at: shareExpiryToIso(shareOptions.expires_date),
        ...(sharePassword ? { password: sharePassword } : {}),
        mode: shareOptions.mode,
        show_map: true,
      });
      closeShare();
      setCreatedLinkId(created.id);
      setNotice('分享链接已创建');
      await reloadLinks();
    } catch (cause) {
      setShareError(cause instanceof Error ? cause.message : '创建分享链接失败');
    } finally {
      shareBusyRef.current = false;
      setShareBusy(false);
    }
  };

  /** 撤销分享链接。 */
  const handleRevoke = async (linkId: string, trigger: HTMLButtonElement): Promise<void> => {
    setRevokeError(previous => previous?.linkId === linkId ? null : previous);
    try {
      await services.share.revokeShareLink(planId, linkId);
      await reloadLinks();
    } catch (cause) {
      setRevokeError({ linkId, trigger, message: cause instanceof Error ? cause.message : '请重试。' });
    }
  };

  /** 复制链接。 */
  const handleCopy = async (url: string): Promise<void> => {
    const request = ++copyRequest.current;
    setCopyResult(null);
    const ok = await copyText(url);
    if (request === copyRequest.current) setCopyResult({ url, ok });
  };

  return (
    <div className="ta-team-page">
      {notice ? (
        <div className="ta-notice ta-notice--info" data-testid="team-notice">
          {notice}
        </div>
      ) : null}
      {loadError ? (
        <div
          className="ta-notice ta-notice--danger"
          data-testid="team-load-error"
          style={{ display: 'flex', alignItems: 'center', gap: 10 }}
        >
          <span style={{ flex: 1 }}>加载失败：{loadError.message}</span>
          <Button
            size="small"
            variant="outlined"
            onClick={() => {
              void reload();
              if (canShare) void reloadLinks();
            }}
            data-testid="team-load-retry"
          >
            重试
          </Button>
        </div>
      ) : null}
      {syncBound ? (
        <div className="ta-notice ta-notice--info" data-testid="sync-bound-member-notice">
          已同步计划：匿名成员与可离线字段经本地副本同步；
          {collaborationEnabled
            ? '账号成员邀请、角色变更与移除经在线同步命令提交；'
            : '账号成员协作需在线使用，当前离线仅可管理匿名成员；'}
          所有权转移由在线服务端执行计划库迁移。
        </div>
      ) : null}
      <Paper variant="outlined" className="ta-team-card">
        <div className="ta-team-card__head">
          <div className="ta-team-card__title">
            <b>团队与权限</b>
            <Chip size="small" label={`成员 (${rows.filter((m) => m.status === 'active').length})`} />
          </div>
          <div className="ta-team-card__actions">
          {collaborationEnabled && permissions.can('member:manage') ? (
            <Button
              startIcon={<Icon name="users" size={16} />}
              size="small"
              variant="contained"
              onClick={() => {
                setInviteResult(null);
                setInviteError(null);
                setInviteOpen(true);
              }}
              data-testid="invite-member"
            >
              邀请成员
            </Button>
          ) : null}
          {permissions.can('member:manage') ? (
            <Button
              size="small"
              startIcon={<Icon name="plus" size={16} />}
              variant={collaborationEnabled ? 'outlined' : 'contained'}
              onClick={() =>
                setAnonymousForm({
                  mode: 'add',
                  memberId: null,
                  displayName: '',
                  role: 'participant',
                  seq: '',
                  busy: false,
                  error: null,
                })
              }
              data-testid="add-anonymous-member"
            >
              添加匿名成员
            </Button>
          ) : null}
          {canShare ? (
            <Button
              size="small"
              variant="outlined"
              startIcon={<Icon name="link" size={16} />}
              onClick={openShareDialog}
              data-testid="create-share-link"
            >
              分享链接
            </Button>
          ) : null}
          </div>
        </div>

        <div className="ta-team-members">
          {rows.map((member) => {
            /* 拥有者不能被「改角色」（那是转移所有权）；自己也不能改自己的角色 */
            const canManageMember =
              permissions.can('member:manage') &&
              member.id !== permissions.myMemberId &&
              member.role !== 'owner';
            // 匿名成员走匿名成员编辑弹窗（member.update 命令）；账号成员走在线协作的操作条。
            // 不再按 syncBound / 协作开关把匿名成员管理藏起来：有成员管理权限就应可用。
            const showAnonymousActions =
              permissions.can('member:manage') &&
              member.role !== 'owner' &&
              member.status === 'active' &&
              member.is_anonymous === true;
            const showAccountActions =
              canManageMember &&
              member.status === 'active' &&
              collaborationEnabled &&
              !member.is_anonymous;
            return (
              <div
                key={member.id}
                className="ta-memberrow"
                data-testid={`member-row-${member.id}`}
              >
                <div className="ta-memberrow__who">
                  <span className="ta-memberrow__name"><Icon name="user" size={16} />{member.display_name}</span>
                  {member.id === permissions.myMemberId ? (
                    <span className="ta-muted ta-small">（我）</span>
                  ) : null}
                  {member.is_anonymous ? (
                    <Chip size="small" label="匿名" variant="outlined" />
                  ) : null}
                  <Chip size="small" label={MEMBER_ROLE_LABELS[member.role]} variant="outlined" />
                  {member.status !== 'active' ? (
                    <Chip size="small" label="已退出" color="default" />
                  ) : null}
                </div>
                {showAnonymousActions ? (
                  <div className="ta-memberrow__actions">
                    <Button
                      size="small"
                      variant="outlined"
                      onClick={() =>
                        setAnonymousForm({
                          mode: 'edit',
                          memberId: member.id,
                          displayName: member.display_name,
                          role: member.role === 'admin' ? 'admin' : 'participant',
                          seq: member.seq !== undefined ? String(member.seq) : '',
                          busy: false,
                          error: null,
                        })
                      }
                      data-testid={`member-edit-${member.id}`}
                    >
                      编辑
                    </Button>
                    <Button
                      size="small"
                      color="error"
                      onClick={() => void openRemove(member)}
                      data-testid={`member-remove-${member.id}`}
                    >
                      移除
                    </Button>
                  </div>
                ) : showAccountActions ? (
                  <div className="ta-memberrow__actions">
                    <TextField
                      select
                      size="small"
                      label="改角色"
                      value={member.role}
                      onChange={(event) =>
                        void handleRoleChange(member.id, event.target.value as MemberRole)
                      }
                      sx={{
                        width: { xs: 'auto', sm: 110 },
                        flex: { xs: '1 1 auto', sm: 'none' },
                        minWidth: { xs: 0, sm: 110 },
                      }}
                      SelectProps={{
                        inputProps: { 'data-testid': `member-role-${member.id}` },
                      }}
                    >
                      {/* ★ 绝不提供「拥有者」——那是「转移所有权」能力，不是「改角色」 */}
                      {ASSIGNABLE_ROLES.map((role) => (
                        <MenuItem key={role} value={role}>
                          {MEMBER_ROLE_LABELS[role]}
                        </MenuItem>
                      ))}
                    </TextField>
                    {services.members.unlinkMember && !member.is_anonymous ? (
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => {
                          setUnlinkError(null);
                          setUnlinkTarget(member);
                        }}
                        data-testid={`member-unlink-${member.id}`}
                      >
                        解绑账号
                      </Button>
                    ) : null}
                    <Button
                      size="small"
                      color="error"
                      onClick={() => void openRemove(member)}
                      data-testid={`member-remove-${member.id}`}
                    >
                      移除
                    </Button>
                  </div>
                ) : null}
                {member.id === permissions.myMemberId &&
                member.status === 'active' &&
                member.role !== 'owner' &&
                services.members.leavePlan ? (
                  <div className="ta-memberrow__actions">
                    <Button
                      size="small"
                      color="error"
                      variant="outlined"
                      onClick={() => void openLeave()}
                      data-testid="leave-plan"
                    >
                      退出计划
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="ta-notice ta-notice--info ta-team-note">
          权限说明：
          {MEMBER_ROLE_DESCRIPTIONS.owner}；
          {MEMBER_ROLE_DESCRIPTIONS.admin}；
          {MEMBER_ROLE_DESCRIPTIONS.participant}。
        </div>
        {permissions.can('plan:transfer') && (
          <div className="ta-team-card__ownership">
            <b>计划所有权</b>
            <Button size="small" color="error" onClick={() => {
              if (transferBusyRef.current) return;
              setTransferTarget(null);
              setTransferError(null);
              setTransferOpen(true);
            }} data-testid="transfer-ownership">转移所有权</Button>
          </div>
        )}
      </Paper>

      {canShare ? (
      <Paper variant="outlined" className="ta-team-card" data-testid="share-links-section">
        <b>分享链接</b>
        {active && copyResult?.ok ? (
          <FloatingNotices>
            <FloatingNotice open tone="success" onClose={() => setCopyResult(null)}>分享链接已复制</FloatingNotice>
          </FloatingNotices>
        ) : null}
        <div className="ta-small ta-muted ta-team-card__hint">
          {canManageAllShares
            ? '你可以查看和撤销本计划的全部分享链接。'
            : '这里只显示你创建的分享链接。'}
        </div>
        <div className="ta-team-share-list">
          {shareLinks.length === 0 ? (
            <div className="ta-small ta-muted">还没有分享链接。</div>
          ) : null}
          {shareLinks.map((link) => {
            const url = link.token ? resolveShareUrl(`/s/${link.token}`) : '';
            const remaining = link.expires_at ? formatRemaining(link.expires_at, now) : '';
            const expired = Boolean(link.expires_at && Date.parse(link.expires_at) <= now);
            const full = link.max_views != null && link.max_views > 0 && link.view_count >= link.max_views;
            const canCopy = Boolean(url) && !expired && !full;
            const expiryText =
              remaining === '' ? '永久' : expired ? '已过期' : `剩余 ${remaining}`;
            const creatorName = canManageAllShares && link.created_by
              ? rows.find((member) => member.id === link.created_by)?.display_name ?? ''
              : '';
            const configText = [
              link.include_budget ? '含预算估算' : '不含预算',
              link.show_members ? '含成员名单' : '不含成员名单',
              link.include_notes ? '含备注' : '不含备注',
              link.mode === 'frozen' ? '冻结版本' : '跟随最新',
              link.show_map === false ? '不显示地图' : '显示地图',
              ...(link.has_password && canCopy ? ['需密码，请另行告知对方'] : []),
              ...(creatorName ? [`创建者：${creatorName}`] : []),
            ].join(' · ');
            return (
              <div
                key={link.id}
                className="ta-sharelinkrow"
                data-testid={`share-link-${link.id}`}
              >
                <div className="ta-sharelinkrow__status">
                  <div>
                    {expired ? '已过期（不可访问）' : full ? '已达访问上限（不可访问）' : `生效中 · ${expiryText}`}
                    {link.id === createdLinkId ? (
                      <span
                        className="ta-small"
                        data-testid="share-link-new-badge"
                        style={{ marginLeft: 6 }}
                      >
                        · 新创建
                      </span>
                    ) : null}
                  </div>
                  <div
                    className="ta-small ta-muted"
                    data-testid={`share-link-config-${link.id}`}
                  >
                    {configText}
                  </div>
                </div>
                {canCopy ? (
                  <code className="ta-sharelinkrow__url" title={url} style={{ userSelect: 'all' }}>{url}</code>
                ) : (
                  <span className="ta-small ta-muted ta-sharelinkrow__url ta-sharelinkrow__note">
                    {expired || full ? '如需继续分享，请创建并发送新链接。' : '无法取回原链接。撤销后旧链接失效，新链接需重新发送。'}
                  </span>
                )}
                <div className="ta-sharelinkrow__actions">
                  {canCopy ? (
                    <Button size="small" onClick={() => void handleCopy(url)}>复制</Button>
                  ) : null}
                  <Button size="small" color="error" onClick={event => void handleRevoke(link.id, event.currentTarget)}>撤销</Button>
                </div>
                {revokeError?.linkId === link.id ? (
                  <div ref={revokeAlert} role="alert" tabIndex={-1} className="ta-sharelinkrow__status ta-small">
                    撤销分享链接失败：{revokeError.message}
                  </div>
                ) : null}
                {canCopy && copyResult?.url === url && !copyResult.ok ? (
                  <div role="alert" className="ta-sharelinkrow__status ta-small">复制失败，请重试或手动复制。</div>
                ) : null}
              </div>
            );
          })}
        </div>
        <div className="ta-notice ta-notice--info ta-team-note">
          ⓘ 分享内容按创建选项展示，不包含账单明细、结算与成员账目信息。链接撤销后立即失效并从列表移除。
        </div>
      </Paper>
      ) : null}

      {/* 已同步计划的匿名成员新增 / 编辑（member.add / member.update） */}
      <Dialog
        open={anonymousForm !== null}
        onClose={() => {
          if (!anonymousForm?.busy) setAnonymousForm(null);
        }}
        maxWidth="xs"
        fullWidth
        data-testid="anonymous-member-dialog"
      >
        <DialogTitle>{anonymousForm?.mode === 'edit' ? '编辑匿名成员' : '添加匿名成员'}</DialogTitle>
        <DialogContent>
          <div style={{ display: 'grid', gap: 12, marginTop: 8 }}>
            <TextField
              label="显示名"
              value={anonymousForm?.displayName ?? ''}
              onChange={(event) =>
                setAnonymousForm((prev) =>
                  prev ? { ...prev, displayName: event.target.value, error: null } : prev,
                )
              }
              fullWidth
              inputProps={{ 'data-testid': 'anonymous-member-name' }}
            />
            <TextField
              select
              label="角色"
              value={anonymousForm?.role ?? 'participant'}
              onChange={(event) =>
                setAnonymousForm((prev) =>
                  prev
                    ? { ...prev, role: event.target.value as 'admin' | 'participant', error: null }
                    : prev,
                )
              }
              fullWidth
              SelectProps={{ inputProps: { 'data-testid': 'anonymous-member-role' } }}
            >
              {ASSIGNABLE_ROLES.map((role) => (
                <MenuItem key={role} value={role}>
                  {MEMBER_ROLE_LABELS[role]}
                </MenuItem>
              ))}
            </TextField>
            <TextField
              label="排序序号（可选，越小越靠前）"
              value={anonymousForm?.seq ?? ''}
              onChange={(event) =>
                setAnonymousForm((prev) =>
                  prev ? { ...prev, seq: event.target.value, error: null } : prev,
                )
              }
              fullWidth
              inputProps={{ 'data-testid': 'anonymous-member-seq', inputMode: 'numeric' }}
            />
            {anonymousForm?.error ? (
              <div className="ta-notice ta-notice--danger" data-testid="anonymous-member-error">
                {anonymousForm.error}
              </div>
            ) : null}
          </div>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => setAnonymousForm(null)}
            disabled={anonymousForm?.busy}
            data-testid="anonymous-member-cancel"
          >
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleSaveAnonymous()}
            disabled={anonymousForm?.busy}
            data-testid="anonymous-member-save"
          >
            {anonymousForm?.busy ? '保存中…' : '保存'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 邀请成员：选角色 → 生成邀请链接 → 复制发送（对方登录后通过链接加入） */}
      <Dialog
        open={inviteOpen}
        onClose={() => {
          if (!inviteBusy) setInviteOpen(false);
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle>邀请成员</DialogTitle>
        <DialogContent>
          <div style={{ display: 'grid', gap: 12, marginTop: 8 }}>
            <TextField
              select
              label="角色"
              value={inviteRole}
              onChange={(event) => {
                setInviteRole(event.target.value as MemberRole);
                setInviteResult(null);
                setInviteError(null);
              }}
              fullWidth
              disabled={inviteBusy}
              data-testid="invite-role"
            >
              {ASSIGNABLE_ROLES.map((role) => (
                <MenuItem key={role} value={role}>
                  {MEMBER_ROLE_LABELS[role]}
                </MenuItem>
              ))}
            </TextField>
            <div className="ta-small ta-muted">
              对方登录后通过链接接受邀请，才会加入计划。更改角色后请重新生成链接，已生成的链接仍按原角色邀请。
            </div>
            {inviteError ? (
              <div
                className="ta-notice ta-notice--danger"
                role="alert"
                data-testid="invite-error"
              >
                {inviteError}
              </div>
            ) : null}
            {inviteResult ? (
              <div className="ta-notice ta-notice--info ta-notice--stack" data-testid="invite-link">
                <div className="ta-notice__body" style={{ wordBreak: 'break-all' }}>
                  {inviteResult.url}
                </div>
                <div className="ta-notice__actions">
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => void handleCopyInvite(inviteResult.url)}
                    data-testid="copy-invite-link"
                  >
                    复制链接
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setInviteOpen(false)} disabled={inviteBusy} data-testid="invite-close">
            关闭
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleInvite()}
            disabled={inviteBusy}
            data-testid="generate-invite-link"
          >
            {inviteBusy ? '生成中…' : '生成邀请链接'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 移除成员确认（未结清余额强提示 + 二次确认） */}
      <Dialog
        open={removeTarget !== null}
        onClose={() => {
          if (!removeBusy) closeRemove();
        }}
        maxWidth="xs"
        fullWidth
        data-testid="remove-member-dialog"
      >
        <DialogTitle>移除成员</DialogTitle>
        <DialogContent>
          <BalanceNotice
            action="remove"
            check={removeBalance.check}
            name={removeTarget?.display_name}
            retry={() => { if (removeTarget) openRemove(removeTarget); }}
          />
          {removeError ? (
            <div
              className="ta-notice ta-notice--danger"
              data-testid="remove-member-error"
              style={{ marginTop: 10 }}
            >
              {removeError}
            </div>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => closeRemove()}
            disabled={removeBusy}
            data-testid="remove-cancel"
          >
            取消
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void handleRemoveConfirm()}
            disabled={removeBusy || removeBalance.blocked}
            data-testid="remove-confirm"
          >
            {removeBusy ? '移除中…' : '确认移除'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 解绑成员账号链接确认 */}
      <Dialog
        open={unlinkTarget !== null}
        onClose={() => {
          if (!unlinkBusy) setUnlinkTarget(null);
        }}
        maxWidth="xs"
        fullWidth
        data-testid="unlink-member-dialog"
      >
        <DialogTitle>解绑账号链接</DialogTitle>
        <DialogContent>
          <div style={{ marginTop: 8 }}>
            确认解除「{unlinkTarget?.display_name}」的账号链接？成员档案、角色与账目引用会保留为匿名成员，
            对方及其所有设备的共享副本访问权限将立即失效。
          </div>
          {unlinkError ? (
            <div className="ta-notice ta-notice--danger" data-testid="unlink-member-error" style={{ marginTop: 10 }}>
              {unlinkError}
            </div>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => setUnlinkTarget(null)}
            disabled={unlinkBusy}
            data-testid="unlink-cancel"
          >
            取消
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void handleUnlinkConfirm()}
            disabled={unlinkBusy}
            data-testid="unlink-confirm"
          >
            {unlinkBusy ? '解绑中…' : '确认解绑'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 退出计划确认（未结清余额强提示 + 二次确认） */}
      <Dialog
        open={leaveOpen}
        onClose={() => {
          if (!leaveBusy) closeLeave();
        }}
        maxWidth="xs"
        fullWidth
        data-testid="leave-plan-dialog"
      >
        <DialogTitle>退出计划</DialogTitle>
        <DialogContent>
          <BalanceNotice action="leave" check={leaveBalance.check} retry={openLeave} />
          {leaveError ? (
            <div className="ta-notice ta-notice--danger" data-testid="leave-plan-error" style={{ marginTop: 10 }}>
              {leaveError}
            </div>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            onClick={closeLeave}
            disabled={leaveBusy}
            data-testid="leave-cancel"
          >
            取消
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void handleLeaveConfirm()}
            disabled={leaveBusy || leaveBalance.blocked}
            data-testid="leave-confirm"
          >
            {leaveBusy ? '退出中…' : '确认退出'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 转移所有权 */}
      <Dialog open={transferOpen} onClose={closeTransfer} maxWidth="xs" fullWidth>
        <DialogTitle>转移所有权</DialogTitle>
        <DialogContent>
          <TextField
            select
            label="新的拥有者"
            value={transferTarget?.id ?? ''}
            onChange={(event) => {
              if (transferBusyRef.current) return;
              const member = rows.find((row) => row.id === event.target.value);
              setTransferTarget(member ? { id: member.id, display_name: member.display_name } : null);
              setTransferError(null);
            }}
            disabled={transferBusy}
            fullWidth
            style={{ marginTop: 8 }}
            data-testid="transfer-target"
          >
            {rows
              .filter((member) => member.status === 'active' && member.role !== 'owner')
              .map((member) => (
                <MenuItem key={member.id} value={member.id}>
                  {member.display_name}
                </MenuItem>
              ))}
          </TextField>
          <div className="ta-small ta-muted" style={{ marginTop: 10 }}>
            转移后，<strong style={{ overflowWrap: 'anywhere' }}>{transferTarget?.display_name || '对方'}</strong>成为拥有者，你降为管理。转移不可撤销。
          </div>
          {transferError !== null ? (
            <div className="ta-notice ta-notice--danger" role="alert">转移所有权失败：{transferError}</div>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button autoFocus disabled={transferBusy} onClick={closeTransfer}>取消</Button>
          <Button
            variant="contained"
            disabled={!transferTarget || transferBusy}
            onClick={() => void handleTransfer()}
            data-testid="transfer-confirm"
          >
            {transferBusy ? '转移中…' : '确认转移'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 创建分享链接 */}
      <Dialog
        open={shareOpen && !preview}
        onClose={() => {
          if (!shareBusy) closeShare();
        }}
        maxWidth="xs"
        fullWidth
        fullScreen={isMobile}
        PaperProps={{ className: 'ta-share-dialog' }}
        data-testid="share-link-dialog"
      >
        <DialogTitle>创建分享链接</DialogTitle>
        <DialogContent>
          <fieldset disabled={shareBusy} style={{ display: 'grid', gap: 8, margin: '8px 0 0', padding: 0, border: 0, minWidth: 0 }}>
            <FormControl>
              <FormLabel sx={{ fontSize: 12.5 }}>链接内容</FormLabel>
              <RadioGroup
                row
                value={shareOptions.mode}
                onChange={(event) =>
                  setShareOptions((prev) => ({ ...prev, mode: event.target.value as ShareMode }))
                }
              >
                <FormControlLabel
                  value="latest"
                  control={<Radio size="small" inputProps={{ 'data-testid': 'share-mode-latest' } as Record<string, string>} />}
                  label="跟随最新"
                />
                <FormControlLabel
                  value="frozen"
                  control={<Radio size="small" inputProps={{ 'data-testid': 'share-mode-frozen' } as Record<string, string>} />}
                  label="冻结当前版本"
                />
              </RadioGroup>
            </FormControl>
            <FormControlLabel
              control={
                <Checkbox
                  checked={shareOptions.include_budget}
                  onChange={(event) =>
                    setShareOptions((prev) => ({ ...prev, include_budget: event.target.checked }))
                  }
                  inputProps={{ 'data-testid': 'share-include-budget' } as Record<string, string>}
                />
              }
              label="包含预算估算（标注「非实际支出」）"
            />
            {canManageAllShares ? (
              <>
                <FormControlLabel
                  sx={{ mb: 0 }}
                  control={
                    <Checkbox
                      checked={shareOptions.show_members}
                      onChange={(event) =>
                        setShareOptions((prev) => ({ ...prev, show_members: event.target.checked }))
                      }
                      inputProps={{ 'data-testid': 'share-show-members' } as Record<string, string>}
                    />
                  }
                  label="显示同行人名单（只含昵称）"
                />
                <FormHelperText sx={{ mt: 0 }}>
                  {shareOptions.show_members
                    ? `分享页会显示：${rows
                        .filter((member) => member.status === 'active')
                        .map((member) => member.display_name)
                        .join('、') || '（暂无同行人）'}`
                    : '默认不公开同行人昵称；勾选后所有拿到链接的人都能看到。'}
                </FormHelperText>
              </>
            ) : null}
            <Paper variant="outlined" sx={{ p: 1.5, mb: 1, display: 'grid', gap: 1, bgcolor: 'action.hover' }}>
              <div className="ta-small" aria-live="polite" data-testid="share-scope">
                <strong>分享范围：</strong>
                {shareOptions.mode === 'frozen'
                  ? `对方看到的是创建链接时的行程${source.data && !source.loading && !source.error ? `（当前：${source.data.version}）` : ''}，之后的行程改动不会展示。`
                  : '对方看到的是最新行程，之后的行程改动也会展示给对方。'}
                {shareOptions.include_budget ? '包含预算估算' : '不含预算估算'}，
                {canManageAllShares && shareOptions.show_members ? '显示同行人昵称' : '隐藏同行人昵称'}，不含账单。
              </div>
              {source.loading ? <span role="status" className="ta-small">正在读取行程…</span>
                : source.error || !source.data || (canManageAllShares && shareOptions.show_members && membersError) ? (
                  <div role="alert" className="ta-small">
                    {source.error ? '无法读取行程。' : !source.data ? '请先完成同步并处理冲突，再预览。' : '无法读取同行人名单。'}
                    <Button size="small" onClick={() => { void source.reload(); if (membersError) void reload(); }}>重试</Button>
                  </div>
                ) : (
                  <Button variant="outlined" data-testid="share-preview" disabled={shareBusy || (shareOptions.show_members && !members)}
                    onClick={() => {
                      const roster = canManageAllShares && shareOptions.show_members
                        ? rows.filter((member) => member.status === 'active').map((member) => member.display_name)
                        : null;
                      if (source.data) setPreview(source.data.project(shareOptions.include_budget, roster));
                    }}>
                    预览对方看到的内容
                  </Button>
                )}
            </Paper>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <PlatformDatePicker
                  label="有效期至"
                  value={shareOptions.expires_date}
                  onChange={(value) =>
                    setShareOptions((prev) => ({ ...prev, expires_date: value }))
                  }
                  min={todayIso()}
                  helperText={
                    shareOptions.expires_date
                      ? '默认 7 天后过期；可点右侧「设为永久」清空。'
                      : '已清空：链接永久有效。'
                  }
                  testId="share-expires-date"
                />
              </div>
              {shareOptions.expires_date ? (
                <Button
                  size="small"
                  variant="text"
                  onClick={() =>
                    setShareOptions((prev) => ({ ...prev, expires_date: '' }))
                  }
                  sx={{ mt: 0.75, flex: 'none' }}
                  className="ta-hit-area"
                  data-testid="share-expires-permanent"
                >
                  设为永久
                </Button>
              ) : null}
            </div>
            <TextField size="small" type="password" label="访问密码（可选）" autoComplete="new-password"
              value={sharePassword} onChange={(event) => setSharePassword(event.target.value)}
              inputProps={{ inputMode: 'numeric' }} error={invalidPassword}
              helperText={invalidPassword ? '请输入 4 至 6 位数字。' : '4 至 6 位数字，留空则无需密码。设置后请另行告知对方密码。'} />
            {shareError ? (
              <div
                className="ta-notice ta-notice--danger"
                role="alert"
                data-testid="share-create-error"
              >
                {shareError}
              </div>
            ) : null}
          </fieldset>
        </DialogContent>
        <DialogActions>
          <Button
            onClick={closeShare}
            disabled={shareBusy}
            data-testid="share-cancel"
          >
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleCreateLink()}
            disabled={shareBusy || invalidPassword}
            data-testid="share-submit"
          >
            {shareBusy ? '创建中…' : '创建'}
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={shareOpen && Boolean(preview) && (!preview?.public_meta.show_members || canManageAllShares)}
        onClose={() => setPreview(null)} fullScreen data-testid="share-preview-dialog"
        PaperProps={{ className: 'ta-share-dialog' }}>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 2, px: 2, pb: 1 }}>
          <Button onClick={() => setPreview(null)} data-testid="share-preview-back">返回设置</Button>
          <span className="ta-small">分享预览 · 尚未创建链接</span>
        </DialogTitle>
        {preview ? <PublicShareContent data={preview} locked={Boolean(sharePassword)} /> : null}
      </Dialog>
    </div>
  );
}

export default TeamTab;
