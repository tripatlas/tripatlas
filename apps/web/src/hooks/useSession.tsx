/**
 * 会话上下文。
 * ---------------------------------------------------------------
 * - 启动时 `restoreSession`：读本地 token → `GET /api/me` 校验并刷新用户；
 * `401` 清会话回登录页；服务端不可达 → 暴露 `error`（应用级错误页 + 重试）。
 * - 平台级角色（`super_admin`）与计划内角色（owner/admin/participant）
 * 是**两套独立概念**，不可互相推导。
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
import {
  restoreSession,
  signIn as doSignIn,
  signOut as doSignOut,
  signUp as doSignUp,
  type SignUpInput,
} from '../data/session';
import type { Session } from '../data/types';

/** 会话上下文值。 */
export interface SessionContextValue {
  /** 当前会话（未登录为 null）。 */
  session: Session | null;
  /** 初始化中（恢复会话 + 校验令牌）。 */
  loading: boolean;
  /** 初始化失败时的错误（**非 null 表示服务端不可达 / 令牌校验异常**）。 */
  error: Error | null;
  /** 是否为平台级超级管理员。 */
  isSuperAdmin: boolean;
  /** 登录。 */
  signIn: (email: string, password: string) => Promise<void>;
  /** 注册（成功后自动登录）。 */
  signUp: (input: SignUpInput) => Promise<void>;
  /** 登出。 */
  signOut: () => Promise<void>;
  /** 重新初始化会话（应用级错误页「重试」按钮调用）。 */
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** 会话 Provider。 */
export function SessionProvider({ children }: { children: ReactNode }): JSX.Element {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  /**
   * 恢复会话。
   *
   * 【健壮性】任何失败都**不能**让 App 永久卡在转圈 —— 必须把错误暴露出来
   * 并给出重试入口（`refresh`）。
   */
  const bootstrap = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const restored = await restoreSession();
      setSession(restored);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  /** 登录。 */
  const signIn = useCallback(async (email: string, password: string): Promise<void> => {
    setSession(await doSignIn(email, password));
  }, []);

  /** 注册（成功后自动登录）。 */
  const signUp = useCallback(async (input: SignUpInput): Promise<void> => {
    setSession(await doSignUp(input));
  }, []);

  /** 登出。 */
  const signOut = useCallback(async (): Promise<void> => {
    await doSignOut();
    setSession(null);
  }, []);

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

/**
 * 读取会话上下文。
 *
 * @throws 当在 `SessionProvider` 之外使用时抛出。
 */
export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession 必须在 <SessionProvider> 内部使用');
  return value;
}
