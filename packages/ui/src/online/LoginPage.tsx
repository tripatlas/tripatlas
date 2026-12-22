/**
 * 登录 / 注册页。
 * ---------------------------------------------------------------
 * 【唯一登录路径】账号体系只存在于服务端：
 * - 登录调 `/api/auth/login`；
 * - 注册调 `/api/auth/register`，成功后**直接登录**（服务端签发会话）；
 * - 不存在「本地模式 / 任意邮箱可登录」；服务端不可达时登录提交会报「网络不可用」。
 *
 * 平台级角色**不可自助选择**：新账号一律是普通用户（`platform_role=user`）。
 */

import { useState, type FormEvent } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import { useSession } from './session.js';
import { ClientDownloadLink } from './components/ClientDownloadCard.js';
import { SlidingTabList } from './components/SlidingTabs.js';
import { useTabSlide } from './hooks/useTabSlide.js';

/** 当前表单：登录 or 注册。 */
type AuthTab = 'login' | 'register';

/** 登录页。 */
export function LoginPage(): JSX.Element {
  const { session, loading, error: bootstrapError, signIn, signUp, refresh } = useSession();
  const navigate = useNavigate();
  const location = useLocation();

  const [tab, setTab] = useState<AuthTab>('login');
  const formSlideClass = useTabSlide(tab, ['login', 'register']);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
    return (
      <div className="ta-auth-wrap">
        <Paper variant="outlined" sx={{ p: { xs: 2.5, sm: 4 }, width: '100%', maxWidth: 420 }}>
          <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>无法连接服务器</div>
          <div className="ta-notice ta-notice--danger" data-testid="bootstrap-error">
            无法连接服务器，请稍后重试：{bootstrapError.message}
          </div>
          <Button
            variant="contained"
            fullWidth
            style={{ marginTop: 16 }}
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
    setTab(next);
    setError(null);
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

  /** 提交注册（成功后自动登录并进入应用）。 */
  const handleRegister = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError('密码至少 8 位');
      return;
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    setBusy(true);
    try {
      await signUp({ email, password, display_name: displayName });
      navigate(from, { replace: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ta-auth-wrap">
      <Paper variant="outlined" sx={{ p: { xs: 2.5, sm: 4 }, width: '100%', maxWidth: 380 }}>
        <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--accent)', marginBottom: 2 }}>
          TripAtlas
        </div>
        <div className="ta-muted ta-small" style={{ marginBottom: 16 }}>
          旅行计划 + 记账 · 同源渲染
        </div>

        {/* 登录 / 注册切换 */}
        <SlidingTabList activeKey={tab} role="tablist" style={{ display: 'flex', gap: 8, marginBottom: 18 }}>
          <Button
            role="tab"
            aria-selected={tab === 'login'}
            variant={tab === 'login' ? 'contained' : 'outlined'}
            size="small"
            fullWidth
            onClick={() => switchTab('login')}
            data-testid="auth-tab-login"
          >
            登录
          </Button>
          <Button
            role="tab"
            aria-selected={tab === 'register'}
            variant={tab === 'register' ? 'contained' : 'outlined'}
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
        {tab === 'login' ? (
          <form onSubmit={(event) => void handleSubmit(event)} className={formSlideClass}>
            <div style={{ display: 'grid', gap: 14 }}>
              <TextField
                label="邮箱"
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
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
            </div>
          </form>
        ) : (
          <form onSubmit={(event) => void handleRegister(event)} className={formSlideClass}>
            <div style={{ display: 'grid', gap: 14 }}>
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
                onChange={(event) => setEmail(event.target.value)}
                required
                fullWidth
                autoComplete="username"
                InputLabelProps={{ shrink: true }}
                inputProps={{ 'data-testid': 'register-email' }}
              />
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
              {error ? (
                <div className="ta-notice ta-notice--danger" data-testid="register-error">
                  {error}
                </div>
              ) : null}
              <Button
                type="submit"
                variant="contained"
                disabled={busy}
                fullWidth
                data-testid="register-submit"
              >
                注册并登录
              </Button>
              <div className="ta-muted ta-small">
                新账号默认为普通用户；管理员权限只能由服务端授予（环境变量或平台治理页）。
              </div>
            </div>
          </form>
        )}

        <div
          className="ta-notice ta-notice--info"
          style={{ marginTop: 18, flexDirection: 'column', gap: 2 }}
        >
          <div>
            数据保存在服务端，登录后各设备同步可见。
          </div>
        </div>
        <ClientDownloadLink />
      </Paper>
    </div>
  );
}

export default LoginPage;
