/**
 * 移动端在线扩展适配器（基于同步 HTTP 通道与统一账号会话）。
 *
 * 共享领域（计划/成员/行程/账单/草稿）保持本地优先；账号协作、公开分享、
 * 平台 AI / MCP / 平台管理等在线扩展仅在统一身份已激活时走服务端。
 * 离线或未绑定/未登录时由复合服务回退本地实现（占位方法给出明确提示）。
 */
import {
  SyncTransportError,
  type SyncTransport,
  type SyncTransportRequest,
  type SyncTransportResponse,
} from '@tripatlas/core';
import {
  OnlineApiError,
  type AdminPlanListItem,
  type AdminUserListItem,
  type OnlineAdminBreakGlassGrant,
  type OnlineAdminPlanContent,
  type AiCatalogAutoRefreshInput,
  type AiCatalogView,
  type AiChannels,
  type AiConfigProfileInput,
  type AiConfigProfileView,
  type AiConfigTestInput,
  type AiConnectionTestView,
  type AiGenerationJob,
  type AiGenerationOptionsView,
  type AiModelOption,
  type AiModelsInput,
  type AuditLog,
  type CreateAiGenerationInput,
  type InvitationPreview,
  type InvitationResult,
  type McpAccessView,
  type McpConfigInput,
  type McpConfigView,
  type MemberRole,
  type OnlineAdminPageQuery,
  type OnlineAdminPlanDetail,
  type OnlineAdminQuery,
  type OnlineCollaborationServices,
  type OnlineCreateInviteLinkInput,
  type OnlineCreateShareLinkOptions,
  type OnlineCreatedInviteLink,
  type OnlineInviteLinkUserView,
  type OnlineInviteLinkView,
  type OnlineMailConfigInput,
  type OnlineMailConfigView,
  type OnlineMember,
  type OnlinePagedResult,
  type OnlinePublicPlanDTO,
  type OnlineRegistrationMode,
  type OnlineRegistrationPolicyView,
  type OnlineServices,
  type PagedResponse,
  type PlatformAiConfigProfileInput,
  type PlatformAiConfigProfileView,
  type PlatformAiSettingsInput,
  type PlatformAiSettingsView,
  type ShareLinkCreated,
  type ShareLinkMeta,
} from '@tripatlas/core/contracts';
import type { MobileOnlineSnapshot } from './onlineRuntime.js';
import type { LocalUiServices } from './sharedServices.js';

type Transport = Pick<SyncTransport, 'send'>;
type Query = Record<string, string>;

export interface RemoteOnlineServicesDeps {
  readonly transport: Transport;
  readonly getSnapshot: () => MobileOnlineSnapshot;
  /** 账号会话过期时用设备凭证强制续期；并发 401 共用运行时内的同一次兑换。 */
  readonly renewSession?: () => Promise<MobileOnlineSnapshot['session']>;
}

export interface RemoteOnlineExtensionServices {
  readonly ai: OnlineServices['ai'];
  readonly admin: OnlineServices['admin'];
  readonly share: OnlineServices['share'];
  readonly mcp: OnlineServices['mcp'];
  readonly collaboration: OnlineCollaborationServices;
  readonly listMemberDirectory: (planId: string) => Promise<ReadonlyMap<string, boolean>>;
}

const FALLBACK_CHANNELS: AiChannels = {
  mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
};

function fallbackChannels(): AiChannels {
  return { mcp: { ...FALLBACK_CHANNELS.mcp } };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 去掉查询参数中的 undefined。 */
function compactQuery(query: Record<string, unknown> | undefined): Query | undefined {
  if (!query) return undefined;
  const out: Query = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      out[key] = String(value);
    }
  }
  return out;
}

function normalizeChannels(raw: unknown): AiChannels {
  const record = asRecord(raw);
  const mcp = asRecord(record['mcp']);
  return {
    mcp: {
      enabled: mcp['enabled'] === true,
      endpoint: typeof mcp['endpoint'] === 'string' ? mcp['endpoint'] : '/api/mcp',
      token_ready: mcp['token_ready'] === true,
    },
  };
}

function mapPlan(raw: unknown): AdminPlanListItem {
  const r = asRecord(raw);
  const owner = asRecord(r['owner']);
  return {
    id: str(r['id']),
    title: str(r['name']),
    owner_user_id: str(owner['id']),
    owner_display_name: str(owner['display_name']),
    created_at: str(r['created_at']),
    member_count: num(r['member_count']),
    itinerary_version_count: num(r['itinerary_version_count']),
    status: str(r['status'], 'active') as AdminPlanListItem['status'],
  };
}

function mapUser(raw: unknown): AdminUserListItem {
  const r = asRecord(raw);
  const item: AdminUserListItem = {
    id: str(r['id']),
    display_name: str(r['display_name']),
    email_masked: str(r['email_masked']),
    platform_role: str(r['platform_role'], 'user') as AdminUserListItem['platform_role'],
    status: str(r['status'], 'active') as AdminUserListItem['status'],
    registered_at: str(r['created_at']),
    has_plans: num(r['plan_count']) > 0,
  };
  if (typeof r['banned_until'] === 'string') item.banned_until = r['banned_until'];
  if (typeof r['last_login_at'] === 'string') item.last_login_at = r['last_login_at'];
  return item;
}

function mapAudit(raw: unknown): AuditLog {
  const r = asRecord(raw);
  const actorUserId = str(r['actor_user_id']);
  const item: AuditLog = {
    id: str(r['id']),
    created_at: str(r['created_at']),
    actor_user_id: actorUserId,
    actor_display_name: str(r['actor_display_name']) || actorUserId,
    action: str(r['action']),
    target_type: str(r['target_type']),
    target_id: str(r['target_id']),
    result: str(r['result'], 'success') as AuditLog['result'],
  };
  if (typeof r['ip'] === 'string') item.ip = r['ip'];
  if (typeof r['user_agent'] === 'string') item.user_agent = r['user_agent'];
  if (typeof r['reason'] === 'string') item.reason = r['reason'];
  return item;
}

function mapPlanDetail(raw: unknown): OnlineAdminPlanDetail {
  const r = asRecord(raw);
  const owner = asRecord(r['owner']);
  const destinations = Array.isArray(r['destinations'])
    ? r['destinations'].filter((item): item is string => typeof item === 'string')
    : [];
  const flags = Array.isArray(r['flags'])
    ? r['flags'].map((item) => {
        const f = asRecord(item);
        return {
          flag: str(f['flag']),
          reason: str(f['reason']),
          created_by: str(f['created_by']),
          created_at: str(f['created_at']),
        };
      })
    : [];
  const status = r['status'];
  return {
    id: str(r['id']),
    title: str(r['name']),
    origin: str(r['origin']),
    destinations,
    start_date: str(r['start_date']),
    end_date: str(r['end_date']),
    owner_user_id: str(owner['id']),
    owner_display_name: str(owner['display_name']),
    owner_email_masked: str(owner['email_masked']),
    created_at: str(r['created_at']),
    updated_at: str(r['updated_at']),
    member_count: num(r['member_count']),
    itinerary_version_count: num(r['itinerary_version_count']),
    has_expenses: r['has_expenses'] === true,
    status: status === 'archived' || status === 'banned_owner' ? status : 'active',
    notes: typeof r['notes'] === 'string' ? r['notes'] : null,
    flags,
  };
}

function mapPaged<T>(raw: unknown, mapItem: (raw: unknown) => T): PagedResponse<T> {
  const r = asRecord(raw);
  return {
    items: Array.isArray(r['items']) ? r['items'].map(mapItem) : [],
    total: num(r['total']),
    page: num(r['page'], 1),
    page_size: num(r['pageSize'], 20),
  };
}

function mapShareLink(raw: unknown): ShareLinkMeta {
  const r = asRecord(raw);
  const meta: ShareLinkMeta = {
    id: str(r['id']),
    plan_id: str(r['plan_id']),
    token: typeof r['token'] === 'string' ? r['token'] : null,
    include_budget: bool(r['include_budget']),
    show_members: bool(r['show_members']),
    include_notes: bool(r['include_notes']),
    has_password: bool(r['has_password']),
    view_count: num(r['view_count']),
    revoked: bool(r['revoked']),
    created_at: str(r['created_at']),
    created_by: str(r['created_by']),
    mode: r['mode'] === 'frozen' ? 'frozen' : 'latest',
    show_map: bool(r['show_map'], true),
  };
  if (typeof r['expires_at'] === 'string') meta.expires_at = r['expires_at'];
  if (typeof r['max_views'] === 'number') meta.max_views = r['max_views'];
  if (typeof r['frozen_version_id'] === 'string' || r['frozen_version_id'] === null) {
    meta.frozen_version_id = (r['frozen_version_id'] as string | null) ?? null;
  }
  return meta;
}

function mapMember(raw: unknown): OnlineMember {
  const r = asRecord(raw);
  const roleRaw = r['role'];
  const role: MemberRole =
    roleRaw === 'owner' || roleRaw === 'admin' || roleRaw === 'participant'
      ? roleRaw
      : 'participant';
  return {
    id: str(r['id']),
    plan_id: str(r['plan_id']),
    display_name: str(r['display_name']),
    role,
  };
}

function toShareBody(options: OnlineCreateShareLinkOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    include_budget: options.include_budget,
    show_members: options.show_members,
    include_notes: options.include_notes,
  };
  if (options.expires_at !== undefined) body['expires_at'] = options.expires_at;
  if (options.password) body['password'] = options.password;
  if (options.max_views !== undefined) body['max_views'] = options.max_views;
  if (options.mode) body['mode'] = options.mode;
  if (options.show_map !== undefined) body['show_map'] = options.show_map;
  return body;
}

function errorFromResponse(response: { status: number; json?: unknown }): OnlineApiError {
  const raw = asRecord(response.json);
  const nested = asRecord(raw['error']);
  const source = Object.keys(nested).length > 0 ? nested : raw;
  const message =
    typeof source['message'] === 'string' && source['message'].trim()
      ? source['message']
      : `请求失败（HTTP ${response.status}）`;
  const code = typeof source['code'] === 'string' ? source['code'] : undefined;
  return new OnlineApiError(response.status, message, code, source['details']);
}

function rethrowInvitationTransportError(error: unknown): never {
  if (error instanceof SyncTransportError && error.code === 'NETWORK_UNAVAILABLE') {
    throw new OnlineApiError(0, '网络不可用，请检查连接后重试', 'NETWORK_UNAVAILABLE');
  }
  throw error;
}

/**
 * 创建远程在线扩展实现。
 *
 * 所有方法都要求运行时处于统一账号在线态；否则统一抛出 `OnlineApiError(503)`，
 * 由复合服务在调用前按 `remoteActive` 决定是否回退本地实现。
 */
export function createRemoteOnlineServices(
  deps: RemoteOnlineServicesDeps,
): RemoteOnlineExtensionServices {
  const { transport, getSnapshot } = deps;
  let sharePassword: string | undefined;

  function sessionToken(): string {
    const snapshot = getSnapshot();
    const token = snapshot.session.token;
    if (!snapshot.remoteActive || !token || token === 'local') {
      throw new OnlineApiError(503, '当前离线或未连接同步服务器', 'REMOTE_UNAVAILABLE');
    }
    return token;
  }

  async function sendRequest(
    method: SyncTransportRequest['method'],
    path: string,
    options: {
      query?: Record<string, unknown>;
      json?: unknown;
      anonymous?: boolean;
      sharePasswordHeader?: boolean;
    },
    token: string | null,
  ): Promise<SyncTransportResponse> {
    const headers: Record<string, string> = {};
    const auth = options.anonymous ? 'none' : 'session';
    if (!options.anonymous && token) headers['Authorization'] = `Bearer ${token}`;
    if (options.sharePasswordHeader && sharePassword) {
      headers['x-share-password'] = sharePassword;
    }
    const request: SyncTransportRequest = {
      method,
      path,
      auth,
      headers,
      ...(options.query ? { query: compactQuery(options.query) } : {}),
      ...(options.json !== undefined ? { json: options.json } : {}),
    };
    return transport.send(request);
  }

  async function call<T>(
    method: SyncTransportRequest['method'],
    path: string,
    options: {
      query?: Record<string, unknown>;
      json?: unknown;
      anonymous?: boolean;
      sharePasswordHeader?: boolean;
    } = {},
  ): Promise<T> {
    const anonymous = options.anonymous === true;
    let response = await sendRequest(method, path, options, anonymous ? null : sessionToken());
    if (!anonymous && response.status === 401 && deps.renewSession) {
      let renewedToken: string | null = null;
      try {
        renewedToken = (await deps.renewSession()).token;
      } catch {
        throw errorFromResponse(response);
      }
      if (!renewedToken || renewedToken === 'local') throw errorFromResponse(response);
      response = await sendRequest(method, path, options, renewedToken);
    }
    if (response.status < 200 || response.status >= 300) {
      throw errorFromResponse(response);
    }
    if (response.status === 204) return undefined as T;
    return response.json as T;
  }

  const ai: OnlineServices['ai'] = {
    getMyAiConfigs: () => call<AiConfigProfileView[]>('GET', '/api/me/ai-configs'),
    createMyAiConfig: (input: AiConfigProfileInput) =>
      call<AiConfigProfileView>('POST', '/api/me/ai-configs', { json: input }),
    updateMyAiConfig: (id: string, input: AiConfigProfileInput) =>
      call<AiConfigProfileView>('PUT', `/api/me/ai-configs/${encodeURIComponent(id)}`, { json: input }),
    deleteMyAiConfig: (id: string) =>
      call<void>('DELETE', `/api/me/ai-configs/${encodeURIComponent(id)}`),
    enableMyAiConfig: (id: string) =>
      call<AiConfigProfileView>('POST', `/api/me/ai-configs/${encodeURIComponent(id)}/enable`, { json: {} }),
    disableMyAiConfig: (id: string) =>
      call<AiConfigProfileView>('POST', `/api/me/ai-configs/${encodeURIComponent(id)}/disable`, { json: {} }),
    testMyAiConfig: (input: AiConfigTestInput) =>
      call<AiConnectionTestView>('POST', '/api/me/ai-config/test', { json: input }),
    listMyAiModels: async (input: AiModelsInput) => {
      const raw = await call<{ models?: AiModelOption[] } | AiModelOption[]>(
        'POST',
        '/api/me/ai-models',
        { json: input },
      );
      return Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    },
    getAiCatalog: () => call<AiCatalogView>('GET', '/api/ai-catalog'),
    getChannels: async (planId: string) => {
      try {
        const raw = await call<unknown>('GET', `/api/plans/${encodeURIComponent(planId)}/ai-channels`);
        return normalizeChannels(raw);
      } catch {
        return fallbackChannels();
      }
    },
    getGenerationOptions: (planId: string) =>
      call<AiGenerationOptionsView>('GET', `/api/plans/${encodeURIComponent(planId)}/ai-options`),
    getActiveGeneration: (planId: string) =>
      call<{ job: AiGenerationJob | null }>('GET', `/api/plans/${encodeURIComponent(planId)}/ai-generations/active`).then(
        (r) => r.job ?? null,
      ),
    startGeneration: (planId: string, input: CreateAiGenerationInput) =>
      call<AiGenerationJob>('POST', `/api/plans/${encodeURIComponent(planId)}/ai-generations`, {
        json: input,
      }),
    getGeneration: (jobId: string) =>
      call<AiGenerationJob>('GET', `/api/ai-generations/${encodeURIComponent(jobId)}`),
    cancelGeneration: (jobId: string) =>
      call<AiGenerationJob>('POST', `/api/ai-generations/${encodeURIComponent(jobId)}/cancel`, {
        json: {},
      }),
  };

  const mcp: OnlineServices['mcp'] = {
    getMcpAccess: () => call<McpAccessView>('GET', '/api/me/mcp-access'),
    rotateMcpToken: () => call<McpAccessView>('POST', '/api/me/mcp-token', { json: {} }),
    revokeMcpToken: () => call<McpAccessView>('DELETE', '/api/me/mcp-token'),
    adminGetConfig: () => call<McpConfigView>('GET', '/api/admin/mcp-config'),
    adminSaveConfig: (input: McpConfigInput) =>
      call<McpConfigView>('PUT', '/api/admin/mcp-config', { json: input }),
  };

  const admin: OnlineServices['admin'] = {
    planDetail: (planId: string) =>
      call<unknown>('GET', `/api/admin/plans/${encodeURIComponent(planId)}`).then(mapPlanDetail),
    grantPlanBreakGlass: (
      planId: string,
      input: { reason: string; confirm: boolean; ttl_minutes?: number },
    ) =>
      call<OnlineAdminBreakGlassGrant>(
        'POST',
        `/api/admin/plans/${encodeURIComponent(planId)}/break-glass`,
        { json: input },
      ),
    planContent: (planId: string, grantId: string) =>
      call<OnlineAdminPlanContent>('GET', `/api/admin/plans/${encodeURIComponent(planId)}/content`, {
        query: { grant_id: grantId },
      }),
    revokePlanBreakGlass: (grantId: string) =>
      call<{ grant_id: string; plan_id: string; revoked: boolean; revoked_at: string | null }>(
        'DELETE',
        `/api/admin/break-glass/${encodeURIComponent(grantId)}`,
      ),
    listPlans: (query?: OnlineAdminQuery) =>
      call<unknown>('GET', '/api/admin/plans', { query }).then((raw) => mapPaged(raw, mapPlan)),
    listUsers: (query?: OnlineAdminQuery) =>
      call<unknown>('GET', '/api/admin/users', { query }).then((raw) => mapPaged(raw, mapUser)),
    listAuditLogs: (query?: OnlineAdminQuery) =>
      call<unknown>('GET', '/api/admin/audit-logs', { query }).then((raw) =>
        mapPaged(raw, mapAudit),
      ),
    banUser: (userId: string, reason: string, bannedUntil?: string) =>
      call<void>('POST', `/api/admin/users/${encodeURIComponent(userId)}/ban`, {
        json: bannedUntil ? { reason, banned_until: bannedUntil } : { reason },
      }),
    unbanUser: (userId: string) =>
      call<void>('POST', `/api/admin/users/${encodeURIComponent(userId)}/unban`),
    resetPassword: (userId: string) =>
      call<void>('POST', `/api/admin/users/${encodeURIComponent(userId)}/password-reset`, {
        json: {},
      }),
    grantSuperadmin: (userId: string, reason: string) =>
      call<void>('POST', `/api/admin/users/${encodeURIComponent(userId)}/grant-superadmin`, {
        json: { reason },
      }),
    revokeSuperadmin: (userId: string, reason: string) =>
      call<void>('POST', `/api/admin/users/${encodeURIComponent(userId)}/revoke-superadmin`, {
        json: { reason },
      }),
    getAiConfigs: () => call<PlatformAiConfigProfileView[]>('GET', '/api/admin/ai-configs'),
    createAiConfig: (input: PlatformAiConfigProfileInput) =>
      call<PlatformAiConfigProfileView>('POST', '/api/admin/ai-configs', { json: input }),
    updateAiConfig: (id: string, input: PlatformAiConfigProfileInput) =>
      call<PlatformAiConfigProfileView>('PUT', `/api/admin/ai-configs/${encodeURIComponent(id)}`, { json: input }),
    deleteAiConfig: (id: string) =>
      call<void>('DELETE', `/api/admin/ai-configs/${encodeURIComponent(id)}`),
    enableAiConfig: (id: string) =>
      call<PlatformAiConfigProfileView>('POST', `/api/admin/ai-configs/${encodeURIComponent(id)}/enable`, { json: {} }),
    disableAiConfig: (id: string) =>
      call<PlatformAiConfigProfileView>('POST', `/api/admin/ai-configs/${encodeURIComponent(id)}/disable`, { json: {} }),
    getAiSettings: () => call<PlatformAiSettingsView>('GET', '/api/admin/ai-settings'),
    saveAiSettings: (input: PlatformAiSettingsInput) =>
      call<PlatformAiSettingsView>('PUT', '/api/admin/ai-settings', { json: input }),
    testAiConfig: (input: AiConfigTestInput) =>
      call<AiConnectionTestView>('POST', '/api/admin/ai-config/test', { json: input }),
    listAiModels: async (input: AiModelsInput) => {
      const raw = await call<{ models?: AiModelOption[] } | AiModelOption[]>(
        'POST',
        '/api/admin/ai-models',
        { json: input },
      );
      return Array.isArray(raw) ? raw : Array.isArray(raw?.models) ? raw.models : [];
    },
    refreshAiCatalog: () => call<AiCatalogView>('POST', '/api/ai-catalog/refresh', { json: {} }),
    saveAiCatalogAutoRefresh: (input: AiCatalogAutoRefreshInput) =>
      call<AiCatalogView>('PUT', '/api/admin/ai-catalog/auto-refresh', { json: input }),
    getRegistrationPolicy: () =>
      call<OnlineRegistrationPolicyView>('GET', '/api/admin/registration-policy'),
    saveRegistrationPolicy: (input: { mode: OnlineRegistrationMode; email_verification_enabled: boolean }) =>
      call<OnlineRegistrationPolicyView>('PUT', '/api/admin/registration-policy', { json: input }),
    getMailConfig: () => call<OnlineMailConfigView>('GET', '/api/admin/mail-config'),
    saveMailConfig: (input: OnlineMailConfigInput) =>
      call<OnlineMailConfigView>('PUT', '/api/admin/mail-config', { json: input }),
    testMailConfig: (to: string) =>
      call<OnlineMailConfigView>('POST', '/api/admin/mail-config/test', { json: { to } }),
    listInviteLinks: (query: OnlineAdminPageQuery = {}) =>
      call<OnlinePagedResult<OnlineInviteLinkView>>('GET', '/api/admin/invite-links', {
        query: { page: query.page ?? 1, pageSize: query.pageSize ?? 20 },
      }),
    createInviteLink: (input: OnlineCreateInviteLinkInput) =>
      call<OnlineCreatedInviteLink>('POST', '/api/admin/invite-links', { json: input }),
    revokeInviteLink: (id: string) =>
      call<OnlineInviteLinkView>('POST', `/api/admin/invite-links/${encodeURIComponent(id)}/revoke`),
    listInviteLinkUsers: (id: string, query: OnlineAdminPageQuery = {}) =>
      call<OnlinePagedResult<OnlineInviteLinkUserView>>(
        'GET',
        `/api/admin/invite-links/${encodeURIComponent(id)}/users`,
        { query: { page: query.page ?? 1, pageSize: query.pageSize ?? 20 } },
      ),
  };

  const share: OnlineServices['share'] = {
    getPublicPlan: async (token: string) => {
      const headers: Record<string, string> = {};
      if (sharePassword) headers['x-share-password'] = sharePassword;
      const response = await transport.send({
        method: 'GET',
        path: `/api/public/plans/${encodeURIComponent(token)}`,
        auth: 'none',
        headers,
      });
      if (response.status === 404) return null;
      if (response.status < 200 || response.status >= 300) throw errorFromResponse(response);
      return response.json as OnlinePublicPlanDTO;
    },
    setSharePassword: (password: string | undefined) => {
      sharePassword = password;
    },
    listShareLinks: (planId: string) =>
      call<unknown>('GET', `/api/plans/${encodeURIComponent(planId)}/share-links`).then((raw) =>
        Array.isArray(raw) ? raw.map(mapShareLink) : [],
      ),
    createShareLink: (planId: string, options: OnlineCreateShareLinkOptions) => {
      const body = toShareBody(options);
      return call<unknown>('POST', `/api/plans/${encodeURIComponent(planId)}/share-links`, {
        json: body,
      }).then((raw): ShareLinkCreated => {
        const r = asRecord(raw);
        const created: ShareLinkCreated = {
          id: str(r['id']),
          plan_id: planId,
          token: str(r['token']),
          url: str(r['url']),
          include_budget: options.include_budget,
          show_members: options.show_members,
          include_notes: options.include_notes,
          has_password: Boolean(options.password),
          view_count: 0,
          revoked: false,
          created_at: new Date().toISOString(),
          created_by: '',
          mode: options.mode ?? 'latest',
          frozen_version_id: null,
          show_map: options.show_map ?? true,
        };
        if (typeof r['expires_at'] === 'string') created.expires_at = r['expires_at'];
        if (options.max_views !== undefined) created.max_views = options.max_views;
        return created;
      });
    },
    revokeShareLink: (planId: string, linkId: string) =>
      call<void>(
        'DELETE',
        `/api/plans/${encodeURIComponent(planId)}/share-links/${encodeURIComponent(linkId)}`,
      ),
  };

  const collaboration: OnlineCollaborationServices = {
    inviteMember: (planId: string, role: MemberRole) =>
      call<InvitationResult>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/members/invitations`,
        { json: { role: role === 'owner' ? 'participant' : role } },
      ),
    async previewInvitation(token: string): Promise<InvitationPreview> {
      const raw = await call<unknown>('GET', `/api/invitations/${encodeURIComponent(token)}/preview`)
        .catch((error: unknown) => {
          // 未注册的路由返回 404/NOT_FOUND；无效邀请返回 410/LINK_EXPIRED。
          if (error instanceof OnlineApiError && error.status === 404 && error.code === 'NOT_FOUND') {
            throw new OnlineApiError(
              404,
              '当前服务端不支持邀请预览，请联系管理员升级服务端',
              'INVITATION_PREVIEW_UNSUPPORTED',
            );
          }
          return rethrowInvitationTransportError(error);
        });
      const { plan_title, role } = asRecord(raw);
      if (typeof plan_title !== 'string' || (role !== 'admin' && role !== 'participant')) {
        throw new OnlineApiError(502, '邀请预览响应格式无效，请稍后重试');
      }
      return { plan_title, role };
    },
    acceptInvitation: (token: string) =>
      call<unknown>('POST', `/api/invitations/${encodeURIComponent(token)}/accept`)
        .catch(rethrowInvitationTransportError)
        .then(mapMember),
    updateMemberRole: (planId: string, memberId: string, role: MemberRole) =>
      call<void>(
        'PATCH',
        `/api/plans/${encodeURIComponent(planId)}/members/${encodeURIComponent(memberId)}`,
        { json: { role: role === 'owner' ? 'admin' : role } },
      ),
    removeMember: (planId: string, memberId: string, confirm?: boolean) =>
      call<void>(
        'DELETE',
        `/api/plans/${encodeURIComponent(planId)}/members/${encodeURIComponent(memberId)}`,
        confirm ? { query: { confirm: 'true' } } : {},
      ),
    transferOwnership: (planId: string, toMemberId: string) =>
      call<void>('POST', `/api/plans/${encodeURIComponent(planId)}/transfer-ownership`, {
        json: { to_member_id: toMemberId },
      }),
    leavePlan: (planId: string, confirm?: boolean) =>
      call<void>('POST', `/api/plans/${encodeURIComponent(planId)}/leave`, {
        json: confirm ? { confirm: true } : {},
      }),
    unlinkMember: (planId: string, memberId: string) =>
      call<void>(
        'POST',
        `/api/plans/${encodeURIComponent(planId)}/members/${encodeURIComponent(memberId)}/unlink`,
      ),
  };

  async function listMemberDirectory(planId: string): Promise<ReadonlyMap<string, boolean>> {
    const account = getSnapshot().session.user.id;
    const raw = await call<unknown>('GET', `/api/plans/${encodeURIComponent(planId)}/members`);
    const snapshot = getSnapshot();
    if (!snapshot.remoteActive || snapshot.session.user.id !== account || !Array.isArray(raw)) {
      throw new OnlineApiError(502, '未能确认当前计划成员的账号状态');
    }
    const directory = new Map<string, boolean>();
    for (const entry of raw) {
      const { id, plan_id, is_anonymous } = asRecord(entry);
      if (typeof id !== 'string' || !id || plan_id !== planId || typeof is_anonymous !== 'boolean' || directory.has(id)) {
        throw new OnlineApiError(502, '成员目录响应格式无效');
      }
      directory.set(id, is_anonymous);
    }
    return directory;
  }

  return { ai, admin, share, mcp, collaboration, listMemberDirectory };
}

/** 按在线态在远程实现与本地实现之间切换（共享域始终走本地）。 */
function switchable<T extends object>(remote: T, local: T, isRemoteActive: () => boolean): T {
  return new Proxy(remote, {
    get(target, property, receiver) {
      const source = isRemoteActive() ? target : local;
      const value = Reflect.get(source, property, receiver);
      return typeof value === 'function' ? value.bind(source) : value;
    },
  });
}

/**
 * 复合服务：共享领域使用本地实现；在线扩展按运行时在线态切换。
 *
 * @param local 本地完整 OnlineServices（在线扩展为本地占位实现）。
 * @param remote 远程扩展实现（基于 SyncTransport）。
 * @param isRemoteActive 运行时是否处于统一账号的在线激活态。
 */
export function composeOnlineServices(
  local: OnlineServices & Partial<Pick<LocalUiServices, 'listMembersWithDirectory'>>,
  remote: RemoteOnlineExtensionServices,
  isRemoteActive: () => boolean,
): OnlineServices {
  const share = switchable(remote.share, local.share, isRemoteActive);
  const sync = local.sync;
  const canOpenPlan = async (planId: string): Promise<boolean> => {
    const plan = await local.plans.getPlanRecord(planId);
    return Boolean(plan && !plan.deleted_at);
  };
  return {
    ...local,
    ai: switchable(remote.ai, local.ai, isRemoteActive),
    admin: switchable(remote.admin, local.admin, isRemoteActive),
    mcp: switchable(remote.mcp, local.mcp, isRemoteActive),
    share: {
      ...share,
      setSharePassword: (password: string | undefined) => {
        remote.share.setSharePassword(password);
        local.share.setSharePassword(password);
      },
    },
    members: {
      ...local.members,
      listMembers: (planId, options) =>
        options?.refreshAccountDirectory && isRemoteActive() && local.listMembersWithDirectory
          ? local.listMembersWithDirectory(planId, () =>
              isRemoteActive() ? remote.listMemberDirectory(planId) : Promise.resolve(undefined))
          : local.members.listMembers(planId),
      inviteMember: (planId: string, role: MemberRole) =>
        isRemoteActive()
          ? remote.collaboration.inviteMember(planId, role)
          : local.members.inviteMember(planId, role),
      previewInvitation: (token: string) =>
        isRemoteActive()
          ? remote.collaboration.previewInvitation(token)
          : local.members.previewInvitation(token),
      acceptInvitation: (token: string) =>
        isRemoteActive()
          ? remote.collaboration.acceptInvitation(token)
          : local.members.acceptInvitation(token),
      ...(sync ? {
        prepareInvitedPlan: async (planId: string): Promise<boolean> => {
          if (await canOpenPlan(planId)) return true;
          if (!isRemoteActive()) return false;
          // 首次共享发现失败不一定反映在 pass 的 failure 中，打开前以本地读模型为准。
          await sync.syncNow({ reason: 'manual' });
          return canOpenPlan(planId);
        },
      } : {}),
      updateMemberRole: (planId: string, memberId: string, role: MemberRole) =>
        isRemoteActive() && remote.collaboration.updateMemberRole
          ? remote.collaboration.updateMemberRole(planId, memberId, role)
          : local.members.updateMemberRole(planId, memberId, role),
      removeMember: (planId: string, memberId: string, confirm?: boolean) =>
        isRemoteActive() && remote.collaboration.removeMember
          ? remote.collaboration.removeMember(planId, memberId, confirm)
          : local.members.removeMember(planId, memberId, confirm),
      ...(remote.collaboration.transferOwnership
        ? {
            transferOwnership: (planId: string, toMemberId: string) =>
              isRemoteActive()
                ? remote.collaboration.transferOwnership!(planId, toMemberId)
                : Promise.reject(
                    new OnlineApiError(503, '当前离线或未连接同步服务器', 'REMOTE_UNAVAILABLE'),
                  ),
          }
        : {}),
      ...(remote.collaboration.leavePlan
        ? {
            leavePlan: (planId: string, confirm?: boolean) =>
              isRemoteActive()
                ? remote.collaboration.leavePlan!(planId, confirm)
                : Promise.reject(
                    new OnlineApiError(503, '当前离线或未连接同步服务器', 'REMOTE_UNAVAILABLE'),
                  ),
          }
        : {}),
      ...(remote.collaboration.unlinkMember
        ? {
            unlinkMember: (planId: string, memberId: string) =>
              isRemoteActive()
                ? remote.collaboration.unlinkMember!(planId, memberId)
                : Promise.reject(
                    new OnlineApiError(503, '当前离线或未连接同步服务器', 'REMOTE_UNAVAILABLE'),
                  ),
          }
        : {}),
    },
  };
}
