/**
 * 移动宿主深链登录移交：接收 `tripatlas://open?code=...&server=...`。
 *
 * - 只解析短时一次性 code 与服务端 origin，校验服务端必须为 HTTPS（DEV 允许回环 HTTP）；
 * - 用户确认后经匿名端点兑换设备凭证，再交给 SyncPort 采用，不绕过已有绑定账号保护；
 * - 未确认或取消时不发起任何网络请求。
 */
import type { SyncPort, SyncTransport } from '@tripatlas/core';
import type { AppHandoffServices, AppHandoffView } from '@tripatlas/ui/online';

export const APP_HANDOFF_SCHEME = 'tripatlas';
export const APP_HANDOFF_HOST = 'open';
/** HTTPS App Links 落地页路径。 */
export const APP_HANDOFF_PATH = '/app/open';

export interface ParsedAppHandoffLink {
  readonly code: string | null;
  readonly serverUrl: string;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** 解析并校验深链；非法链接返回 null。 */
export function parseAppHandoffLink(
  rawUrl: string,
  options: { allowInsecureLocalhost?: boolean } = {},
): ParsedAppHandoffLink | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const isCustomScheme = parsed.protocol === `${APP_HANDOFF_SCHEME}:` && parsed.hostname === APP_HANDOFF_HOST;
  const isAppLink =
    parsed.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    (parsed.pathname === APP_HANDOFF_PATH || parsed.pathname === `${APP_HANDOFF_PATH}/`);
  if (!isCustomScheme && !isAppLink) return null;
  const serverRaw = parsed.searchParams.get('server')?.trim() ?? '';
  if (!serverRaw) return null;
  let server: URL;
  try {
    server = new URL(serverRaw);
  } catch {
    return null;
  }
  const isHttps = server.protocol === 'https:';
  const insecureAllowed = options.allowInsecureLocalhost === true && server.protocol === 'http:' && LOOPBACK.has(server.hostname);
  if ((!isHttps && !insecureAllowed) || server.username || server.password) return null;
  const rawCode = parsed.searchParams.get('code')?.trim() ?? '';
  const code = /^tth_[A-Za-z0-9_-]{8,}$/.test(rawCode) ? rawCode : null;
  return { code, serverUrl: server.origin };
}

export interface MobileAppHandoffDeps {
  readonly sync: Pick<SyncPort, 'adoptDeviceCredential'>;
  readonly transport: Pick<SyncTransport, 'send'> & {
    readonly baseUrl?: string;
    setBaseUrl?(url: string): void;
  };
  readonly allowInsecureLocalhost?: boolean;
  readonly log?: (line: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function responseErrorMessage(json: unknown, status: number): string {
  const nested = asRecord(asRecord(json)['error']);
  if (typeof nested['message'] === 'string' && nested['message'].trim()) return nested['message'];
  return `请求失败（HTTP ${status}）`;
}

/** 创建移动端深链登录移交服务。 */
export function createMobileAppHandoffService(deps: MobileAppHandoffDeps): AppHandoffServices {
  const listeners = new Set<() => void>();
  let pending: { code: string; serverUrl: string } | null = null;
  let view: AppHandoffView = {
    pending: false,
    serverUrl: null,
    phase: 'idle',
    error: null,
    boundConflict: false,
  };

  function emit(next: AppHandoffView): void {
    view = next;
    for (const listener of [...listeners]) listener();
  }

  return {
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async receive(url) {
      const parsed = parseAppHandoffLink(url, { allowInsecureLocalhost: deps.allowInsecureLocalhost });
      if (!parsed) {
        deps.log?.('handoff.link.invalid');
        return;
      }
      if (!parsed.code) {
        deps.log?.('handoff.link.no_code');
        return;
      }
      if (pending && pending.code === parsed.code && pending.serverUrl === parsed.serverUrl) return;
      pending = { code: parsed.code, serverUrl: parsed.serverUrl };
      emit({
        pending: true,
        serverUrl: parsed.serverUrl,
        phase: 'idle',
        error: null,
        boundConflict: false,
      });
      deps.log?.('handoff.link.received');
    },
    async confirm() {
      if (!pending) return;
      const current = pending;
      const previousBaseUrl = typeof deps.transport.baseUrl === 'string' ? deps.transport.baseUrl : '';
      emit({ ...view, phase: 'exchanging', error: null, boundConflict: false });
      try {
        deps.transport.setBaseUrl?.(current.serverUrl);
        const response = await deps.transport.send({
          method: 'POST',
          path: '/api/auth/handoff-codes/exchange',
          auth: 'none',
          json: { code: current.code },
        });
        if (response.status !== 200) {
          throw new Error(responseErrorMessage(response.json, response.status));
        }
        const body = asRecord(response.json);
        const token = typeof body['token'] === 'string' ? body['token'] : '';
        const credential = asRecord(body['credential']);
        const user = asRecord(body['user']);
        const deviceId = typeof credential['id'] === 'string' ? credential['id'] : '';
        const accountId = typeof user['id'] === 'string' ? user['id'] : '';
        if (!token || !deviceId || !accountId) throw new Error('登录移交响应格式无效');
        const displayName =
          (typeof user['display_name'] === 'string' && user['display_name']) ||
          (typeof user['displayName'] === 'string' && user['displayName']) ||
          '';
        const email = typeof user['email'] === 'string' ? user['email'] : '';
        try {
          await deps.sync.adoptDeviceCredential({
            serverUrl: current.serverUrl,
            deviceId,
            token,
            ...(typeof credential['label'] === 'string' ? { label: credential['label'] } : {}),
            ...(typeof credential['created_at'] === 'string' ? { issuedAt: credential['created_at'] } : {}),
            account: { accountId, displayName, email },
          });
        } catch (cause) {
          const code = cause && typeof cause === 'object' && 'code' in cause ? (cause as { code?: unknown }).code : '';
          if (code === 'ACCOUNT_SWITCH_BLOCKED') {
            emit({
              pending: true,
              serverUrl: current.serverUrl,
              phase: 'error',
              error: '当前本地空间已绑定其他账号，请先在设置中解绑后再试。',
              boundConflict: true,
            });
            return;
          }
          throw cause;
        }
        pending = null;
        emit({
          pending: false,
          serverUrl: null,
          phase: 'done',
          error: null,
          boundConflict: false,
        });
        deps.log?.('handoff.link.adopted');
      } catch (cause) {
        const message =
          cause instanceof Error && cause.message
            ? cause.message
            : '登录移交失败，请在 App 中手动登录';
        pending = current;
        // 兑换/采用失败时恢复原传输基地址，避免影响已有连接；采用成功由运行时刷新为新服务端。
        if (previousBaseUrl && previousBaseUrl !== current.serverUrl) {
          try {
            deps.transport.setBaseUrl?.(previousBaseUrl);
          } catch {
            // 忽略恢复失败。
          }
        }
        emit({
          pending: true,
          serverUrl: current.serverUrl,
          phase: 'error',
          error: message,
          boundConflict: false,
        });
        deps.log?.(`handoff.link.failed=${cause instanceof Error ? cause.message : String(cause)}`);
      }
    },
    dismiss() {
      if (view.phase === 'confirming' || view.phase === 'exchanging') return;
      pending = null;
      emit({ pending: false, serverUrl: null, phase: 'idle', error: null, boundConflict: false });
    },
  };
}
