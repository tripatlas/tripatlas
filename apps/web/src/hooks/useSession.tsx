/**
 * Web 宿主会话适配：把 `@tripatlas/ui/online` 的认证端口接到现有 HTTP 会话实现。
 * 页面本身只依赖共享 UI 的上下文，不直接 import 本文件。
 */
import type { ReactNode } from 'react';
import {
  OnlineAuthProvider,
  SessionProvider as SharedSessionProvider,
  useSession,
  type AuthPort,
  type OnlineSession,
  type SessionContextValue,
} from '@tripatlas/ui/online';
import {
  restoreSession,
  signIn as doSignIn,
  signOut as doSignOut,
  signUp as doSignUp,
  type SignUpInput,
} from '../services/http/session';

export { useSession };
export type { SessionContextValue };

/** Web 认证端口（供共享应用根组件装配，同时保持现有页面包装兼容）。 */
export const webAuthPort: AuthPort = {
  restoreSession: (): Promise<OnlineSession | null> => restoreSession(),
  signIn: (email: string, password: string): Promise<OnlineSession> => doSignIn(email, password),
  signUp: (input: SignUpInput): Promise<OnlineSession> => doSignUp(input),
  signOut: (): Promise<void> => doSignOut(),
};

/** 兼容现有页面的无参 `SessionProvider`；认证端口由 Web 适配器提供。 */
export function SessionProvider({ children }: { children: ReactNode }): JSX.Element {
  return (
    <OnlineAuthProvider auth={webAuthPort}>
      <SharedSessionProvider>{children}</SharedSessionProvider>
    </OnlineAuthProvider>
  );
}
