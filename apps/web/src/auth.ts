/**
 * Web 宿主认证端口：把共享 UI 的 AuthPort 接到在线 HTTP 会话实现。
 * 页面本身只依赖共享 UI 的会话上下文，不直接引用本文件。
 */

import type { AuthPort, OnlineSession } from '@tripatlas/ui/online';
import {
  confirmPasswordReset,
  getInviteLinkInfo,
  getRegistrationPolicy,
  requestPasswordReset,
  restoreSession,
  sendRegistrationEmailCode,
  signIn as doSignIn,
  signOut as doSignOut,
  signUp as doSignUp,
  type SignUpInput,
} from './services/http/session';

/** Web 认证端口（供共享应用根组件装配）。 */
export const webAuthPort: AuthPort = {
  restoreSession: (): Promise<OnlineSession | null> => restoreSession(),
  signIn: (email: string, password: string): Promise<OnlineSession> => doSignIn(email, password),
  signUp: (input: SignUpInput): Promise<OnlineSession> => doSignUp(input),
  signOut: (): Promise<void> => doSignOut(),
  getRegistrationPolicy: () => getRegistrationPolicy(),
  sendRegistrationEmailCode: (email: string) => sendRegistrationEmailCode(email),
  getInviteLinkInfo: (token: string) => getInviteLinkInfo(token),
  requestPasswordReset: (email: string) => requestPasswordReset(email),
  confirmPasswordReset: (input) => confirmPasswordReset(input),
};
