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

/** 注册输入。 */
export interface OnlineSignUpInput {
  email: string;
  password: string;
  display_name: string;
}

/** 在线认证端口：由宿主实现（Web 为 HTTP + 本地会话恢复）。 */
export interface AuthPort {
  restoreSession(): Promise<OnlineSession | null>;
  signIn(email: string, password: string): Promise<OnlineSession>;
  signUp(input: OnlineSignUpInput): Promise<OnlineSession>;
  signOut(): Promise<void>;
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
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** 会话 Provider：必须在 `OnlineAuthProvider` 内使用。 */
export function SessionProvider({ children }: { children: ReactNode }): JSX.Element {
  const auth = useContext(AuthPortContext);
  if (!auth) throw new Error('在线会话缺少认证端口，请先挂载 <OnlineAuthProvider>');

  return <SessionStateProvider auth={auth}>{children}</SessionStateProvider>;
}

function SessionStateProvider({
  auth,
  children,
}: {
  auth: AuthPort;
  children: ReactNode;
}): JSX.Element {
  const [session, setSession] = useState<OnlineSession | null>(null);
  const [loading, setLoading] = useState(true);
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
    void bootstrap();
  }, [bootstrap]);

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
    await auth.signOut();
    setSession(null);
  }, [auth]);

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
    }),
    [session, loading, error, signIn, signUp, signOut, bootstrap],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

/** 获取会话上下文；必须在 `SessionProvider` 内使用。 */
export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession 必须在 <SessionProvider> 内使用');
  return value;
}
