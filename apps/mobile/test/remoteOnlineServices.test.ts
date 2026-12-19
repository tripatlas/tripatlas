import { describe, expect, it, vi } from 'vitest';
import {
  type SyncTransport,
  type SyncTransportRequest,
  type SyncTransportResponse,
} from '@tripatlas/core';
import { OnlineApiError, type OnlineServices } from '@tripatlas/core/contracts';
import { createCapabilityProfile } from '@tripatlas/core';
import type { MobileOnlineSnapshot } from '../src/onlineRuntime.js';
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
  it('未进入统一账号在线态时抛出 503 且不发送请求', async () => {
    const { transport, calls } = createTransport(() => ({ status: 200, json: {} }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(false) });

    await expect(remote.ai.getMyAiConfig()).rejects.toMatchObject({
      status: 503,
      code: 'REMOTE_UNAVAILABLE',
    });
    expect(calls).toHaveLength(0);
  });

  it('激活后携带统一会话，并按服务端线协议映射 AI、MCP、管理与分享请求', async () => {
    const { transport, calls } = createTransport((request) => {
      if (request.path === '/api/me/ai-config' && request.method === 'GET') {
        return {
          status: 200,
          json: {
            configured: true,
            protocol: 'openai_chat',
            base_url: 'https://ai.example.com',
            model: 'demo-model',
            has_key: true,
            key_hint: '••••abcd',
            last_test: { ok: true, code: null, tested_at: null },
          },
        };
      }
      if (request.path === '/api/me/ai-models') {
        return { status: 200, json: { models: [{ id: 'demo-model', label: 'Demo' }] } };
      }
      if (request.path === '/api/plans/p1/ai-channels') {
        return { status: 200, json: { html: true } };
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

    const config = await remote.ai.getMyAiConfig();
    expect(config.model).toBe('demo-model');
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/me/ai-config',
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
      html: true,
      readonly_text: true,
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

  it('ai.txt 使用二进制响应解码，公开分享 404 归一为 null', async () => {
    const { transport } = createTransport((request) => {
      if (request.path === '/plan/p1/ai.txt') {
        return { status: 200, bytes: new TextEncoder().encode('行程提示文本') };
      }
      if (request.path === '/api/public/plans/missing') return { status: 404, json: {} };
      return { status: 500, json: { error: { code: 'BANG', message: '坏了' } } };
    });
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });
    await expect(remote.ai.getTxt('p1')).resolves.toBe('行程提示文本');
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
      ai: { getMyAiConfig: localAi },
      admin: { listPlans: vi.fn(async () => ({ items: [] })) },
      mcp: { getMcpAccess: vi.fn(async () => ({ enabled: false })) },
      share: { getPublicPlan: vi.fn(), setSharePassword: localShareSet },
      members: { inviteMember: localInvite },
    } as unknown as OnlineServices;
    const remote = {
      ai: { getMyAiConfig: remoteAi },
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

    void composed.ai.getMyAiConfig();
    expect(localAi).toHaveBeenCalledTimes(1);
    expect(remoteAi).not.toHaveBeenCalled();
    void composed.members.inviteMember('p1', 'participant');
    expect(localInvite).toHaveBeenCalledTimes(1);
    await expect(composed.members.transferOwnership?.('p1', 'm2')).rejects.toMatchObject({
      status: 503,
      code: 'REMOTE_UNAVAILABLE',
    });

    active = true;
    void composed.ai.getMyAiConfig();
    expect(remoteAi).toHaveBeenCalledTimes(1);
    void composed.members.inviteMember('p1', 'participant');
    expect(remoteInvite).toHaveBeenCalledTimes(1);
    await composed.members.transferOwnership?.('p1', 'm2');
    expect(remoteTransfer).toHaveBeenCalledWith('p1', 'm2');

    composed.share.setSharePassword('p');
    expect(remoteShareSet).toHaveBeenCalledWith('p');
    expect(localShareSet).toHaveBeenCalledWith('p');
  });

  it('非 2xx 响应解析服务端错误码与文案', async () => {
    const { transport } = createTransport(() => ({
      status: 403,
      json: { error: { code: 'PLAN_BOUND_COMMAND_ONLY', message: '已绑定计划仅允许经同步命令写入', details: { planId: 'p1' } } },
    }));
    const remote = createRemoteOnlineServices({ transport, getSnapshot: () => snapshot(true) });
    let caught: unknown;
    try {
      await remote.ai.getMyAiConfig();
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
