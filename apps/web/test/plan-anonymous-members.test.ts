/**
 * Web 匿名成员写路径：已绑定计划通过 member.add/update/remove 命令携带基线，
 * 不调用旧成员路由。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addAnonymousMember,
  removeAnonymousMember,
  updateAnonymousMember,
} from '../src/services/http/onlineApi';

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(): Recorded[] {
  const recorded: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      recorded.push({ method, path: parsed.pathname, body });
      if (method === 'GET' && parsed.pathname === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse({
          plan_id: 'plan-1',
          library_id: 'lib-1',
          epoch: 1,
          library_seq: 3,
          revision: 7,
          projection_etag: 'sha256:etag',
          tokens: {
            'member/mem-anon/profile': 'tok-profile',
            'member/mem-anon/role': 'tok-role',
            'member/mem-anon/lifecycle': 'tok-lifecycle',
          },
          registers: {},
        });
      }
      if (method === 'POST' && parsed.pathname === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: parsed.pathname } }, 404);
    }),
  );
  return recorded;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 匿名成员同步命令', () => {
  it('新增匿名成员发送 member.add，不调用旧成员路由且不伪造新实体令牌', async () => {
    const calls = installFetch();
    await addAnonymousMember('plan-1', { displayName: '匿名甲', role: 'participant', seq: 2 });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    const body = calls[1]!.body as Record<string, unknown>;
    expect(body['command']).toBe('member.add');
    expect(body['base_revision_id']).toBe('7');
    expect(body['payload']).toEqual({ display_name: '匿名甲', role: 'participant', seq: 2 });
    expect(body['base_tokens']).toBeUndefined();
  });

  it('修改匿名成员携带 profile/role 字段组令牌，移除携带 lifecycle 令牌', async () => {
    const calls = installFetch();
    await updateAnonymousMember('plan-1', 'mem-anon', { displayName: '匿名乙', role: 'admin', seq: 1 });
    await removeAnonymousMember('plan-1', 'mem-anon');

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    const update = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
      base_tokens: Record<string, string>;
    };
    expect(update.command).toBe('member.update');
    expect(update.base_revision_id).toBe('7');
    expect(update.payload).toEqual({
      member_id: 'mem-anon',
      display_name: '匿名乙',
      role: 'admin',
      seq: 1,
    });
    expect(update.base_tokens).toEqual({
      'member/mem-anon/profile': 'tok-profile',
      'member/mem-anon/role': 'tok-role',
    });

    const remove = calls[3]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(remove.command).toBe('member.remove');
    expect(remove.payload).toEqual({ member_id: 'mem-anon' });
    expect(remove.base_tokens).toEqual({ 'member/mem-anon/lifecycle': 'tok-lifecycle' });
  });

  it('没有任何可修改字段时直接拒绝，不发起请求', async () => {
    const calls = installFetch();
    await expect(updateAnonymousMember('plan-1', 'mem-anon', {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(calls).toEqual([]);
  });
});
