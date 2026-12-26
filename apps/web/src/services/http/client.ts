/**
 * API 传输层（唯一一处直接接触 `fetch` 的地方）。
 * ---------------------------------------------------------------
 * - 路径 / 方法 / 入参 / 出参 **严格对齐服务端接口清单**；
 * 前端不自行发明接口约定；若后端实现与此不一致，应当由后端改，
 * 而不是前端私改。
 * - 鉴权令牌通过 `Authorization: Bearer <token>` 传递；
 * 分享页口令通过 `x-share-password` 头传递（**绝不放进 URL**）。
 * - 本模块只负责把失败翻译成 `ApiError`，不做任何降级判断
 * （Web 端唯一数据源 = 服务端数据库，服务端不可达即报错，由页面呈现重试）。
 */

import {
  OnlineApiError,
  type OnlineEmailCodeSendResult,
  type OnlinePublicInviteLinkInfo,
  type OnlinePublicRegistrationPolicy,
  type User,
} from '@tripatlas/ui/online';

/** API 错误（继承共享在线端口错误，统一跨边界映射）。 */
export class ApiError extends OnlineApiError {
  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(status, message, code, details);
    this.name = 'ApiError';
  }

  /** 是否为「未登录 / token 过期」。 */
  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  /** 是否为「权限不足」。 */
  get isForbidden(): boolean {
    return this.status === 403;
  }
}

/**
 * 解析 API 基地址。
 *
 * 三档优先级：
 * 1. 显式绝对地址（`https://api.example.com`）→ 原样使用（跨源部署，需服务端
 * `CORS_ORIGINS` 白名单放行本前端来源）；
 * 2. 显式相对路径（`/api-proxy`）→ 拼到当前 `origin`（同源反代）；
 * 3. **未配置** → 生产取 `window.location.origin`（同源托管：镜像里的 server
 * 同时提供 UI 与 API），开发态退回 `http://localhost:8080`（`vite dev` 在 5173）。
 *
 * 【为什么不能简单回退到 `http://localhost:8080`】生产同源部署时，那会让**远端用户**
 * 把请求打到自己的机器（页面能开、接口全挂，且表现为「本地模式」而不是报错）。
 * 【为什么也不能把 base 写成 `/`】`new URL(path, '/')` 会抛 `Invalid URL` ——
 * base 必须是绝对 URL。所以这里统一归一化成**绝对 origin**，下游三处 `new URL` 才安全。
 */
function resolveApiBaseUrl(rawInput?: string): string {
  const raw = (rawInput ?? (import.meta.env.VITE_API_BASE_URL as string | undefined))?.trim();
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  if (raw) {
    if (raw.startsWith('/')) return `${origin}${raw.replace(/\/+$/, '')}`;
    return raw.replace(/\/+$/, '');
  }
  return import.meta.env.DEV ? 'http://localhost:8080' : origin;
}

/** API 基地址（绝对 URL，无尾斜杠）；启动时可通过 `configureApiBaseUrl` 注入。 */
export let API_BASE_URL: string = resolveApiBaseUrl();

/**
 * 启动时注入 API 基地址（空值/未传按环境变量与同源规则解析）。
 *
 * @param baseUrl 显式基地址（绝对地址或相对路径）
 * @returns 归一化后的绝对基地址
 */
export function configureApiBaseUrl(baseUrl?: string): string {
  API_BASE_URL = resolveApiBaseUrl(baseUrl);
  return API_BASE_URL;
}

/**
 * 按当前 API 基地址拼接请求 URL（保留基地址中的路径前缀）。
 *
 * @param path 以 `/` 开头的接口路径
 */
export function apiUrl(path: string): URL {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return new URL(`${API_BASE_URL.replace(/\/+$/, '')}${normalizedPath}`);
}

/** 分享页口令（通过请求头传递，绝不放进 URL；仅公开分享接口携带）。 */
let sharePassword: string | undefined;

/** 设置分享口令。 */
export function setSharePassword(password: string | undefined): void {
  sharePassword = password;
}

function shareHeaderFor(path: string): Record<string, string> {
  return sharePassword && path.startsWith('/api/public/') ? { 'x-share-password': sharePassword } : {};
}

let authToken: string | null = null;

/** 设置登录令牌。 */
export function setAuthToken(token: string | null): void {
  authToken = token;
}

/** 读取登录令牌。 */
export function getAuthToken(): string | null {
  return authToken;
}

/** 进行中的可取消请求控制器集合。 */
const activeControllers = new Set<AbortController>();

/** 取消所有进行中的请求（登出 / 会话失效时调用）。 */
export function cancelPendingRequests(): void {
  for (const controller of activeControllers) controller.abort();
  activeControllers.clear();
}

/** 统一把 fetch 异常翻译成 ApiError（区分取消与网络不可用）。 */
function toTransportError(error: unknown, aborted: boolean): ApiError {
  if (aborted || (error instanceof DOMException && error.name === 'AbortError')) {
    return new ApiError(0, '请求已取消', 'REQUEST_ABORTED');
  }
  return new ApiError(0, `网络不可用：${error instanceof Error ? error.message : String(error)}`);
}

interface TrackedRequest {
  controller: AbortController;
  cleanup: () => void;
}

/**
 * 创建并登记本次请求的 AbortController：
 * - 外部 signal 中止时联动内部 controller；
 * - 登出 / 401 清理 / 身份切换调用 `cancelPendingRequests()` 时一并中止；
 * - `cleanup()` 幂等移除登记与外部监听（成功、失败、取消都必须调用）。
 */
function beginTrackedRequest(external?: AbortSignal): TrackedRequest {
  const controller = new AbortController();
  const abortFromExternal = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', abortFromExternal, { once: true });
  }
  activeControllers.add(controller);
  let cleaned = false;
  return {
    controller,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      activeControllers.delete(controller);
      external?.removeEventListener('abort', abortFromExternal);
    },
  };
}

/**
 * 当前登录用户（供 `fromMemberWire` 判定 `is_me` 时映射真实 `user_id`）。
 *
 * 【为什么不把 user_id 塞进成员视图】服务端 `MemberView` 刻意不带 `user_id`，
 * 避免扩大跨账号泄漏面。Web 侧只需要知道「这条成员是不是我」，因此用本进程内
 * 的当前用户即可派生：`is_me === true` 的成员用真实 id，其余一律空串。
 */
let currentUser: User | null = null;

/** 设置当前登录用户（会话恢复 / 登录成功时调用）。 */
export function setCurrentUser(user: User | null): void {
  currentUser = user;
}

/** 读取当前登录用户。 */
export function getCurrentUser(): User | null {
  return currentUser;
}

/** 请求选项。 */
export interface RequestOptions {
  /** HTTP 方法。 */
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  /** 请求体（自动 JSON 序列化）。 */
  body?: unknown;
  /** 查询参数（`undefined` 的键会被忽略）。 */
  query?: Record<string, string | number | boolean | undefined>;
  /** 取消信号。 */
  signal?: AbortSignal;
}

/** 发起一次请求。 */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const url = apiUrl(path);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  Object.assign(headers, shareHeaderFor(path));

  const { controller, cleanup } = beginTrackedRequest(options.signal);

  try {
    const response = await fetch(url.toString(), {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });

    if (response.status === 204) return undefined as T;

    const text = await response.text();
    const payload: unknown = text ? safeJsonParse(text) : null;

    if (!response.ok) {
      const code = extractCode(payload);
      const message = extractMessage(payload) ?? `请求失败（HTTP ${response.status}）`;
      throw new ApiError(response.status, message, code, extractDetails(payload));
    }
    return payload as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw toTransportError(error, controller.signal.aborted);
  } finally {
    cleanup();
  }
}

/** 宽松 JSON 解析。 */
function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 从错误响应体里取结构化详情（优先服务端嵌套结构 `{ error: { details } }`，兼容顶层）。 */
function extractDetails(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const nested = record['error'];
  if (nested && typeof nested === 'object') {
    const details = (nested as Record<string, unknown>)['details'];
    if (details !== undefined) return details;
  }
  return record['details'];
}

/** 从错误响应体里取错误码（优先服务端嵌套结构 `{ error: { code } }`，兼容顶层）。 */
function extractCode(payload: unknown): string | undefined {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const nested = record['error'];
    if (nested && typeof nested === 'object') {
      const code = (nested as Record<string, unknown>)['code'];
      if (typeof code === 'string') return code;
    }
    const code = record['code'] ?? record['error_code'];
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** 从错误响应体里取错误文案（优先服务端嵌套结构 `{ error: { message } }`，兼容顶层）。 */
function extractMessage(payload: unknown): string | undefined {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    const nested = record['error'];
    if (nested && typeof nested === 'object') {
      const message = (nested as Record<string, unknown>)['message'];
      if (typeof message === 'string') return message;
    }
    const message = record['message'] ?? record['detail'] ?? record['error_message'];
    if (typeof message === 'string') return message;
  }
  return undefined;
}

/**
 * 上传 multipart 表单（票据上传）。
 *
 * 不能复用 `request` —— 它固定以 JSON 序列化请求体。
 *
 * @param path 路径
 * @param form 表单数据
 */
export async function uploadMultipart<T>(
  path: string,
  form: FormData,
  signal?: AbortSignal,
): Promise<T> {
  const url = apiUrl(path);
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  Object.assign(headers, shareHeaderFor(path));

  const { controller, cleanup } = beginTrackedRequest(signal);
  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    });
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!response.ok) {
      const payload = safeJsonParse(text);
      throw new ApiError(
        response.status,
        extractMessage(payload) ?? '上传失败',
        extractCode(payload),
        extractDetails(payload),
      );
    }
    return (text ? safeJsonParse(text) : null) as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw toTransportError(error, controller.signal.aborted);
  } finally {
    cleanup();
  }
}

/** 上传原始字节（application/octet-stream 等），由调用方提供内容类型与校验头。 */
export async function uploadOctets<T>(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<T> {
  const url = apiUrl(path);
  const requestHeaders: Record<string, string> = { ...headers };
  if (authToken) requestHeaders['Authorization'] = `Bearer ${authToken}`;
  const { controller, cleanup } = beginTrackedRequest(signal);
  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers: requestHeaders,
      body,
      signal: controller.signal,
    });
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!response.ok) {
      const payload = safeJsonParse(text);
      throw new ApiError(
        response.status,
        extractMessage(payload) ?? '上传失败',
        extractCode(payload),
        extractDetails(payload),
      );
    }
    return (text ? safeJsonParse(text) : null) as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw toTransportError(error, controller.signal.aborted);
  } finally {
    cleanup();
  }
}

/**
 * 下载需要登录鉴权的二进制资源（例如票据文件）。
 *
 * @param path 接口路径
 * @returns 文件内容
 */
export async function downloadBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const url = apiUrl(path);
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const { controller, cleanup } = beginTrackedRequest(signal);
  try {
    const response = await fetch(url.toString(), {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      const payload = safeJsonParse(text);
      throw new ApiError(
        response.status,
        extractMessage(payload) ?? `下载失败（HTTP ${response.status}）`,
        extractCode(payload),
        extractDetails(payload),
      );
    }
    return await response.blob();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw toTransportError(error, controller.signal.aborted);
  } finally {
    cleanup();
  }
}

/* ── 认证 ─────────────────────────────────────────────────────────── */

/** 认证接口。 */
export const authApi = {
  /** 注册（按平台注册策略可选携带验证码与邀请 token）。 */
  register: (body: {
    email: string;
    password: string;
    display_name: string;
    verification_code?: string;
    invite_token?: string;
  }) => request<{ token: string; user: User }>('/api/auth/register', { method: 'POST', body }),
  /** 登录。 */
  login: (body: { email: string; password: string }) =>
    request<{ token: string; user: User }>('/api/auth/login', { method: 'POST', body }),
  /** 登出。 */
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  /** 当前用户与成员身份。 */
  me: () => request<{ user: User; memberships: unknown[] }>('/api/me'),
  /** 公开注册策略。 */
  getRegistrationPolicy: () =>
    request<OnlinePublicRegistrationPolicy>('/api/auth/registration-policy'),
  /** 发送注册邮箱验证码。 */
  sendRegistrationEmailCode: (body: { email: string }) =>
    request<OnlineEmailCodeSendResult>('/api/auth/register/email-code', { method: 'POST', body }),
  /** 校验注册邀请链接。 */
  getInviteLinkInfo: (token: string) =>
    request<OnlinePublicInviteLinkInfo>(`/api/auth/invite-links/${encodeURIComponent(token)}`),
  /** 发送忘记密码验证码。 */
  requestPasswordReset: (body: { email: string }) =>
    request<OnlineEmailCodeSendResult>('/api/auth/password-reset/request', { method: 'POST', body }),
  /** 使用验证码重置密码。 */
  confirmPasswordReset: (body: { email: string; code: string; new_password: string }) =>
    request<{ message: string }>('/api/auth/password-reset/confirm', { method: 'POST', body }),
};
