/**
 * 平台管理 · 访问控制（仅超级管理员可见）。
 * ---------------------------------------------------------------
 * - 注册策略：开放注册 / 仅限邀请 / 禁止注册 + 注册邮箱验证开关；
 * - 邮件服务：SMTP 主机、端口、加密方式、账号、密码（只写不读）、发件人；
 *   保存配置不会直接验证，需发送测试邮件成功后才算已验证；修改配置或测试失败会作废验证；
 * - 邮箱验证开关只有邮件服务已验证时才能开启；禁止注册时保留开关但标注不生效；
 * - 注册邀请链接：备注、有效期预设（1/7/30 天或自定义）、名额上限、吊销、查看注册账号；
 *   完整邀请链接只在创建成功时显示一次。
 */
import { useCallback, useEffect, useState, type InputHTMLAttributes } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import { copyText } from '../lib/clipboard.js';
import { formatDateTime } from '../lib/date.js';
import { resolveShareUrl } from '../host.js';
import { useOnlineServices } from '../services.js';
import { useSession } from '../session.js';
import type {
  OnlineCreatedInviteLink,
  OnlineInviteLinkStatus,
  OnlineInviteLinkUserView,
  OnlineInviteLinkView,
  OnlineMailConfigView,
  OnlineMailSecureMode,
  OnlinePagedResult,
  OnlineRegistrationMode,
  OnlineRegistrationPolicyView,
} from '../services.js';

const PAGE_SIZE = 20;

const STATUS_LABEL: Record<OnlineInviteLinkStatus, string> = {
  valid: '有效',
  used_up: '已用完',
  expired: '已过期',
  revoked: '已吊销',
  paused: '已暂停',
};

const STATUS_COLOR: Record<
  OnlineInviteLinkStatus,
  'success' | 'default' | 'error' | 'warning' | 'info'
> = {
  valid: 'success',
  used_up: 'default',
  expired: 'default',
  revoked: 'error',
  paused: 'warning',
};

const MODE_HINT: Record<OnlineRegistrationMode, string> = {
  open: '任何访客都可以注册；携带有效邀请链接注册时会记录来源并占用名额。',
  invite_only: '必须使用有效邀请链接才能注册；已有账号登录不受影响。',
  closed: '暂停所有新账号注册；已有邀请链接会显示为「已暂停」但不会被销毁，恢复后继续有效。',
};

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 平台访问控制设置。 */
export function AdminAccessSettings(): JSX.Element {
  const services = useOnlineServices();
  const admin = services.admin;
  const { session } = useSession();

  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // ── 注册策略 ──────────────────────────────────────────────────────────
  const [policy, setPolicy] = useState<OnlineRegistrationPolicyView | null>(null);
  const [policyMode, setPolicyMode] = useState<OnlineRegistrationMode>('open');
  const [policyEmailVerification, setPolicyEmailVerification] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyNotice, setPolicyNotice] = useState<string | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);

  // ── 邮件服务配置 ──────────────────────────────────────────────────────
  const [mailConfig, setMailConfig] = useState<OnlineMailConfigView | null>(null);
  const [mailHost, setMailHost] = useState('');
  const [mailPort, setMailPort] = useState('587');
  const [mailSecure, setMailSecure] = useState<OnlineMailSecureMode>('starttls');
  const [mailUsername, setMailUsername] = useState('');
  const [mailPassword, setMailPassword] = useState('');
  const [mailFromName, setMailFromName] = useState('');
  const [mailFromAddress, setMailFromAddress] = useState('');
  const [mailTestTo, setMailTestTo] = useState(session?.user.email ?? '');
  const [mailBusy, setMailBusy] = useState(false);
  const [mailTestBusy, setMailTestBusy] = useState(false);
  const [mailNotice, setMailNotice] = useState<string | null>(null);
  const [mailError, setMailError] = useState<string | null>(null);

  // ── 邀请链接 ──────────────────────────────────────────────────────────
  const [inviteLinks, setInviteLinks] = useState<OnlinePagedResult<OnlineInviteLinkView> | null>(null);
  const [invitePage, setInvitePage] = useState(1);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const [inviteNote, setInviteNote] = useState('');
  const [inviteExpiryPreset, setInviteExpiryPreset] = useState<'1' | '7' | '30' | 'custom'>('7');
  const [inviteExpiryCustom, setInviteExpiryCustom] = useState('14');
  const [inviteMaxUses, setInviteMaxUses] = useState('10');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [createdInvite, setCreatedInvite] = useState<OnlineCreatedInviteLink | null>(null);
  const [createdCopyNotice, setCreatedCopyNotice] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<OnlineInviteLinkView | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  // ── 查看通过邀请链接注册的账号 ────────────────────────────────────────
  const [usersLink, setUsersLink] = useState<OnlineInviteLinkView | null>(null);
  const [usersPage, setUsersPage] = useState(1);
  const [usersData, setUsersData] = useState<OnlinePagedResult<OnlineInviteLinkUserView> | null>(null);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);

  const applyPolicy = useCallback((next: OnlineRegistrationPolicyView): void => {
    setPolicy(next);
    setPolicyMode(next.mode);
    setPolicyEmailVerification(next.email_verification_enabled);
  }, []);

  const fillMailForm = useCallback((next: OnlineMailConfigView): void => {
    setMailHost(next.host);
    setMailPort(String(next.port || 587));
    setMailSecure(next.secure);
    setMailUsername(next.username);
    setMailPassword('');
    setMailFromName(next.from_name);
    setMailFromAddress(next.from_address);
  }, []);

  const loadLinks = useCallback(
    async (pageNo: number): Promise<void> => {
      if (!admin.listInviteLinks) return;
      setInviteLoading(true);
      try {
        setInviteLinks(await admin.listInviteLinks({ page: pageNo, pageSize: PAGE_SIZE }));
        setInviteError(null);
      } catch (cause) {
        setInviteError(errorMessage(cause));
      } finally {
        setInviteLoading(false);
      }
    },
    [admin],
  );

  const refreshPolicy = useCallback(async (): Promise<void> => {
    if (!admin.getRegistrationPolicy) return;
    try {
      applyPolicy(await admin.getRegistrationPolicy());
    } catch {
      // 保留当前展示，下一次手动保存 / 刷新会重新同步。
    }
  }, [admin, applyPolicy]);

  const loadAll = useCallback(async (): Promise<void> => {
    setInitialLoading(true);
    setLoadError(null);
    try {
      if (!admin.getRegistrationPolicy || !admin.getMailConfig || !admin.listInviteLinks) {
        throw new Error('当前宿主不支持访问控制管理');
      }
      const [policyView, mailView, links] = await Promise.all([
        admin.getRegistrationPolicy(),
        admin.getMailConfig(),
        admin.listInviteLinks({ page: 1, pageSize: PAGE_SIZE }),
      ]);
      applyPolicy(policyView);
      setMailConfig(mailView);
      fillMailForm(mailView);
      setInviteLinks(links);
      setInvitePage(1);
    } catch (cause) {
      setLoadError(errorMessage(cause));
    } finally {
      setInitialLoading(false);
    }
  }, [admin, applyPolicy, fillMailForm]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // ── 保存注册策略 ──────────────────────────────────────────────────────
  const savePolicy = async (): Promise<void> => {
    setPolicyNotice(null);
    setPolicyError(null);
    if (policyEmailVerification && !mailConfig?.verified) {
      setPolicyError('请先配置邮件服务并发送测试邮件，验证通过后才能开启邮箱验证。');
      return;
    }
    if (!admin.saveRegistrationPolicy) {
      setPolicyError('当前宿主不支持保存注册策略');
      return;
    }
    setPolicyBusy(true);
    try {
      const saved = await admin.saveRegistrationPolicy({
        mode: policyMode,
        email_verification_enabled: policyEmailVerification,
      });
      applyPolicy(saved);
      setPolicyNotice('注册策略已保存。');
      await loadLinks(invitePage);
    } catch (cause) {
      setPolicyError(errorMessage(cause));
    } finally {
      setPolicyBusy(false);
    }
  };

  // ── 保存邮件配置 / 发送测试邮件 ────────────────────────────────────────
  const saveMail = async (): Promise<void> => {
    setMailNotice(null);
    setMailError(null);
    const port = Number(mailPort);
    if (!mailHost.trim()) {
      setMailError('请填写 SMTP 主机。');
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setMailError('SMTP 端口必须是 1–65535 的整数。');
      return;
    }
    if (!mailUsername.trim()) {
      setMailError('请填写 SMTP 账号。');
      return;
    }
    if (!mailConfig?.has_password && !mailPassword) {
      setMailError('请填写 SMTP 密码。');
      return;
    }
    if (!mailFromName.trim()) {
      setMailError('请填写发件人名称。');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailFromAddress.trim())) {
      setMailError('发件人邮箱格式不正确。');
      return;
    }
    if (!admin.saveMailConfig) {
      setMailError('当前宿主不支持保存邮件服务配置');
      return;
    }
    setMailBusy(true);
    try {
      const saved = await admin.saveMailConfig({
        host: mailHost.trim(),
        port,
        secure: mailSecure,
        username: mailUsername.trim(),
        ...(mailPassword ? { password: mailPassword } : {}),
        from_name: mailFromName.trim(),
        from_address: mailFromAddress.trim(),
      });
      setMailConfig(saved);
      fillMailForm(saved);
      setMailNotice('邮件服务配置已保存。请发送测试邮件验证配置后才能开启邮箱验证。');
      await refreshPolicy();
    } catch (cause) {
      setMailError(errorMessage(cause));
      await refreshPolicy();
    } finally {
      setMailBusy(false);
    }
  };

  const sendTestMail = async (): Promise<void> => {
    setMailNotice(null);
    setMailError(null);
    const to = mailTestTo.trim();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      setMailError('请填写用于接收测试邮件的邮箱地址。');
      return;
    }
    if (!mailConfig?.configured) {
      setMailError('请先保存邮件服务配置，再发送测试邮件。');
      return;
    }
    if (!admin.testMailConfig) {
      setMailError('当前宿主不支持测试邮件服务');
      return;
    }
    setMailTestBusy(true);
    try {
      const updated = await admin.testMailConfig(to);
      setMailConfig(updated);
      setMailNotice('测试邮件已发送成功，邮件服务验证通过，可以开启邮箱验证。');
      await refreshPolicy();
    } catch (cause) {
      setMailConfig((prev) => (prev ? { ...prev, verified: false, verified_at: null } : prev));
      setMailError(errorMessage(cause));
      await refreshPolicy();
    } finally {
      setMailTestBusy(false);
    }
  };

  // ── 创建 / 吊销邀请链接 ────────────────────────────────────────────────
  const createInvite = async (): Promise<void> => {
    setInviteNotice(null);
    setInviteError(null);
    setCreatedInvite(null);
    setCreatedCopyNotice(null);
    const days = inviteExpiryPreset === 'custom' ? Number(inviteExpiryCustom) : Number(inviteExpiryPreset);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      setInviteError('有效期必须是 1–365 天的整数。');
      return;
    }
    const maxUses = Number(inviteMaxUses);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100_000) {
      setInviteError('可注册人数必须是 1–100000 的整数。');
      return;
    }
    if (!admin.createInviteLink) {
      setInviteError('当前宿主不支持创建邀请链接');
      return;
    }
    setInviteBusy(true);
    try {
      const created = await admin.createInviteLink({
        ...(inviteNote.trim() ? { note: inviteNote.trim() } : {}),
        expires_in_days: days,
        max_uses: maxUses,
      });
      setCreatedInvite(created);
      setInviteNote('');
      setInviteNotice('邀请链接已创建。完整链接只显示这一次，请立即复制。');
      setInvitePage(1);
      await loadLinks(1);
    } catch (cause) {
      setInviteError(errorMessage(cause));
    } finally {
      setInviteBusy(false);
    }
  };

  const confirmRevoke = async (): Promise<void> => {
    if (!revokeTarget) return;
    setInviteNotice(null);
    setInviteError(null);
    if (!admin.revokeInviteLink) {
      setInviteError('当前宿主不支持吊销邀请链接');
      setRevokeTarget(null);
      return;
    }
    setRevokeBusy(true);
    try {
      await admin.revokeInviteLink(revokeTarget.id);
      setRevokeTarget(null);
      setInviteNotice('邀请链接已吊销，立即失效。');
      await loadLinks(invitePage);
    } catch (cause) {
      setInviteError(errorMessage(cause));
    } finally {
      setRevokeBusy(false);
    }
  };

  const changeInvitePage = (next: number): void => {
    setInvitePage(next);
    setInviteError(null);
    void loadLinks(next);
  };

  // ── 查看邀请链接注册账号 ────────────────────────────────────────────────
  const loadInviteUsers = async (linkId: string, pageNo: number): Promise<void> => {
    if (!admin.listInviteLinkUsers) {
      setUsersError('当前宿主不支持查看邀请注册账号');
      return;
    }
    setUsersLoading(true);
    setUsersError(null);
    try {
      setUsersData(await admin.listInviteLinkUsers(linkId, { page: pageNo, pageSize: PAGE_SIZE }));
    } catch (cause) {
      setUsersError(errorMessage(cause));
    } finally {
      setUsersLoading(false);
    }
  };

  const openInviteUsers = (link: OnlineInviteLinkView): void => {
    setUsersLink(link);
    setUsersPage(1);
    setUsersData(null);
    setUsersError(null);
    void loadInviteUsers(link.id, 1);
  };

  const changeUsersPage = (next: number): void => {
    if (!usersLink) return;
    setUsersPage(next);
    void loadInviteUsers(usersLink.id, next);
  };

  if (initialLoading) {
    return (
      <Paper variant="outlined" className="ta-generate-block">
        <div className="ta-skeleton" style={{ height: 180 }} />
      </Paper>
    );
  }

  if (loadError) {
    return (
      <Paper variant="outlined" className="ta-generate-block">
        <Alert severity="error" data-testid="admin-access-load-error">
          加载失败：{loadError}
        </Alert>
        <Button variant="contained" size="small" sx={{ mt: 1.5 }} onClick={() => void loadAll()}>
          重试
        </Button>
      </Paper>
    );
  }

  const createdUrl = createdInvite ? resolveShareUrl(createdInvite.path) : '';
  const mailVerified = mailConfig?.verified === true;
  const inviteItems = inviteLinks?.items ?? [];
  const inviteTotal = inviteLinks?.total ?? 0;
  const inviteTotalPages = Math.max(1, Math.ceil(inviteTotal / PAGE_SIZE));

  return (
    <div data-testid="admin-access-settings">
      {/* ── 注册策略 ─────────────────────────────────────────────── */}
      <Paper variant="outlined" className="ta-generate-block" sx={{ mb: 2 }}>
        <div className="ta-generate-block__head">
          <div className="ta-generate-block__title">注册策略</div>
          <div className="ta-generate-block__hint">
            新安装与升级后默认「开放注册」且邮箱验证关闭；保存修改会写入审计。
          </div>
        </div>
        <div className="ta-config-sections">
          <section className="ta-config-section">
            <div className="ta-config-section__title">准入方式</div>
            <TextField
              select
              size="small"
              fullWidth
              label="注册模式"
              value={policyMode}
              onChange={(event) => setPolicyMode(event.target.value as OnlineRegistrationMode)}
              SelectProps={{ inputProps: { 'data-testid': 'admin-access-policy-mode' } }}
            >
              <MenuItem value="open">开放注册</MenuItem>
              <MenuItem value="invite_only">仅限邀请注册</MenuItem>
              <MenuItem value="closed">禁止注册</MenuItem>
            </TextField>
            <div className="ta-small ta-muted" style={{ marginTop: 6 }}>
              {MODE_HINT[policyMode]}
            </div>
          </section>

          <section className="ta-config-section">
            <div className="ta-config-section__title">注册邮箱验证</div>
            <FormControlLabel
              control={
                <Switch
                  checked={policyEmailVerification}
                  onChange={(event) => setPolicyEmailVerification(event.target.checked)}
                  disabled={!mailVerified}
                  inputProps={
                    { 'data-testid': 'admin-access-policy-email-verification' } as InputHTMLAttributes<HTMLInputElement>
                  }
                />
              }
              label="开启后，开放注册与仅限邀请注册都需要邮箱验证码"
            />
            <div className="ta-small ta-muted" style={{ marginTop: 6 }}>
              {mailVerified
                ? '邮件服务已验证，可按需开启。'
                : '请先在下方配置邮件服务并发送测试邮件；验证通过前不允许开启。'}
            </div>
            {policyMode === 'closed' && policyEmailVerification ? (
              <Alert severity="info" sx={{ mt: 1 }} data-testid="admin-access-email-verify-inactive">
                当前为禁止注册模式：邮箱验证开关会保留，但暂停注册期间不生效。
              </Alert>
            ) : null}
            {policyEmailVerification && !mailVerified ? (
              <Alert severity="warning" sx={{ mt: 1 }}>
                邮件服务尚未通过验证，邮箱验证开关不会生效。
              </Alert>
            ) : null}
          </section>
        </div>
        {policyNotice ? (
          <Alert severity="success" sx={{ mt: 1.5 }} data-testid="admin-access-policy-notice">
            {policyNotice}
          </Alert>
        ) : null}
        {policyError ? (
          <Alert severity="error" sx={{ mt: 1.5 }} data-testid="admin-access-policy-error">
            {policyError}
          </Alert>
        ) : null}
        <div className="ta-generate-actions">
          <Button
            variant="contained"
            size="small"
            disabled={policyBusy}
            onClick={() => void savePolicy()}
            data-testid="admin-access-policy-save"
          >
            {policyBusy ? '保存中…' : '保存注册策略'}
          </Button>
          <span className="ta-small ta-muted">
            {policy?.updated_at ? `最近更新：${formatDateTime(policy.updated_at)}` : '尚未保存过策略（当前为默认值）'}
          </span>
        </div>
      </Paper>

      {/* ── 邮件服务配置 ─────────────────────────────────────────── */}
      <Paper variant="outlined" className="ta-generate-block" sx={{ mb: 2 }}>
        <div className="ta-generate-block__head">
          <div className="ta-generate-block__title">
            邮件服务（SMTP）
            <Chip
              size="small"
              label={mailVerified ? '已验证' : '未验证'}
              color={mailVerified ? 'success' : 'default'}
              variant="outlined"
              sx={{ ml: 1 }}
              data-testid="admin-access-mail-status"
            />
          </div>
          <div className="ta-generate-block__hint">
            用于注册邮箱验证码与忘记密码。密码只写不读，保存后不会回显；修改配置或测试失败会作废已验证状态并自动关闭邮箱验证。
          </div>
        </div>
        <div className="ta-config-sections">
          <section className="ta-config-section">
            <div className="ta-config-section__title">SMTP 服务器</div>
            <div className="ta-config-grid">
              <div style={{ flex: '2 1 220px', minWidth: 0 }}>
                <TextField
                  size="small"
                  label="SMTP 主机"
                  value={mailHost}
                  onChange={(event) => setMailHost(event.target.value)}
                  fullWidth
                  placeholder="smtp.example.com"
                  inputProps={{ 'data-testid': 'admin-access-mail-host' }}
                />
              </div>
              <div style={{ flex: '0 1 120px', minWidth: 0 }}>
                <TextField
                  size="small"
                  label="端口"
                  type="number"
                  value={mailPort}
                  onChange={(event) => setMailPort(event.target.value)}
                  fullWidth
                  inputProps={{ 'data-testid': 'admin-access-mail-port', min: 1, max: 65535 }}
                />
              </div>
              <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                <TextField
                  select
                  size="small"
                  label="加密方式"
                  value={mailSecure}
                  onChange={(event) => setMailSecure(event.target.value as OnlineMailSecureMode)}
                  fullWidth
                  SelectProps={{ inputProps: { 'data-testid': 'admin-access-mail-secure' } }}
                >
                  <MenuItem value="starttls">STARTTLS</MenuItem>
                  <MenuItem value="tls">SSL/TLS</MenuItem>
                  <MenuItem value="none">不加密</MenuItem>
                </TextField>
              </div>
            </div>
          </section>

          <section className="ta-config-section">
            <div className="ta-config-section__title">账号与发件人</div>
            <div className="ta-pair">
              <TextField
                size="small"
                label="SMTP 账号"
                value={mailUsername}
                onChange={(event) => setMailUsername(event.target.value)}
                fullWidth
                autoComplete="off"
                inputProps={{ 'data-testid': 'admin-access-mail-username' }}
              />
              <TextField
                size="small"
                label="SMTP 密码"
                type="password"
                value={mailPassword}
                onChange={(event) => setMailPassword(event.target.value)}
                fullWidth
                autoComplete="new-password"
                placeholder={mailConfig?.has_password ? '已保存，留空表示不修改' : '请输入 SMTP 密码'}
                helperText={mailConfig?.has_password ? '密码已保存（只写不读）' : '首次保存必须填写密码'}
                inputProps={{ 'data-testid': 'admin-access-mail-password' }}
              />
              <TextField
                size="small"
                label="发件人名称"
                value={mailFromName}
                onChange={(event) => setMailFromName(event.target.value)}
                fullWidth
                placeholder="TripAtlas"
                inputProps={{ 'data-testid': 'admin-access-mail-from-name' }}
              />
              <TextField
                size="small"
                label="发件人邮箱"
                type="email"
                value={mailFromAddress}
                onChange={(event) => setMailFromAddress(event.target.value)}
                fullWidth
                placeholder="no-reply@example.com"
                inputProps={{ 'data-testid': 'admin-access-mail-from-address' }}
              />
            </div>
          </section>

          <section className="ta-config-section">
            <div className="ta-config-section__title">测试邮件</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <TextField
                size="small"
                label="测试收件邮箱"
                type="email"
                value={mailTestTo}
                onChange={(event) => setMailTestTo(event.target.value)}
                fullWidth
                helperText="测试使用已保存的配置；发送成功后才会标记为已验证"
                inputProps={{ 'data-testid': 'admin-access-mail-test-to' }}
              />
              <Button
                variant="outlined"
                size="small"
                disabled={mailTestBusy || mailBusy || !mailConfig?.configured}
                onClick={() => void sendTestMail()}
                data-testid="admin-access-mail-test"
                sx={{ mt: 0.25, minWidth: 128, height: 40, whiteSpace: 'nowrap' }}
              >
                {mailTestBusy ? '发送中…' : '发送测试邮件'}
              </Button>
            </div>
          </section>
        </div>
        {mailNotice ? (
          <Alert severity="success" sx={{ mt: 1.5 }} data-testid="admin-access-mail-notice">
            {mailNotice}
          </Alert>
        ) : null}
        {mailError ? (
          <Alert severity="error" sx={{ mt: 1.5 }} data-testid="admin-access-mail-error">
            {mailError}
          </Alert>
        ) : null}
        <div className="ta-generate-actions">
          <Button
            variant="contained"
            size="small"
            disabled={mailBusy}
            onClick={() => void saveMail()}
            data-testid="admin-access-mail-save"
          >
            {mailBusy ? '保存中…' : '保存邮件配置'}
          </Button>
          <span className="ta-small ta-muted">
            {mailConfig?.updated_at ? `最近更新：${formatDateTime(mailConfig.updated_at)}` : '尚未保存配置'}
          </span>
        </div>
      </Paper>

      {/* ── 注册邀请链接 ─────────────────────────────────────────── */}
      <Paper variant="outlined" className="ta-generate-block">
        <div className="ta-generate-block__head">
          <div className="ta-generate-block__title">注册邀请链接</div>
          <div className="ta-generate-block__hint">
            仅统计成功创建账号的数量；验证码错误或失败请求不扣名额，账号注销不退还名额。完整链接只在创建时显示一次。
          </div>
        </div>

        <div className="ta-config-sections">
          <section className="ta-config-section">
            <div className="ta-config-section__title">创建新邀请链接</div>
            <div className="ta-config-grid">
              <div style={{ flex: '2 1 200px', minWidth: 0 }}>
                <TextField
                  size="small"
                  label="备注（可选）"
                  value={inviteNote}
                  onChange={(event) => setInviteNote(event.target.value)}
                  fullWidth
                  placeholder="例如：给朋友 / 某次活动"
                  inputProps={{ 'data-testid': 'admin-access-invite-note', maxLength: 200 }}
                />
              </div>
              <div style={{ flex: '1 1 140px', minWidth: 0 }}>
                <TextField
                  select
                  size="small"
                  label="有效期"
                  value={inviteExpiryPreset}
                  onChange={(event) =>
                    setInviteExpiryPreset(event.target.value as '1' | '7' | '30' | 'custom')
                  }
                  fullWidth
                  SelectProps={{ inputProps: { 'data-testid': 'admin-access-invite-expiry' } }}
                >
                  <MenuItem value="1">1 天</MenuItem>
                  <MenuItem value="7">7 天（默认）</MenuItem>
                  <MenuItem value="30">30 天</MenuItem>
                  <MenuItem value="custom">自定义</MenuItem>
                </TextField>
              </div>
              {inviteExpiryPreset === 'custom' ? (
                <div style={{ flex: '0 1 120px', minWidth: 0 }}>
                  <TextField
                    size="small"
                    label="自定义天数"
                    type="number"
                    value={inviteExpiryCustom}
                    onChange={(event) => setInviteExpiryCustom(event.target.value)}
                    fullWidth
                    inputProps={{ 'data-testid': 'admin-access-invite-expiry-custom', min: 1, max: 365 }}
                  />
                </div>
              ) : null}
              <div style={{ flex: '1 1 140px', minWidth: 0 }}>
                <TextField
                  size="small"
                  label="可注册人数上限"
                  type="number"
                  value={inviteMaxUses}
                  onChange={(event) => setInviteMaxUses(event.target.value)}
                  fullWidth
                  inputProps={{ 'data-testid': 'admin-access-invite-max-uses', min: 1, max: 100000 }}
                />
              </div>
              <Button
                variant="contained"
                size="small"
                disabled={inviteBusy}
                onClick={() => void createInvite()}
                data-testid="admin-access-invite-create"
                sx={{ height: 40, whiteSpace: 'nowrap' }}
              >
                {inviteBusy ? '创建中…' : '创建邀请链接'}
              </Button>
            </div>
            {inviteNotice ? (
              <Alert severity="success" sx={{ mt: 1.5 }} data-testid="admin-access-invite-notice">
                {inviteNotice}
              </Alert>
            ) : null}
            {inviteError ? (
              <Alert severity="error" sx={{ mt: 1.5 }} data-testid="admin-access-invite-error">
                {inviteError}
              </Alert>
            ) : null}
            {createdInvite ? (
              <div className="ta-notice ta-notice--info" style={{ marginTop: 12, flexDirection: 'column', gap: 6, alignItems: 'stretch' }}>
                <div style={{ fontWeight: 600 }}>新邀请链接（只显示这一次，请立即复制）</div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <code data-testid="admin-access-invite-created-url" style={{ wordBreak: 'break-all' }}>
                    {createdUrl}
                  </code>
                  <Button
                    size="small"
                    variant="outlined"
                    onClick={() => {
                      void copyText(createdUrl).then((ok) => {
                        setCreatedCopyNotice(ok ? '已复制邀请链接。' : '复制失败，请手动选择链接复制。');
                      });
                    }}
                    data-testid="admin-access-invite-copy"
                  >
                    复制链接
                  </Button>
                </div>
                {createdCopyNotice ? (
                  <div className="ta-small" data-testid="admin-access-invite-copy-notice">
                    {createdCopyNotice}
                  </div>
                ) : null}
                <div className="ta-small ta-muted">
                  备注：{createdInvite.link.note ?? '（无）'} · 有效期至 {formatDateTime(createdInvite.link.expires_at)} · 可注册 {createdInvite.link.max_uses} 人
                </div>
              </div>
            ) : null}
          </section>
        </div>

        <div style={{ marginTop: 16, fontWeight: 700 }}>邀请链接列表</div>
        {inviteLoading ? (
          <div className="ta-small ta-muted" style={{ marginTop: 8 }} data-testid="admin-access-invites-loading">
            正在加载邀请链接…
          </div>
        ) : null}
        <div className="ta-tablewrap" style={{ marginTop: 8 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ background: 'var(--bg)' }}>
                <th style={{ textAlign: 'left', padding: 6 }}>备注</th>
                <th style={{ textAlign: 'left', padding: 6 }}>状态</th>
                <th style={{ textAlign: 'left', padding: 6 }}>已用 / 上限</th>
                <th style={{ textAlign: 'left', padding: 6 }}>有效期至</th>
                <th style={{ textAlign: 'left', padding: 6 }}>创建人</th>
                <th style={{ textAlign: 'right', padding: 6 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {inviteItems.map((item) => (
                <tr key={item.id} style={{ borderTop: '1px solid var(--line)' }} data-testid={`admin-access-invite-row-${item.id}`}>
                  <td style={{ padding: 6 }}>
                    {item.note ?? <span className="ta-muted">（无备注）</span>}
                    <div className="ta-small ta-muted">尾号 …{item.token_hint}</div>
                  </td>
                  <td style={{ padding: 6 }}>
                    <Chip
                      size="small"
                      label={STATUS_LABEL[item.status]}
                      color={STATUS_COLOR[item.status]}
                      variant="outlined"
                      data-testid={`admin-access-invite-status-${item.id}`}
                    />
                  </td>
                  <td style={{ padding: 6 }}>
                    {item.used_count} / {item.max_uses}
                  </td>
                  <td style={{ padding: 6 }}>{formatDateTime(item.expires_at)}</td>
                  <td style={{ padding: 6 }}>{item.created_by_display_name ?? item.created_by}</td>
                  <td style={{ padding: 6, textAlign: 'right' }}>
                    <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      <Button
                        size="small"
                        onClick={() => openInviteUsers(item)}
                        data-testid={`admin-access-invite-users-${item.id}`}
                      >
                        查看账号
                      </Button>
                      <Button
                        size="small"
                        color="error"
                        disabled={item.status === 'revoked'}
                        onClick={() => setRevokeTarget(item)}
                        data-testid={`admin-access-invite-revoke-${item.id}`}
                      >
                        吊销
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!inviteLoading && inviteItems.length === 0 ? (
          <div className="ta-small ta-muted" style={{ marginTop: 8 }}>
            暂无邀请链接。
          </div>
        ) : null}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            justifyContent: 'flex-end',
            marginTop: 10,
            fontSize: 12.5,
          }}
        >
          <Button
            size="small"
            disabled={invitePage <= 1 || inviteLoading}
            onClick={() => changeInvitePage(invitePage - 1)}
            data-testid="admin-access-invites-prev"
          >
            上一页
          </Button>
          <span className="ta-muted">
            第 {invitePage} / {inviteTotalPages} 页 · 共 {inviteTotal} 条
          </span>
          <Button
            size="small"
            disabled={invitePage >= inviteTotalPages || inviteLoading}
            onClick={() => changeInvitePage(invitePage + 1)}
            data-testid="admin-access-invites-next"
          >
            下一页
          </Button>
        </div>
      </Paper>

      {/* 吊销确认 */}
      <Dialog open={revokeTarget !== null} onClose={() => (revokeBusy ? undefined : setRevokeTarget(null))} maxWidth="xs" fullWidth>
        <DialogTitle>吊销邀请链接</DialogTitle>
        <DialogContent>
          吊销后该链接立即失效，已通过该链接注册的账号不受影响。确认吊销
          {revokeTarget?.note ? `「${revokeTarget.note}」` : '这条邀请链接'}吗？
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRevokeTarget(null)} disabled={revokeBusy}>
            取消
          </Button>
          <Button
            color="error"
            variant="contained"
            onClick={() => void confirmRevoke()}
            disabled={revokeBusy}
            data-testid="admin-access-invite-revoke-confirm"
          >
            {revokeBusy ? '吊销中…' : '确认吊销'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 邀请注册账号列表 */}
      <Dialog
        open={usersLink !== null}
        onClose={() => setUsersLink(null)}
        maxWidth="sm"
        fullWidth
        data-testid="admin-access-users-dialog"
      >
        <DialogTitle>
          通过邀请链接注册的账号
          {usersLink?.note ? ` · ${usersLink.note}` : ''}
        </DialogTitle>
        <DialogContent>
          {usersLoading ? (
            <div className="ta-small ta-muted" data-testid="admin-access-users-loading">
              正在加载…
            </div>
          ) : null}
          {usersError ? (
            <Alert severity="error" data-testid="admin-access-users-error">
              {usersError}
            </Alert>
          ) : null}
          {usersData ? (
            <>
              <div className="ta-tablewrap">
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                  <thead>
                    <tr style={{ background: 'var(--bg)' }}>
                      <th style={{ textAlign: 'left', padding: 6 }}>昵称</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>邮箱</th>
                      <th style={{ textAlign: 'left', padding: 6 }}>注册时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usersData.items.map((item) => (
                      <tr key={item.user_id} style={{ borderTop: '1px solid var(--line)' }}>
                        <td style={{ padding: 6 }}>{item.display_name}</td>
                        <td style={{ padding: 6 }}>{item.email_masked ?? '—'}</td>
                        <td style={{ padding: 6 }}>{formatDateTime(item.registered_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {usersData.items.length === 0 ? (
                <div className="ta-small ta-muted" style={{ marginTop: 8 }}>
                  暂无通过该链接注册的账号。
                </div>
              ) : null}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  justifyContent: 'flex-end',
                  marginTop: 10,
                  fontSize: 12.5,
                }}
              >
                <Button
                  size="small"
                  disabled={usersPage <= 1 || usersLoading}
                  onClick={() => changeUsersPage(usersPage - 1)}
                  data-testid="admin-access-users-prev"
                >
                  上一页
                </Button>
                <span className="ta-muted">
                  第 {usersPage} / {Math.max(1, Math.ceil(usersData.total / PAGE_SIZE))} 页 · 共 {usersData.total} 人
                </span>
                <Button
                  size="small"
                  disabled={usersPage >= Math.max(1, Math.ceil(usersData.total / PAGE_SIZE)) || usersLoading}
                  onClick={() => changeUsersPage(usersPage + 1)}
                  data-testid="admin-access-users-next"
                >
                  下一页
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setUsersLink(null)} data-testid="admin-access-users-close">
            关闭
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default AdminAccessSettings;
