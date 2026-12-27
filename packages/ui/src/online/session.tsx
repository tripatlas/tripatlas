/**
 * 在线模式的会话上下文（与平台无关，只依赖注入的认证端口）。
 * ---------------------------------------------------------------
 * - 启动时通过 `AuthPort.restoreSession` 恢复会话；失败不会永久转圈。
 * - 平台角色（`super_admin`）与计划内角色正交，由页面另行解析。
 * - 认证端口由宿主注入：Web 走 HTTP，本地模式不挂载本 Provider。
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type {
  OnlineEmailCodeSendResult,
  OnlinePublicInviteLinkInfo,
  OnlinePublicRegistrationPolicy,
} from '@tripatlas/core/contracts/services';

/** 平台角色。 */
export type OnlinePlatformRole = 'user' | 'super_admin';

/** 用户状态。 */
export type OnlineUserStatus = 'active' | 'banned';

/** 平台用户（会话内）。 */
export interface OnlineUser {
  id: string;
  email: string;
  display_name: string;
  platform_role: OnlinePlatformRole;
  status: OnlineUserStatus;
  banned_until?: string;
  created_at: string;
  last_login_at?: string;
  deletion_requested_at?: string | null;
  deletion_scheduled_at?: string | null;
}

/** 已登录会话。 */
export interface OnlineSession {
  token: string;
  user: OnlineUser;
}

/** 会话恢复/续期时检测到当前账号已被封禁。 */
export class OnlineAccountBannedError extends Error {
  readonly code = 'ACCOUNT_BANNED';
  readonly bannedUntil?: string;

  constructor(message = '账号已被封禁', bannedUntil?: string) {
    super(message);
    this.name = 'OnlineAccountBannedError';
    if (bannedUntil) this.bannedUntil = bannedUntil;
  }
}

/** 判断会话错误是否为账号封禁。 */
export function isOnlineAccountBannedError(error: unknown): error is OnlineAccountBannedError {
  return (
    error instanceof OnlineAccountBannedError ||
    (error instanceof Error && error.name === 'OnlineAccountBannedError')
  );
}

/** 注册输入。 */
export interface OnlineSignUpInput {
  email: string;
  password: string;
  display_name: string;
  /** 开启邮箱验证时的 6 位验证码。 */
  verification_code?: string;
  /** 注册邀请链接 token（仅限邀请注册时必填）。 */
  invite_token?: string;
}

/** 在线认证端口：由宿主实现（Web 为 HTTP + 本地会话恢复）。 */
export interface AuthPort {
  restoreSession(): Promise<OnlineSession | null>;
  signIn(email: string, password: string): Promise<OnlineSession>;
  signUp(input: OnlineSignUpInput): Promise<OnlineSession>;
  signOut(): Promise<void>;
  /** 读取公开注册策略（接口缺省时页面沿用初始开放注册策略）。 */
  getRegistrationPolicy?(): Promise<OnlinePublicRegistrationPolicy>;
  /** 发送注册邮箱验证码。 */
  sendRegistrationEmailCode?(email: string): Promise<OnlineEmailCodeSendResult>;
  /** 查询注册邀请链接是否可用。 */
  getInviteLinkInfo?(token: string): Promise<OnlinePublicInviteLinkInfo>;
  /** 发送忘记密码验证码。 */
  requestPasswordReset?(email: string): Promise<OnlineEmailCodeSendResult>;
  /** 使用验证码重置密码。 */
  confirmPasswordReset?(input: {
    email: string;
    code: string;
    new_password: string;
  }): Promise<{ message: string }>;
}

/** 本地无账号会话：固定本地所有者身份，不提供登录/注册/退出。 */
export const LOCAL_OWNER_USER: OnlineUser = {
  id: 'local-owner',
  email: '',
  display_name: '我',
  platform_role: 'user',
  status: 'active',
  created_at: '1970-01-01T00:00:00.000Z',
};

/** 创建本地无账号认证端口（单机模式始终已登录）。 */
export function createLocalAuthPort(): AuthPort {
  const session: OnlineSession = { token: 'local', user: LOCAL_OWNER_USER };
  return {
    async restoreSession() {
      return session;
    },
    async signIn() {
      return session;
    },
    async signUp() {
      return session;
    },
    async signOut() {
      // 本地模式不退出登录
    },
  };
}

const AuthPortContext = createContext<AuthPort | null>(null);

/** 注入认证端口。 */
export function OnlineAuthProvider({
  auth,
  children,
}: {
  auth: AuthPort;
  children: ReactNode;
}): JSX.Element {
  return <AuthPortContext.Provider value={auth}>{children}</AuthPortContext.Provider>;
}

/** 会话上下文值。 */
export interface SessionContextValue {
  session: OnlineSession | null;
  loading: boolean;
  error: Error | null;
  isSuperAdmin: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (input: OnlineSignUpInput) => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
  /** 读取公开注册策略（宿主未实现时缺省）。 */
  getRegistrationPolicy?: () => Promise<OnlinePublicRegistrationPolicy>;
  /** 发送注册邮箱验证码（宿主未实现时缺省）。 */
  sendRegistrationEmailCode?: (email: string) => Promise<OnlineEmailCodeSendResult>;
  /** 查询注册邀请链接信息（宿主未实现时缺省）。 */
  getInviteLinkInfo?: (token: string) => Promise<OnlinePublicInviteLinkInfo>;
  /** 发送忘记密码验证码（宿主未实现时缺省）。 */
  requestPasswordReset?: (email: string) => Promise<OnlineEmailCodeSendResult>;
  /** 使用验证码重置密码（宿主未实现时缺省）。 */
  confirmPasswordReset?: (input: {
    email: string;
    code: string;
    new_password: string;
  }) => Promise<{ message: string }>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** 会话 Provider：必须在 `OnlineAuthProvider` 内使用。 */
export function SessionProvider({
  children,
  initialSession,
}: {
  children: ReactNode;
  initialSession?: OnlineSession | null;
}): JSX.Element {
  const auth = useContext(AuthPortContext);
  if (!auth) throw new Error('在线会话缺少认证端口，请先挂载 <OnlineAuthProvider>');

  return <SessionStateProvider auth={auth} initialSession={initialSession}>{children}</SessionStateProvider>;
}

function SessionStateProvider({
  auth,
  children,
  initialSession,
}: {
  auth: AuthPort;
  children: ReactNode;
  initialSession?: OnlineSession | null;
}): JSX.Element {
  const [session, setSession] = useState<OnlineSession | null>(initialSession ?? null);
  const [loading, setLoading] = useState(initialSession === undefined);
  const [error, setError] = useState<Error | null>(null);

  const bootstrap = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const restored = await auth.restoreSession();
      setSession(restored);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setLoading(false);
    }
  }, [auth]);

  useEffect(() => {
    if (initialSession !== undefined) {
      setSession(initialSession);
      setError(null);
      setLoading(false);
      return undefined;
    }
    void bootstrap();
    return undefined;
  }, [bootstrap, initialSession]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<void> => {
      setSession(await auth.signIn(email, password));
    },
    [auth],
  );

  const signUp = useCallback(
    async (input: OnlineSignUpInput): Promise<void> => {
      setSession(await auth.signUp(input));
    },
    [auth],
  );

  const signOut = useCallback(async (): Promise<void> => {
    try {
      await auth.signOut();
    } finally {
      setError(null);
      setSession(null);
    }
  }, [auth]);

  const getRegistrationPolicy = useMemo(
    () => (auth.getRegistrationPolicy ? () => auth.getRegistrationPolicy!() : undefined),
    [auth],
  );
  const sendRegistrationEmailCode = useMemo(
    () => (auth.sendRegistrationEmailCode ? (email: string) => auth.sendRegistrationEmailCode!(email) : undefined),
    [auth],
  );
  const getInviteLinkInfo = useMemo(
    () => (auth.getInviteLinkInfo ? (token: string) => auth.getInviteLinkInfo!(token) : undefined),
    [auth],
  );
  const requestPasswordReset = useMemo(
    () => (auth.requestPasswordReset ? (email: string) => auth.requestPasswordReset!(email) : undefined),
    [auth],
  );
  const confirmPasswordReset = useMemo(
    () =>
      auth.confirmPasswordReset
        ? (input: { email: string; code: string; new_password: string }) =>
            auth.confirmPasswordReset!(input)
        : undefined,
    [auth],
  );

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      loading,
      error,
      isSuperAdmin: session?.user.platform_role === 'super_admin',
      signIn,
      signUp,
      signOut,
      refresh: bootstrap,
      ...(getRegistrationPolicy ? { getRegistrationPolicy } : {}),
      ...(sendRegistrationEmailCode ? { sendRegistrationEmailCode } : {}),
      ...(getInviteLinkInfo ? { getInviteLinkInfo } : {}),
      ...(requestPasswordReset ? { requestPasswordReset } : {}),
      ...(confirmPasswordReset ? { confirmPasswordReset } : {}),
    }),
    [
      session,
      loading,
      error,
      signIn,
      signUp,
      signOut,
      bootstrap,
      getRegistrationPolicy,
      sendRegistrationEmailCode,
      getInviteLinkInfo,
      requestPasswordReset,
      confirmPasswordReset,
    ],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** 获取会话上下文；必须在 `SessionProvider` 内使用。 */
export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession 必须在 <SessionProvider> 内使用');
  return value;
}

/**
 * 读取当前会话用户 id；未挂载 SessionProvider 时回落为本地身份标识。
 * 仅用于路由外 UI 状态的作用域键与身份切换清理，不替代页面的登录/权限判断。
 */
export function useSessionUserId(): string {
  const value = useContext(SessionContext);
  return value?.session?.user.id ?? 'local-owner';
}

/** 读取可选会话上下文（不要求 SessionProvider，用于共享包装组件与根级外壳）。 */
export function useOptionalSession(): SessionContextValue | null {
  return useContext(SessionContext);
}
