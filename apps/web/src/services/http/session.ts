/**
 * 会话管理（服务端令牌 + 浏览器本地存储）。
 * ---------------------------------------------------------------
 * - Web 端唯一数据源 = 服务端数据库：登录 / 注册**只**走 `/api/auth/*`，
 * 不存在本地账号体系，也没有「后端未就绪时的降级登录」；
 * - 会话（`{ token, user }`）存 `localStorage`（版本化键名 `tripatlas.auth.v1`）；
 * - 启动时用本地 token 调 `GET /api/me` 校验并刷新用户。
 *
 * 平台级角色（`super_admin`）与计划内角色（owner/admin/participant）
 * 是**两套独立概念**，不可互相推导。
 */

import {
  OnlineAccountBannedError,
  type OnlineEmailCodeSendResult,
  type OnlinePublicInviteLinkInfo,
  type OnlinePublicRegistrationPolicy,
  type Session,
} from '@tripatlas/ui/online';
import {
  ApiError,
  authApi,
  cancelPendingRequests,
  setAuthToken,
  setCurrentUser,
} from './client';

/** 本地会话存储键（版本化，便于日后结构升级）。 */
const AUTH_KEY = 'tripatlas.auth.v1';

/** 安全读取 `localStorage`（jsdom / 受限环境无该能力时返回 null）。 */
function readStore(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** 安全写入 / 删除 `localStorage`（写失败只当作「不记忆」，不影响会话）。 */
function writeStore(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* 存不下只是不记忆，不阻断登录 */
  }
}

/**
 * 读取本地已保存的会话（不校验、不刷新）。
 *
 * @returns 会话；无 / 解析失败返回 null。
 */
export function loadStoredSession(): Session | null {
  const raw = readStore(AUTH_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Session>;
    if (typeof parsed.token === 'string' && parsed.user && typeof parsed.user.id === 'string') {
      return { token: parsed.token, user: parsed.user };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 持久化 / 清除会话，并同步传输层（token + 当前用户）。
 *
 * @param session 会话；`null` 表示登出。
 */
export function persistSession(session: Session | null): void {
  // 登录 / 切身份 / 登出 / 会话失效都中止上一身份的进行中请求（含上传与下载）。
  cancelPendingRequests();
  if (!session) {
    writeStore(AUTH_KEY, null);
    setAuthToken(null);
    setCurrentUser(null);
    return;
  }
  writeStore(AUTH_KEY, JSON.stringify(session));
  setAuthToken(session.token);
  setCurrentUser(session.user);
}

/**
 * 用本地 token 恢复并校验会话。
 *
 * - 无本地 token → 返回 null（未登录）；
 * - `GET /api/me` 成功 → 刷新用户并回写本地，返回会话；
 * - `401` → 清会话返回 null（回登录页）；
 * - 网络不可达（`ApiError.status === 0`）→ **抛错**（由 `useSession` 呈现应用级错误页 + 重试）。
 *
 * @returns 恢复后的会话；未登录为 null。
 */
export async function restoreSession(): Promise<Session | null> {
  const stored = loadStoredSession();
  if (!stored) return null;
  // 先落 token，后续 `/api/me` 才能带上鉴权头。
  setAuthToken(stored.token);
  setCurrentUser(stored.user);
  try {
    const me = await authApi.me();
    const session: Session = { token: stored.token, user: me.user };
    persistSession(session);
    return session;
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 401) {
      persistSession(null);
      return null;
    }
    if (cause instanceof ApiError && cause.status === 403) {
      const details =
        cause.details && typeof cause.details === 'object'
          ? (cause.details as { reason?: unknown; banned_until?: unknown })
          : null;
      if (details?.reason === 'account_banned') {
        const bannedUntil =
          typeof details.banned_until === 'string' && details.banned_until
            ? details.banned_until
            : undefined;
        // 封禁账号不能继续持有本地会话：先清凭据与在途请求，再把封禁原因交给登录页展示。
        persistSession(null);
        throw new OnlineAccountBannedError(cause.message || '账号已被封禁', bannedUntil);
      }
    }
    // 网络不可达 / 服务端错误：保留本地 token，向上抛，由应用级错误页处理。
    throw cause instanceof Error ? cause : new Error(String(cause));
  }
}

/**
 * 登录（服务端签发会话）。
 *
 * @throws 当邮箱或密码为空（表单级校验）或服务端拒绝时抛出。
 */
export async function signIn(email: string, password: string): Promise<Session> {
  const trimmedEmail = email.trim();
  if (!trimmedEmail) throw new Error('请输入邮箱');
  if (!password) throw new Error('请输入密码');
  const result = await authApi.login({ email: trimmedEmail, password });
  const session: Session = { token: result.token, user: result.user };
  persistSession(session);
  return session;
}

/** 注册入参。 */
export interface SignUpInput {
  /** 邮箱（登录名）。 */
  email: string;
  /** 口令（≥ 8 位，与服务端注册校验一致）。 */
  password: string;
  /** 昵称（展示名）。 */
  display_name: string;
  /** 开启注册邮箱验证时的 6 位验证码。 */
  verification_code?: string;
  /** 注册邀请链接 token。 */
  invite_token?: string;
}

/**
 * 注册并直接登录（服务端签发会话，新账号一律普通用户）。
 *
 * @throws 当字段非法或邮箱已被占用时抛出（表单级提示）。
 */
export async function signUp(input: SignUpInput): Promise<Session> {
  const email = input.email.trim();
  const displayName = input.display_name.trim();
  if (!displayName) throw new Error('请输入昵称');
  if (!email) throw new Error('请输入邮箱');
  if (input.password.length < 8) throw new Error('密码至少 8 位');
  const result = await authApi.register({
    email,
    password: input.password,
    display_name: displayName,
    ...(input.verification_code ? { verification_code: input.verification_code.trim() } : {}),
    ...(input.invite_token ? { invite_token: input.invite_token.trim() } : {}),
  });
  const session: Session = { token: result.token, user: result.user };
  persistSession(session);
  return session;
}

/** 读取公开注册策略。 */
export function getRegistrationPolicy(): Promise<OnlinePublicRegistrationPolicy> {
  return authApi.getRegistrationPolicy();
}

/** 发送注册邮箱验证码。 */
export function sendRegistrationEmailCode(email: string): Promise<OnlineEmailCodeSendResult> {
  return authApi.sendRegistrationEmailCode({ email: email.trim() });
}

/** 查询注册邀请链接是否可用。 */
export function getInviteLinkInfo(token: string): Promise<OnlinePublicInviteLinkInfo> {
  return authApi.getInviteLinkInfo(token.trim());
}

/** 发送忘记密码验证码。 */
export function requestPasswordReset(email: string): Promise<OnlineEmailCodeSendResult> {
  return authApi.requestPasswordReset({ email: email.trim() });
}

/** 使用验证码重置密码。 */
export function confirmPasswordReset(input: {
  email: string;
  code: string;
  new_password: string;
}): Promise<{ message: string }> {
  return authApi.confirmPasswordReset({
    email: input.email.trim(),
    code: input.code.trim(),
    new_password: input.new_password,
  });
}

/**
 * 登出（尽力通知服务端，失败忽略；本地会话一定会清）。
 */
export async function signOut(): Promise<void> {
  try {
    await authApi.logout();
  } catch {
    /* 服务端不可达 / 令牌已失效都不影响本地登出 */
  }
  persistSession(null);
}
