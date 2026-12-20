/**
 * Web 行程版本与阶段写路径：已绑定计划直接带基线走 version.* 命令，不调用旧写路由。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activateItineraryVersion,
  deleteItineraryVersion,
  restoreItineraryVersion,
  saveItineraryPhases,
  saveItineraryVersion,
} from '../src/services/http/onlineApi';
import type { ItineraryVersionDetail } from '@tripatlas/ui/online';
import { buildEditTripV1 } from './support/editHarness';

const TRIP_V1 = buildEditTripV1();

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

const BASELINE_TOKENS: Record<string, string> = {
  'plan/activeVersionId': 'tok-active',
  'itin/v-active/content': 'tok-content',
  'itin/v-active/lifecycle': 'tok-active-life',
  'itin/v-old/lifecycle': 'tok-old-life',
};

function installFetch(options: { bound?: boolean } = {}): Recorded[] {
  const bound = options.bound ?? true;
  const recorded: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      recorded.push({ method, path: parsed.pathname, body });
      if (method === 'GET' && parsed.pathname === '/api/plans/p1/sync-commands/baseline') {
        if (!bound) {
          return jsonResponse(
            { error: { code: 'CONFLICT', message: '未绑定', details: { reason: 'plan_not_bound' } } },
            409,
          );
        }
        return jsonResponse({
          plan_id: 'p1',
          library_id: 'lib-1',
          epoch: 1,
          library_seq: 3,
          revision: 7,
          projection_etag: 'sha256:etag',
          tokens: BASELINE_TOKENS,
          registers: {},
        });
      }
      if (method === 'GET' && parsed.pathname === '/api/plans/p1/itinerary') {
        return jsonResponse({
          versions: [],
          active: bound
            ? { id: 'v-active', version_no: 2, source: 'manual', created_at: '2026-01-01T00:00:00Z', is_active: true }
            : null,
          data: {},
          phases: [],
        });
      }
      if (method === 'POST' && parsed.pathname === '/api/plans/p1/sync-commands') {
        return jsonResponse({ version_id: 'v-new', active_version_id: 'v-new' });
      }
      if (method === 'GET' && parsed.pathname === '/api/plans/p1/itinerary/versions/v-new') {
        return jsonResponse({
          id: 'v-new',
          version_no: 3,
          source: 'manual',
          created_at: '2026-01-02T00:00:00Z',
          is_active: true,
          trip: TRIP_V1,
          data: { days: [] },
          phases: [],
        });
      }
      if (method === 'POST' && parsed.pathname === '/api/plans/p1/itinerary/versions') {
        return jsonResponse({
          id: 'v-legacy',
          version_no: 3,
          source: 'manual',
          created_at: '2026-01-02T00:00:00Z',
          is_active: true,
          trip: TRIP_V1,
          data: { days: [] },
          phases: [],
        });
      }
      if (method === 'DELETE' && parsed.pathname === '/api/plans/p1/itinerary/versions/v-old') {
        return new Response(null, { status: 204 });
      }
      if (method === 'PUT' && parsed.pathname === '/api/plans/p1/phases') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: parsed.pathname } }, 404);
    }),
  );
  return recorded;
}

const from: ItineraryVersionDetail = {
  id: 'v-old',
  version_no: 1,
  source: 'manual',
  created_at: '2026-01-01T00:00:00Z',
  is_active: false,
  trip: TRIP_V1,
  data: { days: [] } as unknown as ItineraryVersionDetail['data'],
  phases: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Web 行程版本同步命令写路径', () => {
  it('保存版本携带 expected_active_version_id 与基线，不调用旧 POST', async () => {
    const calls = installFetch();
    const detail = await saveItineraryVersion({
      planId: 'p1',
      trip: TRIP_V1,
      source: 'manual',
      note: '手改',
    });
    expect(detail.id).toBe('v-new');
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'GET /api/plans/p1/itinerary',
      'POST /api/plans/p1/sync-commands',
      'GET /api/plans/p1/itinerary/versions/v-new',
    ]);
    const command = calls[2]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
      base_tokens: Record<string, string>;
    };
    expect(command.command).toBe('version.create');
    expect(command.base_revision_id).toBe('7');
    expect(command.base_tokens).toEqual({ 'plan/activeVersionId': 'tok-active' });
    expect(command.payload).toMatchObject({
      source: 'manual',
      note: '手改',
      expected_active_version_id: 'v-active',
    });
  });

  it('回退版本携带 base_version_id，未绑定计划仍走旧写路由', async () => {
    const calls = installFetch();
    await restoreItineraryVersion('p1', from);
    const command = calls[2]!.body as { command: string; payload: Record<string, unknown> };
    expect(command.command).toBe('version.create');
    expect(command.payload['base_version_id']).toBe('v-old');
    expect(command.payload['source']).toBe('restore');
    // 回退提交的是基准版本完整的 Trip v1 作者态（不是编译后的只读视图）。
    expect(command.payload['payload']).toEqual(TRIP_V1);

    const legacyCalls = installFetch({ bound: false });
    const legacy = await saveItineraryVersion({
      planId: 'p1',
      trip: TRIP_V1,
      source: 'manual',
    });
    expect(legacy.id).toBe('v-legacy');
    expect(legacyCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'POST /api/plans/p1/itinerary/versions',
    ]);
  });

  it('阶段更新走 version.set_phases 派生版本并携带 base_version_id', async () => {
    const calls = installFetch();
    const result = await saveItineraryPhases('p1', {
      phases: [{ id: 'ph1', name: '第一阶段' } as never],
    });
    expect(result).toEqual({ versionId: 'v-new', activeVersionId: 'v-new' });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'GET /api/plans/p1/itinerary',
      'POST /api/plans/p1/sync-commands',
    ]);
    const command = calls[2]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_revision_id: string;
      base_tokens: Record<string, string>;
    };
    expect(command.command).toBe('version.set_phases');
    expect(command.payload).toMatchObject({
      base_version_id: 'v-active',
      expected_active_version_id: 'v-active',
      phases: [{ id: 'ph1', name: '第一阶段' }],
    });
    expect(command.base_tokens).toEqual({
      'plan/activeVersionId': 'tok-active',
      'itin/v-active/content': 'tok-content',
    });
  });

  it('激活与删除走 version.activate / version.delete，未绑定删除仍走旧 DELETE', async () => {
    let calls = installFetch();
    const activated = await activateItineraryVersion('p1', 'v-old');
    expect(activated).toEqual({ versionId: 'v-old', activeVersionId: 'v-new' });
    const activateBody = calls[2]!.body as {
      command: string;
      payload: Record<string, unknown>;
      base_tokens: Record<string, string>;
    };
    expect(activateBody.command).toBe('version.activate');
    expect(activateBody.payload).toEqual({ version_id: 'v-old', expected_active_version_id: 'v-active' });
    expect(activateBody.base_tokens).toEqual({
      'plan/activeVersionId': 'tok-active',
      'itin/v-old/lifecycle': 'tok-old-life',
    });

    calls = installFetch();
    const deleted = await deleteItineraryVersion('p1', 'v-old');
    expect(deleted).toEqual({ versionId: 'v-old', activeVersionId: 'v-new' });
    const deleteBody = calls[2]!.body as { command: string; payload: Record<string, unknown> };
    expect(deleteBody.command).toBe('version.delete');
    expect(deleteBody.payload).toEqual({ version_id: 'v-old', expected_active_version_id: 'v-active' });

    const legacyCalls = installFetch({ bound: false });
    await deleteItineraryVersion('p1', 'v-old');
    expect(legacyCalls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /api/plans/p1/sync-commands/baseline',
      'DELETE /api/plans/p1/itinerary/versions/v-old',
      'GET /api/plans/p1/itinerary',
    ]);
  });
});
