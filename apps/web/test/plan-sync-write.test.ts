/**
 * Web 计划资料与回收站写路径：已绑定计划直接带基线走命令层，禁止 GET 合并读改写。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/services/http/client';
import {
  deletePlan,
  restorePlan,
  toPlanUpdateCommandPayload,
  updatePlan,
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

function installFetch(
  handler: (method: string, path: string, body: unknown) => Response | Promise<Response>,
): Recorded[] {
  const recorded: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      recorded.push({ method, path: parsed.pathname, body });
      return handler(method, parsed.pathname, body);
    }),
  );
  return recorded;
}

const baseline = {
  plan_id: 'plan-1',
  library_id: 'lib-1',
  epoch: 1,
  library_seq: 3,
  revision: 7,
  projection_etag: 'sha256:etag',
  tokens: {
    'plan/title': 'tok-title',
    'plan/notes': 'tok-notes',
    'plan/lifecycle': 'tok-lifecycle',
  },
  registers: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 计划资料与回收站命令基线', () => {
  it('已绑定资料修改直接读取基线并提交完整字段组，不调用旧 PATCH 或 GET 计划详情', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    await updatePlan('plan-1', {
      title: '新标题',
      origin: '上海',
      destinations: ['杭州'],
      date_from: '2026-05-01',
      date_to: '',
      travelers: 3,
      budget_min: 1200,
      budget_max: undefined,
      preferences: ['美食'],
      accommodation_standard: '',
      member_roles: ['司机'],
      notes: '新备注',
    });

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    const command = calls[1]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
      base_tokens: Record<string, string>;
    };
    expect(command.command).toBe('plan.update');
    expect(command.base_revision_id).toBe('7');
    expect(command.base_tokens).toEqual({
      'plan/title': 'tok-title',
      'plan/origin': 'absent',
      'plan/destinations': 'absent',
      'plan/dates': 'absent',
      'plan/travelers': 'absent',
      'plan/budget': 'absent',
      'plan/preferences': 'absent',
      'plan/accommodationStandard': 'absent',
      'plan/memberRoles': 'absent',
      'plan/notes': 'tok-notes',
    });
    expect(command.payload).toEqual({
      title: '新标题',
      origin: '上海',
      destinations: ['杭州'],
      dates: { start_date: '2026-05-01', end_date: null },
      travelers: 3,
      budget_low_cents: 120000,
      budget_high_cents: null,
      preferences: { tags: ['美食'] },
      accommodation_standard: null,
      member_roles: ['司机'],
      notes: '新备注',
    });
  });

  it('未绑定计划走旧 PATCH 且不读取计划详情；并发绑定时重新取基线改走命令', async () => {
    let baselineCalls = 0;
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        baselineCalls += 1;
        if (baselineCalls === 1) {
          return jsonResponse(
            { error: { code: 'CONFLICT', message: '计划尚未绑定', details: { reason: 'plan_not_bound' } } },
            409,
          );
        }
        return jsonResponse({ ...baseline, revision: 8, tokens: {} });
      }
      if (method === 'PATCH' && path === '/api/plans/plan-1') {
        return jsonResponse({ ok: true });
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    await updatePlan('plan-1', { title: '未绑定改名' });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'PATCH /api/plans/plan-1',
    ]);
    expect(calls[1]!.body).toEqual({ name: '未绑定改名' });

    calls.length = 0;
    const raceCalls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        baselineCalls += 1;
        if (baselineCalls === 2) {
          return jsonResponse(
            { error: { code: 'CONFLICT', message: '计划尚未绑定', details: { reason: 'plan_not_bound' } } },
            409,
          );
        }
        return jsonResponse({ ...baseline, revision: 9, tokens: { 'plan/title': 'tok-new' } });
      }
      if (method === 'PATCH' && path === '/api/plans/plan-1') {
        return jsonResponse(
          { error: { code: 'PLAN_BOUND_COMMAND_ONLY', message: '已绑定计划必须走命令层' } },
          409,
        );
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });
    await updatePlan('plan-1', { title: '并发绑定改名' });
    expect(raceCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'PATCH /api/plans/plan-1',
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    const command = raceCalls[3]!.body as {
      base_revision_id: string;
      base_tokens: Record<string, string>;
    };
    expect(command.base_revision_id).toBe('9');
    expect(command.base_tokens).toEqual({ 'plan/title': 'tok-new' });
  });

  it('已绑定删除与恢复直接带生命周期令牌，不调用旧删除/恢复路由', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    await deletePlan('plan-1');
    await restorePlan('plan-1');

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
    expect(calls[1]!.body).toMatchObject({
      command: 'plan.delete',
      payload: {},
      base_revision_id: '7',
      base_tokens: { 'plan/lifecycle': 'tok-lifecycle' },
    });
    expect(calls[3]!.body).toMatchObject({
      command: 'plan.restore',
      payload: {},
      base_revision_id: '7',
      base_tokens: { 'plan/lifecycle': 'tok-lifecycle' },
    });
  });

  it('基线或命令失败保留业务错误详情，不静默回落到旧路由', async () => {
    const baselineCalls = installFetch(() =>
      jsonResponse({ error: { code: 'FORBIDDEN', message: '无权操作', details: { reason: 'not_owner' } } }, 403),
    );
    const baselineError = await updatePlan('plan-1', { title: 'x' }).catch((cause: unknown) => cause);
    expect(baselineError).toBeInstanceOf(ApiError);
    expect(baselineError).toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
      details: { reason: 'not_owner' },
    });
    expect(baselineCalls).toHaveLength(1);

    const commandCalls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/plan-1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'POST' && path === '/api/plans/plan-1/sync-commands') {
        return jsonResponse(
          {
            error: {
              code: 'CONFLICT',
              message: '基线已变化',
              details: { reason: 'baseline_token_mismatch', register: 'plan/title' },
            },
          },
          409,
        );
      }
      return jsonResponse({ error: { code: 'UNEXPECTED', message: path } }, 500);
    });
    const commandError = await updatePlan('plan-1', { title: 'x' }).catch((cause: unknown) => cause);
    expect(commandError).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      details: { reason: 'baseline_token_mismatch', register: 'plan/title' },
    });
    expect(commandCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/plan-1/sync-commands/baseline',
      'POST /api/plans/plan-1/sync-commands',
    ]);
  });

  it('日期与预算字段组缺少成对字段时拒绝而不做隐式覆盖', () => {
    expect(() => toPlanUpdateCommandPayload({ date_from: '2026-05-01' })).toThrow('date_from 与 date_to');
    expect(() => toPlanUpdateCommandPayload({ budget_min: 100 })).toThrow('budget_min 与 budget_max');
  });
});
