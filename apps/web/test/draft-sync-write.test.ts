/**
 * Web 草稿采纳写路径：已绑定计划带基线与 expected_active_version_id 走 draft.adopt 命令；
 * 未绑定计划走旧采纳路由，并发绑定时回落命令层。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/services/http/client';
import { adoptDraft, applyDraft, restoreArchive } from '../src/services/http/onlineApi';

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

const draftWire = {
  id: 'draft-1',
  plan_id: 'p1',
  title: '草稿',
  base_version_id: null,
  base_version_no: 0,
  status: 'pending',
  source_channel: 'ai_mcp',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-02-01T00:00:00Z',
  expired: false,
  adopted_version_id: null,
  issues_count: 0,
  payload: { days: [] },
  issues: [],
  reply: null,
  created_by: 'u1',
  conflict: null,
  diff: null,
  conflict_diff: null,
};

const baseline = {
  plan_id: 'p1',
  library_id: 'lib-1',
  epoch: 1,
  library_seq: 3,
  revision: 7,
  projection_etag: 'sha256:etag',
  tokens: { 'plan/activeVersionId': 'tok-active', 'plan/dates': 'tok-dates' },
  registers: {},
};

const versionWire = {
  id: 'v-new',
  version_no: 1,
  source: 'ai',
  created_at: '2026-01-02T00:00:00Z',
  is_active: true,
  data: { days: [] },
  phases: [],
};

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

function notBound(): Response {
  return jsonResponse(
    { error: { code: 'CONFLICT', message: '计划尚未绑定', details: { reason: 'plan_not_bound' } } },
    409,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 草稿采纳命令写路径', () => {
  it('已绑定计划直接读取基线与当前生效版本，提交 draft.adopt，不调用旧采纳路由', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary') {
        return jsonResponse({
          versions: [],
          active: {
            id: 'v-active',
            version_no: 2,
            source: 'manual',
            created_at: '2026-01-01T00:00:00Z',
            is_active: true,
          },
          data: {},
          phases: [],
        });
      }
      if (method === 'POST' && path === '/api/plans/p1/sync-commands') {
        return jsonResponse({
          draft_id: 'draft-1',
          version_id: 'v-new',
          active_version_id: 'v-new',
          status: 'adopted',
          idempotent: false,
        });
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary/versions/v-new') {
        return jsonResponse(versionWire);
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const adopted = await adoptDraft('draft-1');

    expect(adopted.version.id).toBe('v-new');
    expect(adopted.draft.id).toBe('draft-1');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/drafts/draft-1',
      'GET /api/plans/p1/sync-commands/baseline',
      'GET /api/plans/p1/itinerary',
      'POST /api/plans/p1/sync-commands',
      'GET /api/plans/p1/itinerary/versions/v-new',
      'GET /api/drafts/draft-1',
    ]);
    expect(calls.some((call) => call.path === '/api/drafts/draft-1/adopt')).toBe(false);
    const command = calls[3]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
      base_tokens: Record<string, string>;
      idempotency_key?: string;
    };
    expect(command.command).toBe('draft.adopt');
    expect(command.base_revision_id).toBe('7');
    expect(command.base_tokens).toEqual({ 'plan/activeVersionId': 'tok-active', 'plan/dates': 'tok-dates' });
    expect(typeof command.idempotency_key).toBe('string');
    expect(command.payload).toEqual({
      draft_id: 'draft-1',
      expected_active_version_id: 'v-active',
    });
  });

  it('未绑定计划只走旧采纳路由，不提交同步命令', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return notBound();
      }
      if (method === 'POST' && path === '/api/drafts/draft-1/adopt') {
        return jsonResponse({ draft: { ...draftWire, status: 'adopted' }, version: versionWire }, 201);
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const adopted = await adoptDraft('draft-1');

    expect(adopted.version.id).toBe('v-new');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/drafts/draft-1',
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/drafts/draft-1/adopt',
    ]);
  });

  it('读取基线时尚未绑定、旧路由提交时并发绑定的，重新取基线后改走 draft.adopt', async () => {
    let baselineCalls = 0;
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        baselineCalls += 1;
        if (baselineCalls === 1) return notBound();
        return jsonResponse({ ...baseline, revision: 8 });
      }
      if (method === 'POST' && path === '/api/drafts/draft-1/adopt') {
        return jsonResponse(
          { error: { code: 'PLAN_BOUND_COMMAND_ONLY', message: '计划已绑定，请通过同步命令写入' } },
          403,
        );
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary') {
        return jsonResponse({
          versions: [],
          active: null,
          data: {},
          phases: [],
        });
      }
      if (method === 'POST' && path === '/api/plans/p1/sync-commands') {
        return jsonResponse({
          draft_id: 'draft-1',
          version_id: 'v-new',
          active_version_id: 'v-new',
          status: 'adopted',
          idempotent: false,
        });
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary/versions/v-new') {
        return jsonResponse(versionWire);
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const adopted = await adoptDraft('draft-1');

    expect(adopted.version.id).toBe('v-new');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/drafts/draft-1',
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/drafts/draft-1/adopt',
      'GET /api/plans/p1/sync-commands/baseline',
      'GET /api/plans/p1/itinerary',
      'POST /api/plans/p1/sync-commands',
      'GET /api/plans/p1/itinerary/versions/v-new',
      'GET /api/drafts/draft-1',
    ]);
    const command = calls[5]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
    };
    expect(command.command).toBe('draft.adopt');
    expect(command.base_revision_id).toBe('8');
    expect(command.payload).toEqual({
      draft_id: 'draft-1',
      expected_active_version_id: null,
    });
  });

  it('命令返回 409 冲突时透传错误，不回落旧采纳路由', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary') {
        return jsonResponse({
          versions: [],
          active: {
            id: 'v-active',
            version_no: 2,
            source: 'manual',
            created_at: '2026-01-01T00:00:00Z',
            is_active: true,
          },
          data: {},
          phases: [],
        });
      }
      if (method === 'POST' && path === '/api/plans/p1/sync-commands') {
        return jsonResponse(
          {
            error: {
              code: 'CONFLICT',
              message: '当前生效行程版本已变化，请刷新后重试',
              details: { reason: 'active_version_mismatch', command: 'draft.adopt' },
            },
          },
          409,
        );
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    await expect(adoptDraft('draft-1')).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: '当前生效行程版本已变化，请刷新后重试',
    });
    expect(calls.some((call) => call.path === '/api/drafts/draft-1/adopt')).toBe(false);
  });

  it('已绑定计划采纳成功也校验命令响应中的 version_id', async () => {
    installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary') {
        return jsonResponse({ versions: [], active: null, data: {}, phases: [] });
      }
      if (method === 'POST' && path === '/api/plans/p1/sync-commands') {
        return jsonResponse({ status: 'adopted' });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    await expect(adoptDraft('draft-1')).rejects.toBeInstanceOf(ApiError);
    await expect(adoptDraft('draft-1')).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_RESPONSE',
    });
  });
});

describe('Web 草稿应用与存档恢复命令写路径', () => {
  it('已绑定计划应用草稿提交 draft.adopt（mode=apply）并携带覆盖与冲突选择，不调用旧 apply 路由', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary') {
        return jsonResponse({
          versions: [],
          active: {
            id: 'v-active',
            version_no: 2,
            source: 'manual',
            created_at: '2026-01-01T00:00:00Z',
            is_active: true,
          },
        });
      }
      if (method === 'POST' && path === '/api/plans/p1/sync-commands') {
        return jsonResponse({
          plan_id: 'p1',
          version_id: 'v-new',
          active_version_id: 'v-new',
          auto_archive_id: 'arch-auto-1',
          status: 'adopted',
          idempotent: false,
        });
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary/versions/v-new') {
        return jsonResponse(versionWire);
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const applied = await applyDraft('draft-1', {
      overwrite: true,
      resolutions: { 'days.0.steps.0.do': 'draft' },
    });

    expect(applied.version.id).toBe('v-new');
    expect(applied.auto_archive_id).toBe('arch-auto-1');
    expect(calls.some((call) => call.path === '/api/drafts/draft-1/apply')).toBe(false);
    const command = calls.find((call) => call.method === 'POST')!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(command.command).toBe('draft.adopt');
    expect(command.base_tokens).toEqual({ 'plan/activeVersionId': 'tok-active', 'plan/dates': 'tok-dates' });
    expect(command.payload).toEqual({
      draft_id: 'draft-1',
      mode: 'apply',
      expected_active_version_id: 'v-active',
      overwrite: true,
      resolutions: { 'days.0.steps.0.do': 'draft' },
    });
  });

  it('未绑定计划应用草稿仍走旧 apply 路由', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/drafts/draft-1') {
        return jsonResponse(draftWire);
      }
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return notBound();
      }
      if (method === 'POST' && path === '/api/drafts/draft-1/apply') {
        return jsonResponse({
          draft: { ...draftWire, status: 'adopted', adopted_version_id: 'v-new' },
          version: versionWire,
          auto_archive_id: null,
          conflicts: [],
          identical_to_current: false,
        });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const applied = await applyDraft('draft-1', { overwrite: true });

    expect(applied.version.id).toBe('v-new');
    expect(applied.auto_archive_id).toBeNull();
    expect(calls.some((call) => call.path === '/api/plans/p1/sync-commands')).toBe(false);
    const applyCall = calls.find((call) => call.path === '/api/drafts/draft-1/apply');
    expect(applyCall?.body).toEqual({ overwrite: true });
  });

  it('已绑定计划恢复存档提交 archive.restore 命令并返回版本与自动存档 id', async () => {
    const calls = installFetch((method, path) => {
      if (method === 'GET' && path === '/api/plans/p1/sync-commands/baseline') {
        return jsonResponse(baseline);
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary') {
        return jsonResponse({
          versions: [],
          active: {
            id: 'v-active',
            version_no: 2,
            source: 'manual',
            created_at: '2026-01-01T00:00:00Z',
            is_active: true,
          },
        });
      }
      if (method === 'POST' && path === '/api/plans/p1/sync-commands') {
        return jsonResponse({
          plan_id: 'p1',
          version_id: 'v-restored',
          auto_archive_id: 'arch-before-restore',
        });
      }
      if (method === 'GET' && path === '/api/plans/p1/itinerary/versions/v-restored') {
        return jsonResponse({ ...versionWire, id: 'v-restored' });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: path } }, 404);
    });

    const restored = await restoreArchive('p1', 'arc-1');

    expect(restored.version.id).toBe('v-restored');
    expect(restored.auto_archive_id).toBe('arch-before-restore');
    expect(calls.some((call) => call.path.includes('/itinerary/archives/'))).toBe(false);
    const command = calls.find((call) => call.method === 'POST')!.body as {
      command: string;
      payload: Record<string, unknown>;
    };
    expect(command.command).toBe('archive.restore');
    expect(command.payload).toEqual({
      archive_id: 'arc-1',
      expected_active_version_id: 'v-active',
    });
  });
});
