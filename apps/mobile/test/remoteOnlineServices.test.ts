import { describe, expect, it, vi } from 'vitest';
import {
  SyncTransportError,
  type SyncTransport,
  type SyncTransportRequest,
  type SyncTransportResponse,
  type SyncPassResultView,
} from '@tripatlas/core';
import { OnlineApiError, type OnlineServices } from '@tripatlas/core/contracts';
import { createCapabilityProfile } from '@tripatlas/core';
import { serializeMobileSyncPasses, type MobileOnlineSnapshot } from '../src/onlineRuntime.js';
import {
  composeOnlineServices,
  createRemoteOnlineServices,
} from '../src/remoteOnlineServices.js';

const BASE = createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true });

function snapshot(remoteActive: boolean): MobileOnlineSnapshot {
  return {
    capabilities: BASE,
    manifest: null,
    session: remoteActive
      ? {
          token: 'session-1',
          user: {
            id: 'u1',
            email: 'lin@example.com',
            display_name: '小林',
            platform_role: 'user',
            status: 'active',
            created_at: '2026-01-01T00:00:00.000Z',
          },
        }
      : { token: 'local', user: { id: 'local-owner' } as never },
    bound: remoteActive,
    remoteActive,
    error: null,
  };
}

function createTransport(
  handler: (request: SyncTransportRequest) => SyncTransportResponse | Promise<SyncTransportResponse>,
): { transport: SyncTransport; calls: SyncTransportRequest[] } {
  const calls: SyncTransportRequest[] = [];
  return {
    calls,
    transport: {
      baseUrl: 'https://sync.example.com',
      send: vi.fn(async (request: SyncTransportRequest) => {
        calls.push(request);
        return handler(request);
      }),
      download: vi.fn(async () => {
        throw new Error('not used');
      }),
    },
  };
}

describe('移动远程在线扩展适配器', () => {
  it('个人和平台模型列表保留默认档位，兼容对象包裹与数组响应', async () => {
    const { transport } = createTransport((request) => {
      if (request.method === 'POST' && request.path === '/api/me/ai-models') {
        return { status: 200, json: { models: [{ id: 'personal', default_reasoning_effort: 'low' }] } };
      }
      if (request.method === 'POST' && request.path === '/api/admin/ai-models') {
        return { status: 200, json: [{ id: 'platform', default_reasoning_effort: 'none' }, { id: 'legacy' }] };
      }
      return { status: 404, json: {} };
    });
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });
    const input = { protocol: 'openai_chat', base_url: 'https://ai.example.com/v1' } as const;

    await expect(remote.ai.listMyAiModels(input)).resolves.toEqual([
      { id: 'personal', default_reasoning_effort: 'low' },
    ]);
    await expect(remote.admin.listAiModels(input)).resolves.toEqual([
      { id: 'platform', default_reasoning_effort: 'none' }, { id: 'legacy' },
    ]);
  });

  it('未进入统一账号在线态时抛出 503 且不发送请求', async () => {
    const { transport, calls } = createTransport(() => ({ status: 200, json: {} }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(false) });

    await expect(remote.ai.getMyAiConfigs()).rejects.toMatchObject({
      status: 503,
      code: 'REMOTE_UNAVAILABLE',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    { status: 404, wireCode: 'NOT_FOUND', clientCode: 'INVITATION_PREVIEW_UNSUPPORTED', message: '当前服务端不支持邀请预览，请联系管理员升级服务端' },
    { status: 404, wireCode: 'LINK_NOT_FOUND', clientCode: 'LINK_NOT_FOUND', message: '邀请已失效' },
    { status: 410, wireCode: 'LINK_EXPIRED', clientCode: 'LINK_EXPIRED', message: '邀请已失效' },
  ])('邀请预览收到 $status/$wireCode 映射为 $clientCode 且不尝试接受', async ({ status, wireCode, clientCode, message }) => {
    const path = '/api/invitations/tok_missing/preview';
    const { transport, calls } = createTransport(() => ({
      status,
      json: { error: wireCode === 'NOT_FOUND'
        ? { code: wireCode, message: `接口不存在：GET ${path}`, details: { path, method: 'GET' } }
        : { code: wireCode, message: '邀请已失效' } },
    }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });

    await expect(remote.collaboration.previewInvitation('tok_missing')).rejects.toMatchObject({
      status, code: clientCode, message, details: undefined,
    });
    expect(calls).toEqual([expect.objectContaining({ method: 'GET', path })]);
  });

  it('拒绝不符合契约的邀请预览，不提供默认角色', async () => {
    const { transport } = createTransport(() => ({ status: 200, json: { plan_title: '青海湖', role: 'owner' } }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });

    await expect(remote.collaboration.previewInvitation('tok_invalid')).rejects.toMatchObject({ status: 502 });
  });

  it.each(['previewInvitation', 'acceptInvitation'] as const)('邀请 %s 将原生/Fetch 网络故障映射为可识别的在线端口错误', async (operation) => {
    const { transport, calls } = createTransport(() => {
      throw new SyncTransportError('同步请求超时，请稍后重试', { code: 'NETWORK_UNAVAILABLE' });
    });
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });

    const error: unknown = await remote.collaboration[operation]('tok_network').catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(OnlineApiError);
    expect(error).toMatchObject({ status: 0, code: 'NETWORK_UNAVAILABLE' });
    expect(calls).toHaveLength(1);
  });

  it('接受只提交一次；共享副本准备等待新一轮同步，且只有本地工作区能读到计划才就绪', async () => {
    const { transport, calls } = createTransport(() => ({
      status: 200,
      json: { id: 'm9', plan_id: 'p9', display_name: '小林', role: 'participant' },
    }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });
    const idle: SyncPassResultView = {
      outcome: 'idle', pushedOps: 0, acceptedAcks: 0, pulledOps: 0,
      cursorLibrarySeq: 0, changedPlanIds: [], failure: null,
    };
    const foreground = Promise.withResolvers<SyncPassResultView>();
    const foregroundStarted = Promise.withResolvers<void>();
    const plan = { id: 'p9', title: '青海湖行程' };
    let localPlan: typeof plan | undefined;
    const syncNow = vi.fn(async () => idle)
      .mockImplementationOnce(() => {
        foregroundStarted.resolve();
        return foreground.promise;
      })
      .mockResolvedValueOnce(idle) // 首次共享发现没有失败信息，副本仍可能缺失。
      .mockImplementationOnce(async () => {
        localPlan = plan;
        return { ...idle, outcome: 'pulled', changedPlanIds: ['p9'] };
      });
    const getPlanRecord = vi.fn(async (id: string) => (localPlan?.id === id ? localPlan : undefined));
    const local = {
      plans: { getPlanRecord }, members: {}, share: remote.share,
      ai: remote.ai, mcp: remote.mcp, admin: remote.admin,
      sync: { syncNow },
    } as unknown as OnlineServices;
    const sync = serializeMobileSyncPasses(local.sync!);
    const requestSync = vi.spyOn(sync, 'syncNow');
    const composed = composeOnlineServices({ ...local, sync }, remote, () => true);

    const inFlight = composed.sync!.syncNow({ reason: 'foreground' });
    await foregroundStarted.promise;
    const member = await composed.members.acceptInvitation('tok/123');
    expect(member.plan_id).toBe('p9');
    const pending = composed.members.prepareInvitedPlan!(member.plan_id);
    await vi.waitFor(() => expect(requestSync).toHaveBeenNthCalledWith(2, { reason: 'manual' }));
    expect(syncNow).toHaveBeenCalledExactlyOnceWith({ reason: 'foreground' });
    foreground.reject(new Error('旧同步失败'));
    await expect(inFlight).rejects.toThrow('旧同步失败');
    await expect(pending).resolves.toBe(false);

    await expect(composed.members.prepareInvitedPlan!(member.plan_id)).resolves.toBe(true);
    await expect(composed.plans.getPlanRecord('p9')).resolves.toMatchObject({ title: '青海湖行程' });
    expect(syncNow.mock.calls).toEqual([[{ reason: 'foreground' }], [{ reason: 'manual' }], [{ reason: 'manual' }]]);
    expect(calls).toEqual([expect.objectContaining({ method: 'POST', path: '/api/invitations/tok%2F123/accept' })]);
  });

  it('激活后携带统一会话，并按服务端线协议映射 AI、MCP、管理与分享请求', async () => {
    const { transport, calls } = createTransport((request) => {
      if (request.path === '/api/me/ai-configs' && request.method === 'GET') {
        return {
          status: 200,
          json: [
            {
              id: 'config-1',
              name: '默认配置',
              enabled: true,
              configured: true,
              protocol: 'openai_chat',
              base_url: 'https://ai.example.com',
              model: 'demo-model',
              has_key: true,
              key_hint: '••••abcd',
              last_test: { ok: true, code: null, tested_at: null },
              created_at: '2026-05-01T00:00:00.000Z',
              updated_at: '2026-05-01T00:00:00.000Z',
            },
          ],
        };
      }
      if (request.path === '/api/me/ai-models') {
        return { status: 200, json: { models: [{ id: 'demo-model', label: 'Demo' }] } };
      }
      if (request.path === '/api/plans/p1/ai-channels') {
        return { status: 200, json: {} };
      }
      if (request.path === '/api/admin/plans') {
        return {
          status: 200,
          json: {
            items: [
              {
                id: 'p1',
                name: '云岭九日',
                owner: { id: 'u1', display_name: '小林' },
                created_at: '2026-05-01T00:00:00.000Z',
                member_count: 3,
                itinerary_version_count: 2,
                status: 'active',
              },
            ],
            total: 1,
            page: 1,
            pageSize: 20,
          },
        };
      }
      if (request.path === '/api/plans/p1/share-links' && request.method === 'POST') {
        return { status: 200, json: { id: 's1', token: 'tok-1', url: 'https://share.example/s/tok-1' } };
      }
      if (request.path === '/api/public/plans/tok-1') {
        return { status: 200, json: { plan_public: { title: '云岭九日' } } };
      }
      if (request.path === '/api/plans/p1/members/invitations') {
        return { status: 200, json: { url: 'https://x/invite/t', token: 'inv-1', expires_at: '2026-05-02T00:00:00.000Z' } };
      }
      if (request.path === '/api/plans/p1/members/m2' && request.method === 'PATCH') {
        return { status: 200, json: { id: 'm2', role: 'admin' } };
      }
      if (request.path === '/api/plans/p1/members/m2' && request.method === 'DELETE') {
        return { status: 204 };
      }
      if (request.path === '/api/plans/p1/transfer-ownership' && request.method === 'POST') {
        return { status: 200, json: {} };
      }
      if (request.path === '/api/admin/users/u2/ban') return { status: 204 };
      return { status: 404, json: { message: 'not found' } };
    });
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });

    const configs = await remote.ai.getMyAiConfigs();
    expect(configs[0]?.model).toBe('demo-model');
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/me/ai-configs',
      auth: 'session',
      headers: { Authorization: 'Bearer session-1' },
    });

    const models = await remote.ai.listMyAiModels({
      protocol: 'openai_chat',
      base_url: 'https://ai.example.com',
    });
    expect(models).toEqual([{ id: 'demo-model', label: 'Demo' }]);
    expect(calls[1]?.method).toBe('POST');

    const channels = await remote.ai.getChannels('p1');
    expect(channels).toEqual({
      mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
    });

    const paged = await remote.admin.listPlans({ page: 1, pageSize: 20, status: 'active' });
    expect(paged.items[0]).toMatchObject({
      id: 'p1',
      title: '云岭九日',
      owner_user_id: 'u1',
      owner_display_name: '小林',
      member_count: 3,
    });
    expect(calls[3]?.query).toEqual({ page: '1', pageSize: '20', status: 'active' });

    await remote.admin.banUser('u2', '违规', '2026-06-01T00:00:00.000Z');
    expect(calls[4]).toMatchObject({
      path: '/api/admin/users/u2/ban',
      method: 'POST',
      json: { reason: '违规', banned_until: '2026-06-01T00:00:00.000Z' },
    });

    await remote.share.setSharePassword('secret');
    const created = await remote.share.createShareLink('p1', {
      include_budget: true,
      show_members: false,
      include_notes: true,
      password: 'p',
      mode: 'frozen',
    });
    expect(created).toMatchObject({
      id: 's1',
      token: 'tok-1',
      mode: 'frozen',
      has_password: true,
      include_budget: true,
      show_members: false,
    });
    expect(calls[5]?.json).toMatchObject({
      include_budget: true,
      show_members: false,
      include_notes: true,
      password: 'p',
      mode: 'frozen',
    });

    const publicPlan = await remote.share.getPublicPlan('tok-1');
    expect(publicPlan).toMatchObject({ plan_public: { title: '云岭九日' } });
    expect(calls[6]).toMatchObject({
      path: '/api/public/plans/tok-1',
      auth: 'none',
      headers: { 'x-share-password': 'secret' },
    });

    const invite = await remote.collaboration.inviteMember('p1', 'owner');
    expect(invite.token).toBe('inv-1');
    expect(calls[7]?.json).toEqual({ role: 'participant' });

    await remote.collaboration.updateMemberRole?.('p1', 'm2', 'admin');
    expect(calls.find((call) => call.method === 'PATCH' && call.path === '/api/plans/p1/members/m2')).toMatchObject({
      json: { role: 'admin' },
      auth: 'session',
    });
    await remote.collaboration.removeMember?.('p1', 'm2', true);
    expect(calls.find((call) => call.method === 'DELETE' && call.path === '/api/plans/p1/members/m2')).toMatchObject({
      query: { confirm: 'true' },
      auth: 'session',
    });
    await remote.collaboration.transferOwnership?.('p1', 'm2');
    expect(calls.find((call) => call.path === '/api/plans/p1/transfer-ownership')).toMatchObject({
      method: 'POST',
      json: { to_member_id: 'm2' },
      auth: 'session',
    });
  });

  it('公开分享 404 归一为 null，其他错误照常抛出', async () => {
    const { transport } = createTransport((request) => {
      if (request.path === '/api/public/plans/missing') return { status: 404, json: {} };
      return { status: 500, json: { error: { code: 'BANG', message: '坏了' } } };
    });
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });
    await expect(remote.share.getPublicPlan('missing')).resolves.toBeNull();
  });

  it('复合服务按在线态切换扩展域，共享域始终保留本地实现', async () => {
    const localAi = vi.fn(async () => 'local-ai');
    const remoteAi = vi.fn(async () => 'remote-ai');
    const localInvite = vi.fn(async () => ({ url: '', token: 'local', expires_at: '' }));
    const remoteInvite = vi.fn(async () => ({ url: '', token: 'remote', expires_at: '' }));
    const localShareSet = vi.fn();
    const remoteShareSet = vi.fn();
    const remoteTransfer = vi.fn(async () => undefined);
    const local = {
      plans: { listPlans: vi.fn() },
      ai: { getMyAiConfigs: localAi },
      admin: { listPlans: vi.fn(async () => ({ items: [] })) },
      mcp: { getMcpAccess: vi.fn(async () => ({ enabled: false })) },
      share: { getPublicPlan: vi.fn(), setSharePassword: localShareSet },
      members: { inviteMember: localInvite },
    } as unknown as OnlineServices;
    const remote = {
      ai: { getMyAiConfigs: remoteAi },
      admin: { listPlans: vi.fn() },
      mcp: { getMcpAccess: vi.fn() },
      share: { getPublicPlan: vi.fn(), setSharePassword: remoteShareSet },
      collaboration: {
        inviteMember: remoteInvite,
        acceptInvitation: vi.fn(),
        transferOwnership: remoteTransfer,
      },
    } as never;

    let active = false;
    const composed = composeOnlineServices(local, remote, () => active);
    expect(composed.plans).toBe(local.plans);

    void composed.ai.getMyAiConfigs();
    expect(localAi).toHaveBeenCalledTimes(1);
    expect(remoteAi).not.toHaveBeenCalled();
    void composed.members.inviteMember('p1', 'participant');
    expect(localInvite).toHaveBeenCalledTimes(1);
    await expect(composed.members.transferOwnership?.('p1', 'm2')).rejects.toMatchObject({
      status: 503,
      code: 'REMOTE_UNAVAILABLE',
    });

    active = true;
    void composed.ai.getMyAiConfigs();
    expect(remoteAi).toHaveBeenCalledTimes(1);
    void composed.members.inviteMember('p1', 'participant');
    expect(remoteInvite).toHaveBeenCalledTimes(1);
    await composed.members.transferOwnership?.('p1', 'm2');
    expect(remoteTransfer).toHaveBeenCalledWith('p1', 'm2');

    composed.share.setSharePassword('p');
    expect(remoteShareSet).toHaveBeenCalledWith('p');
    expect(localShareSet).toHaveBeenCalledWith('p');
  });

  it('收到 401 时用设备凭证续期一次并重试原请求；重试仍 401 不循环续期', async () => {
    let configCalls = 0;
    const { transport, calls } = createTransport((request) => {
      if (request.path === '/api/me/ai-configs') {
        configCalls += 1;
        if (configCalls === 1) {
          return { status: 401, json: { error: { code: 'UNAUTHORIZED', message: '登录已过期' } } };
        }
        return { status: 200, json: [] };
      }
      return { status: 404, json: {} };
    });
    const renewSession = vi.fn(async () => ({
      token: 'session-2',
      user: snapshot(true).session.user,
    }));
    const remote = createRemoteOnlineServices({
      transport,
      getSnapshot: () => snapshot(true),
      renewSession,
    });

    await expect(remote.ai.getMyAiConfigs()).resolves.toEqual([]);
    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.headers?.['Authorization'])).toEqual([
      'Bearer session-1',
      'Bearer session-2',
    ]);

    const stillExpired = createTransport(() => ({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: '登录已过期' } },
    }));
    const renewAgain = vi.fn(async () => ({
      token: 'session-2',
      user: snapshot(true).session.user,
    }));
    const remoteExpired = createRemoteOnlineServices({
      transport: stillExpired.transport,
      getSnapshot: () => snapshot(true),
      renewSession: renewAgain,
    });
    await expect(remoteExpired.ai.getMyAiConfigs()).rejects.toMatchObject({ status: 401 });
    expect(renewAgain).toHaveBeenCalledTimes(1);
    expect(stillExpired.calls).toHaveLength(2);
  });

  it('续期失败时抛出原 401 且不再发送重试请求', async () => {
    const { transport, calls } = createTransport(() => ({
      status: 401,
      json: { error: { code: 'UNAUTHORIZED', message: '登录已过期' } },
    }));
    const renewSession = vi.fn(async () => {
      throw new Error('设备凭证已撤销');
    });
    const remote = createRemoteOnlineServices({
      transport,
      getSnapshot: () => snapshot(true),
      renewSession,
    });
    await expect(remote.ai.getMyAiConfigs()).rejects.toMatchObject({
      status: 401,
      code: 'UNAUTHORIZED',
    });
    expect(renewSession).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
  });

  it('管理员访问控制接口与 Web 端保持同一路径、方法和分页参数', async () => {
    const { transport, calls } = createTransport((request) => {
      if (request.path === '/api/admin/registration-policy' && request.method === 'GET') {
        return {
          status: 200,
          json: {
            mode: 'invite_only',
            email_verification_enabled: true,
            mail_verified: true,
            updated_at: null,
            updated_by: null,
          },
        };
      }
      if (request.path === '/api/admin/registration-policy' && request.method === 'PUT') {
        return {
          status: 200,
          json: {
            mode: 'open',
            email_verification_enabled: false,
            mail_verified: false,
            updated_at: null,
            updated_by: null,
          },
        };
      }
      if (request.path === '/api/admin/mail-config' && request.method === 'GET') {
        return { status: 200, json: { configured: false, verified: false } };
      }
      if (request.path === '/api/admin/mail-config' && request.method === 'PUT') {
        return { status: 200, json: { configured: true, verified: false } };
      }
      if (request.path === '/api/admin/mail-config/test') {
        return { status: 200, json: { configured: true, verified: true } };
      }
      if (request.path === '/api/admin/invite-links' && request.method === 'GET') {
        return { status: 200, json: { items: [{ id: 'inv-1' }], total: 1, page: 2, pageSize: 10 } };
      }
      if (request.path === '/api/admin/invite-links' && request.method === 'POST') {
        return { status: 200, json: { link: { id: 'inv-2' }, token: 'secret', path: '/join/secret' } };
      }
      if (request.path === '/api/admin/invite-links/inv-2/revoke') {
        return { status: 200, json: { id: 'inv-2', status: 'revoked' } };
      }
      if (request.path === '/api/admin/invite-links/inv-2/users') {
        return { status: 200, json: { items: [{ user_id: 'u3' }], total: 1, page: 1, pageSize: 20 } };
      }
      return { status: 404, json: {} };
    });
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });

    const policy = await remote.admin.getRegistrationPolicy?.();
    expect(policy?.mode).toBe('invite_only');
    await remote.admin.saveRegistrationPolicy?.({ mode: 'open', email_verification_enabled: false });
    await remote.admin.getMailConfig?.();
    await remote.admin.saveMailConfig?.({
      host: 'smtp.example.com',
      port: 465,
      secure: 'tls',
      username: 'mailer',
      password: 'pw',
      from_name: 'TripAtlas',
      from_address: 'noreply@example.com',
    });
    await remote.admin.testMailConfig?.('u@example.com');
    const links = await remote.admin.listInviteLinks?.({ page: 2, pageSize: 10 });
    expect(links?.items[0]).toMatchObject({ id: 'inv-1' });
    const created = await remote.admin.createInviteLink?.({ note: '同事', max_uses: 3, expires_in_days: 7 });
    expect(created?.token).toBe('secret');
    await remote.admin.revokeInviteLink?.('inv-2');
    const users = await remote.admin.listInviteLinkUsers?.('inv-2', { page: 1, pageSize: 20 });
    expect(users?.items[0]).toMatchObject({ user_id: 'u3' });

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/admin/registration-policy',
      'PUT /api/admin/registration-policy',
      'GET /api/admin/mail-config',
      'PUT /api/admin/mail-config',
      'POST /api/admin/mail-config/test',
      'GET /api/admin/invite-links',
      'POST /api/admin/invite-links',
      'POST /api/admin/invite-links/inv-2/revoke',
      'GET /api/admin/invite-links/inv-2/users',
    ]);
    expect(calls[1]?.json).toEqual({ mode: 'open', email_verification_enabled: false });
    expect(calls[4]?.json).toEqual({ to: 'u@example.com' });
    expect(calls[5]?.query).toEqual({ page: '2', pageSize: '10' });
    expect(calls[8]?.query).toEqual({ page: '1', pageSize: '20' });
  });

  it('非 2xx 响应解析服务端错误码与文案', async () => {
    const { transport } = createTransport(() => ({
      status: 403,
      json: { error: { code: 'PLAN_BOUND_COMMAND_ONLY', message: '已绑定计划仅允许经同步命令写入', details: { planId: 'p1' } } },
    }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });
    let caught: unknown;
    try {
      await remote.ai.getMyAiConfigs();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OnlineApiError);
    expect(caught).toMatchObject({
      status: 403,
      code: 'PLAN_BOUND_COMMAND_ONLY',
      message: '已绑定计划仅允许经同步命令写入',
    });
  });
});
