/**
 * 登录 / 注册页。
 * ---------------------------------------------------------------
 * 【唯一登录路径】账号体系只存在于服务端：
 * - 登录调 `/api/auth/login`；
 * - 注册调 `/api/auth/register`，成功后**直接登录**（服务端签发会话）；
 * - 不存在「本地模式 / 任意邮箱可登录」；服务端不可达时登录提交会报「网络不可用」。
 *
 * 平台级角色**不可自助选择**：新账号一律是普通用户（`platform_role=user`）。
 *
 * 注册按平台公开策略自适应：
 * - 仅限邀请 / 禁止注册 / 邮箱验证码均来自 `GET /api/auth/registration-policy`；
 * - 接口缺失或请求失败时，本页使用开放注册的初始策略，不额外发送字段；
 * - 忘记密码使用邮箱验证码重置（不受注册策略限制，但要求邮件服务已验证）。
 */

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import { BackDialog as Dialog } from './components/BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import InputAdornment from '@mui/material/InputAdornment';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import type {
  OnlinePublicInviteLinkInfo,
  OnlinePublicRegistrationPolicy,
} from '@tripatlas/core/contracts/services';
import { isOnlineAccountBannedError, useSession } from './session.js';
import { ClientDownloadLink } from './components/ClientDownloadCard.js';
import { SlidingTabList } from './components/SlidingTabs.js';
import { useTabSlide } from './hooks/useTabSlide.js';
import { handleHorizontalTabKeys } from './lib/tabKeyboard.js';

/** 当前表单：登录 or 注册。 */
const AUTH_TABS = ['login', 'register'] as const;
type AuthTab = (typeof AUTH_TABS)[number];

const DEFAULT_POLICY: OnlinePublicRegistrationPolicy = {
  mode: 'open',
  registration_enabled: true,
  invite_required: false,
  email_verification_required: false,
  // 邮件服务未配置 / 未验证时不展示「忘记密码」入口。
  password_reset_available: false,
};

/** 邀请链接状态文案（公开接口不返回内部备注）。 */
function inviteStatusText(info: OnlinePublicInviteLinkInfo): string {
  switch (info.status) {
    case 'valid':
      return `邀请链接有效，剩余可用 ${info.remaining_uses} 人`;
    case 'expired':
      return '邀请链接已过期';
    case 'revoked':
      return '邀请链接已被吊销';
    case 'used_up':
      return '邀请链接名额已用完';
    case 'paused':
      return '平台当前已暂停注册，邀请链接暂时不可用';
    default:
      return '邀请链接无效';
  }
}

/** 登录页属性。 */
export interface LoginPageProps {
  /** 初始展示的表单（`/join/:token` 直接进入注册）。 */
  initialTab?: AuthTab;
  /** 预填的注册邀请 token。 */
  initialInviteToken?: string;
}

/** 登录页。 */
export function LoginPage({ initialTab, initialInviteToken }: LoginPageProps = {}): JSX.Element {
  const {
    session,
    loading,
    error: bootstrapError,
    signIn,
    signUp,
    signOut,
    refresh,
    getRegistrationPolicy,
    sendRegistrationEmailCode,
    getInviteLinkInfo,
    requestPasswordReset,
    confirmPasswordReset,
  } = useSession();
  const navigate = useNavigate();
  const location = useLocation();

  const [tab, setTab] = useState<AuthTab>(initialTab ?? 'login');
  const authId = useId();
  const tabIdPrefix = `${authId}-tab`;
  const panelIdPrefix = `${authId}-panel`;
  const forgotTitleId = `${authId}-forgot-title`;
  const formSlideClass = useTabSlide(tab, AUTH_TABS);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);

  // ── 平台公开注册策略（接口缺失/失败时沿用初始开放注册）──────────────────
  const [policy, setPolicy] = useState<OnlinePublicRegistrationPolicy>(DEFAULT_POLICY);
  useEffect(() => {
    if (!getRegistrationPolicy) return;
    let cancelled = false;
    void getRegistrationPolicy()
      .then((next) => {
        if (!cancelled) setPolicy(next);
      })
      .catch(() => {
        // 策略接口未提供或请求失败：保持初始开放注册策略，不阻断正常流程。
      });
    return () => {
      cancelled = true;
    };
  }, [getRegistrationPolicy]);

  // ── 注册邀请链接 ─────────────────────────────────────────────────────
  const queryInvite = new URLSearchParams(location.search).get('invite') ?? '';
  const [inviteToken, setInviteToken] = useState(initialInviteToken ?? queryInvite);
  const [inviteInfo, setInviteInfo] = useState<OnlinePublicInviteLinkInfo | null>(null);
  const [inviteChecking, setInviteChecking] = useState(false);
  useEffect(() => {
    const token = inviteToken.trim();
    if (!token || !getInviteLinkInfo) {
      setInviteInfo(null);
      setInviteChecking(false);
      return;
    }
    let cancelled = false;
    setInviteChecking(true);
    const timer = setTimeout(() => {
      void getInviteLinkInfo(token)
        .then((info) => {
          if (!cancelled) setInviteInfo(info);
        })
        .catch(() => {
          if (!cancelled) setInviteInfo(null);
        })
        .finally(() => {
          if (!cancelled) setInviteChecking(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [inviteToken, getInviteLinkInfo]);

  // ── 注册邮箱验证码 ───────────────────────────────────────────────────
  const [verificationCode, setVerificationCode] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const registerCodeContext = useRef(0);
  const [codeCooldown, setCodeCooldown] = useState(0);
  const [codeNotice, setCodeNotice] = useState<string | null>(null);
  useEffect(() => {
    if (codeCooldown <= 0) return;
    const timer = setTimeout(() => setCodeCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [codeCooldown]);

  // ── 忘记密码 ─────────────────────────────────────────────────────────
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotCode, setForgotCode] = useState('');
  const [forgotNewPassword, setForgotNewPassword] = useState('');
  const [forgotConfirm, setForgotConfirm] = useState('');
  const [forgotCodeBusy, setForgotCodeBusy] = useState(false);
  const forgotCodeContext = useRef(0);
  const [forgotCooldown, setForgotCooldown] = useState(0);
  const [forgotSubmitting, setForgotSubmitting] = useState(false);
  const forgotSubmitInFlight = useRef(false);
  const [forgotNotice, setForgotNotice] = useState<string | null>(null);
  const [forgotError, setForgotError] = useState<string | null>(null);
  useEffect(() => {
    if (forgotCooldown <= 0) return;
    const timer = setTimeout(() => setForgotCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [forgotCooldown]);

  const from = (location.state as { from?: string } | null)?.from ?? '/plans';

  if (!loading && session) {
    return <Navigate to={from} replace />;
  }

  /**
   * 会话恢复未完成（正在用本地令牌校验 `/api/me`）时**不渲染表单**，
   * 避免用户在会话状态未定前重复登录。
   */
  if (loading) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <CircularProgress size={28} />
        <span className="ta-muted ta-small" style={{ marginLeft: 12 }}>
          正在连接服务器…
        </span>
      </div>
    );
  }

  /**
   * 会话校验失败（通常是服务端不可达）→ **不能**停在转圈态。
   * 给出明确错误 + 重试入口。
   */
  if (bootstrapError) {
    const banned = isOnlineAccountBannedError(bootstrapError);
    return (
      <div className="ta-auth-wrap">
        <Paper variant="outlined" className="ta-auth-card" sx={{ p: { xs: 2, sm: 3 }, width: '100%', maxWidth: 420 }}>
          <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>
            {banned ? '账号已被封禁' : '无法连接服务器'}
          </div>
          <div
            className="ta-notice ta-notice--danger"
            role={banned ? 'alert' : undefined}
            data-testid={banned ? 'bootstrap-banned' : 'bootstrap-error'}
          >
            {banned
              ? bootstrapError.message
              : `无法连接服务器：${bootstrapError.message}`}
          </div>
          {banned ? (
            <div className="ta-muted ta-small" style={{ marginTop: 12, lineHeight: 1.6 }}>
              当前账号已被封禁，无法继续使用在线服务。可以切换其他账号登录，或稍后重试。
            </div>
          ) : null}
          {banned ? (
            <Button
              variant="outlined"
              fullWidth
              style={{ marginTop: 16 }}
              onClick={() => void signOut()}
              data-testid="bootstrap-sign-out"
            >
              切换账号
            </Button>
          ) : null}
          <Button
            variant="contained"
            fullWidth
            style={{ marginTop: 12 }}
            onClick={() => void refresh()}
            data-testid="bootstrap-retry"
          >
            重试
          </Button>
        </Paper>
      </div>
    );
  }

  /** 切换表单（清掉上一条错误，避免「注册的错误」出现在登录表单里）。 */
  const switchTab = (next: AuthTab): void => {
    if (next !== tab) registerCodeContext.current++;
    setTab(next);
    setError(null);
    setCodeNotice(null);
  };

  const handleEmailChange = (value: string): void => {
    registerCodeContext.current++;
    setEmail(value);
    // 改邮箱后旧验证码不再适用：清空验证码与本地冷却，由服务端重新校验邮箱维度限制。
    if (verificationCode) setVerificationCode('');
    setCodeNotice(null);
    setCodeCooldown(0);
  };

  /** 提交登录。 */
  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await signIn(email, password);
      navigate(from, { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  /** 发送注册邮箱验证码。 */
  const handleSendRegisterCode = async (): Promise<void> => {
    setError(null);
    setCodeNotice(null);
    const trimmed = email.trim();
    if (!trimmed) {
      setError('请先填写邮箱');
      return;
    }
    if (!sendRegistrationEmailCode) {
      setError('当前环境不支持邮箱验证码');
      return;
    }
    // 邮箱或表单切换后只丢弃旧反馈，原请求仍等到结束才解除发送锁。
    const context = registerCodeContext.current;
    setCodeBusy(true);
    try {
      const result = await sendRegistrationEmailCode(trimmed);
      if (context !== registerCodeContext.current) return;
      setCodeNotice(result.message);
      setCodeCooldown(result.cooldown_seconds);
    } catch (cause) {
      if (context !== registerCodeContext.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCodeBusy(false);
    }
  };

  /** 提交注册（成功后自动登录并进入应用）。 */
  const handleRegister = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (!policy.registration_enabled) {
      setError('当前已暂停注册');
      return;
    }
    if (password.length < 8) {
      setError('密码至少 8 位');
      return;
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    const normalizedInvite = inviteToken.trim();
    if (policy.invite_required && !normalizedInvite) {
      setError('请填写邀请码');
      return;
    }
    const normalizedCode = verificationCode.trim();
    if (policy.email_verification_required && !normalizedCode) {
      setError('请输入邮箱验证码');
      return;
    }
    setBusy(true);
    try {
      // 仅在需要时附带可选字段，默认注册请求体保持最小。
      await signUp({
        email,
        password,
        display_name: displayName,
        ...(normalizedCode ? { verification_code: normalizedCode } : {}),
        ...(normalizedInvite ? { invite_token: normalizedInvite } : {}),
      });
      navigate(from, { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const openForgot = (): void => {
    forgotCodeContext.current++;
    setForgotEmail(email);
    setForgotCode('');
    setForgotNewPassword('');
    setForgotConfirm('');
    setForgotError(null);
    setForgotNotice(null);
    setForgotCooldown(0);
    setForgotOpen(true);
  };

  const handleForgotSendCode = async (): Promise<void> => {
    setForgotError(null);
    setForgotNotice(null);
    const trimmed = forgotEmail.trim();
    if (!trimmed) {
      setForgotError('请先填写邮箱');
      return;
    }
    if (!requestPasswordReset) {
      setForgotError('当前环境不支持找回密码');
      return;
    }
    const context = forgotCodeContext.current;
    setForgotCodeBusy(true);
    try {
      const result = await requestPasswordReset(trimmed);
      if (context !== forgotCodeContext.current) return;
      setForgotNotice(`${result.message}，请查收邮件（10 分钟内有效）`);
      setForgotCooldown(result.cooldown_seconds);
    } catch (cause) {
      if (context !== forgotCodeContext.current) return;
      setForgotError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setForgotCodeBusy(false);
    }
  };

  const handleForgotSubmit = async (): Promise<void> => {
    if (forgotSubmitInFlight.current) return;
    setForgotError(null);
    const trimmedEmail = forgotEmail.trim();
    const trimmedCode = forgotCode.trim();
    if (!trimmedEmail) {
      setForgotError('请输入邮箱');
      return;
    }
    if (!/^\d{6}$/.test(trimmedCode)) {
      setForgotError('请输入 6 位数字验证码');
      return;
    }
    if (forgotNewPassword.length < 8) {
      setForgotError('新密码至少 8 位');
      return;
    }
    if (forgotNewPassword !== forgotConfirm) {
      setForgotError('两次输入的新密码不一致');
      return;
    }
    if (!confirmPasswordReset) {
      setForgotError('当前环境不支持找回密码');
      return;
    }
    forgotSubmitInFlight.current = true;
    setForgotSubmitting(true);
    try {
      const result = await confirmPasswordReset({
        email: trimmedEmail,
        code: trimmedCode,
        new_password: forgotNewPassword,
      });
      setForgotOpen(false);
      setTab('login');
      setError(null);
      setPassword('');
      setLoginNotice(`${result.message}，请使用新密码登录`);
    } catch (cause) {
      setForgotError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      forgotSubmitInFlight.current = false;
      setForgotSubmitting(false);
    }
  };

  const showInviteField = policy.invite_required || inviteToken.trim().length > 0;
  const inviteStatus =
    inviteInfo && inviteToken.trim().length > 0 ? inviteStatusText(inviteInfo) : null;

  return (
    <div className="ta-auth-wrap">
      <Paper variant="outlined" className="ta-auth-card" sx={{ p: { xs: 2, sm: 3 }, width: '100%', maxWidth: 380 }}>
        <div className="ta-auth-brand">
          TripAtlas
        </div>
        <div className="ta-muted ta-small ta-auth-sub">
          规划行程，记录旅行开销
        </div>

        {/* 登录 / 注册切换 */}
        <SlidingTabList
          activeKey={tab}
          variant="underline"
          role="tablist"
          aria-label="登录与注册"
          onKeyDown={(event) => handleHorizontalTabKeys(event, AUTH_TABS, tab, switchTab, tabIdPrefix)}
          style={{ display: 'flex', gap: 8, marginBottom: 18 }}
        >
          <Button
            role="tab"
            className="ta-hit-area"
            id={`${tabIdPrefix}-login`}
            aria-selected={tab === 'login'}
            aria-controls={`${panelIdPrefix}-login`}
            tabIndex={tab === 'login' ? 0 : -1}
            variant="text"
            color={tab === 'login' ? 'primary' : 'inherit'}
            size="small"
            fullWidth
            onClick={() => switchTab('login')}
            data-testid="auth-tab-login"
          >
            登录
          </Button>
          <Button
            role="tab"
            className="ta-hit-area"
            id={`${tabIdPrefix}-register`}
            aria-selected={tab === 'register'}
            aria-controls={`${panelIdPrefix}-register`}
            tabIndex={tab === 'register' ? 0 : -1}
            variant="text"
            color={tab === 'register' ? 'primary' : 'inherit'}
            size="small"
            fullWidth
            onClick={() => switchTab('register')}
            data-testid="auth-tab-register"
          >
            注册
          </Button>
        </SlidingTabList>

        {/*
          【为什么每个输入框都写 `shrink`】
          浏览器自动填充（Chrome / Edge 记住密码）只会直接改 `input.value`，
          **不会触发 React 的 onChange**，因此受控组件的 `value` 仍是空串，
          MUI 判定「未填写」→ 浮动标签停在框内 → 标签与自动填充的邮箱/密码**叠字**。
          登录框是自动填充的高发区，所以这里把标签固定成「已浮动」：
          标签永远在边框缺口上，不会和输入内容抢同一行。
        */}
        <form
          id={`${panelIdPrefix}-login`}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-login`}
          hidden={tab !== 'login'}
          onSubmit={(event) => void handleSubmit(event)}
          className={formSlideClass}
        >
          {tab === 'login' ? (
            <div className="ta-auth-form-fields">
              {loginNotice ? (
                <div className="ta-notice ta-notice--info" data-testid="login-notice">
                  {loginNotice}
                </div>
              ) : null}
              <TextField
                label="邮箱"
                type="email"
                value={email}
                onChange={(event) => handleEmailChange(event.target.value)}
                required
                fullWidth
                autoComplete="username"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'login-email' }}
              />
              <TextField
                label="密码"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                fullWidth
                autoComplete="current-password"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'login-password' }}
              />
              {error ? (
                <div className="ta-notice ta-notice--danger" data-testid="login-error">
                  {error}
                </div>
              ) : null}
              <Button
                type="submit"
                variant="contained"
                disabled={busy}
                fullWidth
                data-testid="login-submit"
              >
                登录
              </Button>
              {policy.password_reset_available ? (
                <Button
                  type="button"
                  variant="text"
                  size="small"
                  onClick={openForgot}
                  data-testid="forgot-open"
                  sx={{ alignSelf: 'flex-start', mt: -1 }}
                >
                  忘记密码？
                </Button>
              ) : null}
            </div>
          ) : null}
        </form>
        <form
          id={`${panelIdPrefix}-register`}
          role="tabpanel"
          aria-labelledby={`${tabIdPrefix}-register`}
          hidden={tab !== 'register'}
          onSubmit={(event) => void handleRegister(event)}
          className={formSlideClass}
        >
          {tab === 'register' ? (
            <div className="ta-auth-form-fields">
              {!policy.registration_enabled ? (
                <div className="ta-notice ta-notice--warn" data-testid="register-closed">
                  当前平台已暂停注册，已有账号仍可直接登录。
                </div>
              ) : null}
              {policy.mode === 'invite_only' ? (
                <div className="ta-notice ta-notice--info" data-testid="register-invite-required">
                  当前仅限邀请注册，请使用邀请链接或填写邀请码。
                </div>
              ) : null}
              <TextField
                label="昵称"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                required
                fullWidth
                autoComplete="nickname"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'register-name' }}
              />
              <TextField
                label="邮箱"
                type="email"
                value={email}
                onChange={(event) => handleEmailChange(event.target.value)}
                required
                fullWidth
                autoComplete="username"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'register-email' }}
              />
              {policy.email_verification_required ? (
                <>
                  <TextField
                    label="邮箱验证码"
                    value={verificationCode}
                    onChange={(event) => setVerificationCode(event.target.value)}
                    fullWidth
                    autoComplete="one-time-code"
                    helperText="6 位数字，10 分钟内有效"
                    InputLabelProps={{ shrink: true }}
                    inputProps={{ 'data-testid': 'register-code', inputMode: 'numeric', maxLength: 6 }}
                    InputProps={{
                      endAdornment: (
                        <InputAdornment position="end">
                          <Button
                            type="button"
                            variant="text"
                            size="small"
                            disabled={codeBusy || codeCooldown > 0 || busy}
                            onClick={() => void handleSendRegisterCode()}
                            data-testid="register-send-code"
                            sx={{ whiteSpace: 'nowrap', minWidth: 0, px: 1 }}
                          >
                            {codeBusy
                              ? '发送中…'
                              : codeCooldown > 0
                                ? `${codeCooldown}s 后重发`
                                : '发送验证码'}
                          </Button>
                        </InputAdornment>
                      ),
                    }}
                  />
                  {codeNotice ? (
                    <div className="ta-notice ta-notice--info" data-testid="register-code-notice">
                      {codeNotice}
                    </div>
                  ) : null}
                </>
              ) : null}
              <TextField
                label="密码"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                fullWidth
                helperText="至少 8 位"
                autoComplete="new-password"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'register-password' }}
              />
              <TextField
                label="确认密码"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                fullWidth
                autoComplete="new-password"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'register-confirm' }}
              />
              {showInviteField ? (
                <>
                  <TextField
                    label="邀请码"
                    value={inviteToken}
                    onChange={(event) => setInviteToken(event.target.value)}
                    fullWidth
                    autoComplete="off"
                    helperText={
                      policy.mode === 'open' && !inviteToken.trim()
                        ? '可选填，填写有效邀请码会记录邀请来源'
                        : '填写邀请码，或直接打开邀请链接'
                    }
                    InputLabelProps={{ shrink: true }}
                    inputProps={{ 'data-testid': 'register-invite' }}
                  />
                  {inviteChecking ? (
                    <div className="ta-muted ta-small" data-testid="register-invite-status">
                      正在检查邀请链接…
                    </div>
                  ) : inviteStatus ? (
                    <div
                      className={
                        inviteInfo?.valid
                          ? 'ta-notice ta-notice--info'
                          : 'ta-notice ta-notice--danger'
                      }
                      data-testid="register-invite-status"
                    >
                      {inviteStatus}
                    </div>
                  ) : null}
                </>
              ) : null}
              {error ? (
                <div className="ta-notice ta-notice--danger" data-testid="register-error">
                  {error}
                </div>
              ) : null}
              <Button
                type="submit"
                variant="contained"
                disabled={busy || !policy.registration_enabled}
                fullWidth
                data-testid="register-submit"
              >
                注册并登录
              </Button>
              <div className="ta-muted ta-small">
                新账号默认为普通用户。如需管理员权限，请联系管理员。
              </div>
            </div>
          ) : null}
        </form>

        <div className="ta-notice ta-notice--info ta-auth-tip">
          <div>
            计划保存在服务端，可在其他设备登录同一账号查看。
          </div>
        </div>
        <ClientDownloadLink />
      </Paper>

      {/* 忘记密码：邮箱验证码重置 */}
      <Dialog
        open={forgotOpen}
        onClose={() => (forgotSubmitting ? undefined : setForgotOpen(false))}
        maxWidth="xs"
        fullWidth
        aria-labelledby={forgotTitleId}
      >
        <DialogTitle id={forgotTitleId}>忘记密码</DialogTitle>
        <DialogContent>
          <div className="ta-muted ta-small" style={{ marginBottom: 12 }}>
            通过邮箱验证码重置密码。验证码 10 分钟内有效；重置成功后所有设备需重新登录。
          </div>
          <div style={{ display: 'grid', gap: 12 }}>
            <TextField
              label="邮箱"
              type="email"
              value={forgotEmail}
              onChange={(event) => {
                forgotCodeContext.current++;
                setForgotEmail(event.target.value);
                setForgotCode('');
                setForgotNotice(null);
                setForgotCooldown(0);
              }}
              required
              fullWidth
              size="small"
              InputLabelProps={{ shrink: true }}
              inputProps={{ 'data-testid': 'forgot-email' }}
              InputProps={{
                endAdornment: (
                  <InputAdornment position="end">
                    <Button
                      type="button"
                      variant="text"
                      size="small"
                      disabled={forgotCodeBusy || forgotCooldown > 0 || forgotSubmitting}
                      onClick={() => void handleForgotSendCode()}
                      data-testid="forgot-send-code"
                      sx={{ whiteSpace: 'nowrap', minWidth: 0, px: 1 }}
                    >
                      {forgotCodeBusy
                        ? '发送中…'
                        : forgotCooldown > 0
                          ? `${forgotCooldown}s 后重发`
                          : '发送验证码'}
                    </Button>
                  </InputAdornment>
                ),
              }}
            />
            <TextField
              label="邮箱验证码"
              value={forgotCode}
              onChange={(event) => setForgotCode(event.target.value)}
              required
              fullWidth
              size="small"
              helperText="6 位数字"
              InputLabelProps={{ shrink: true }}
              inputProps={{ 'data-testid': 'forgot-code', inputMode: 'numeric', maxLength: 6 }}
            />
            <TextField
              label="新密码"
              type="password"
              value={forgotNewPassword}
              onChange={(event) => setForgotNewPassword(event.target.value)}
              required
              fullWidth
              size="small"
              helperText="至少 8 位"
              autoComplete="new-password"
              InputLabelProps={{ shrink: true }}
              inputProps={{ 'data-testid': 'forgot-password' }}
            />
            <TextField
              label="确认新密码"
              type="password"
              value={forgotConfirm}
              onChange={(event) => setForgotConfirm(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                if (!event.repeat) void handleForgotSubmit();
              }}
              required
              fullWidth
              size="small"
              autoComplete="new-password"
              InputLabelProps={{ shrink: true }}
              inputProps={{ 'data-testid': 'forgot-confirm' }}
            />
            {forgotNotice ? (
              <Alert severity="success" data-testid="forgot-notice">
                {forgotNotice}
              </Alert>
            ) : null}
            {forgotError ? (
              <div className="ta-notice ta-notice--danger" data-testid="forgot-error">
                {forgotError}
              </div>
            ) : null}
          </div>
        </DialogContent>
        <DialogActions>
          <Button
            type="button"
            onClick={() => setForgotOpen(false)}
            disabled={forgotSubmitting}
            data-testid="forgot-cancel"
          >
            取消
          </Button>
          <Button
            type="button"
            variant="contained"
            onClick={() => void handleForgotSubmit()}
            disabled={forgotSubmitting}
            data-testid="forgot-submit"
          >
            {forgotSubmitting ? '重置中…' : '重置密码'}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  );
}

export default LoginPage;
