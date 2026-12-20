/**
 * MCP 与平台 AI 对已绑定同步计划的正式写回：
 * 仅读取 + version.create / draft.adopt 命令写回，按目标计划有效成员解析 actor，
 * 复用命令层配额、幂等、审计与冲突错误。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AiProviderClient } from '../src/modules/ai/providers.js';
import { createHarness, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

function buildTripV3(title = 'AI 写回行程'): Record<string, unknown> {
  return {
    v: 3,
    title,
    summary: ['高铁往返昆明与大理', '住大理古城一晚'],
    places: {
      home: { name: '昆明', type: 'city', city: '昆明' },
      station: { name: '大理站', type: 'station', city: '大理' },
      dali: { name: '大理古城', type: 'area', city: '大理' },
      food: { name: '古城小吃', type: 'food', city: '大理' },
    },
    days: [
      {
        title: '出发',
        steps: [
          {
            place: 'station',
            slot: 'morning',
            do: '高铁抵达大理站',
            move: { mode: 'rail', how: '高铁 昆明→大理', duration_min: 120, cost: { low: 145, high: 180, basis: 'per_person' } },
          },
          {
            place: 'dali',
            slot: 'afternoon',
            do: '飞抵大理后入住古城',
            move: { mode: 'bus', how: '公交/大巴进城', duration_min: 40, cost: { low: 5, high: 15, basis: 'per_person' } },
          },
          { place: 'food', slot: 'evening', do: '古城小吃', move: { mode: 'walk', how: '步行', duration_min: 8 } },
        ],
        meals: {
          lunch: { text: '古城简餐', cost: { low: 25, high: 40, basis: 'per_person' } },
          dinner: { text: '白族菜', cost: { low: 50, high: 80, basis: 'per_person' } },
        },
        night: { area: 'dali', cost: { low: 180, high: 280, basis: 'per_group' }, reason: '住古城方便游览' },
      },
      {
        title: '古城',
        steps: [
          { place: 'dali', slot: 'morning', do: '古城漫步', move: { mode: 'walk', how: '步行', duration_min: 10 } },
          {
            place: 'station',
            slot: 'afternoon',
            do: '喜洲古镇后去大理站',
            move: { mode: 'taxi', how: '打车到站', duration_min: 35, cost: { low: 40, high: 60, basis: 'per_group' } },
          },
          {
            place: 'home',
            slot: 'evening',
            do: '高铁返回昆明',
            move: { mode: 'rail', how: '高铁 大理→昆明', duration_min: 120, cost: { low: 145, high: 180, basis: 'per_person' } },
          },
        ],
        meals: {
          lunch: { text: '喜洲简餐', cost: { low: 25, high: 40, basis: 'per_person' } },
        },
      },
    ],
    reminders: [{ category: '订票时机', text: '高铁票提前购买' }],
    extras: [],
  };
}

function buildTrip(title = 'AI 写回行程'): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title,
    meta: {
      travelers: 2,
      origin: '昆明',
      destinations: ['大理'],
      date_from: '2032-06-01',
      date_to: '2032-06-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        date: '2032-06-01',
        title: '出发',
        place_keys: ['p1'],
        slots: { morning: '机场集合', afternoon: '飞抵大理', evening: '入住古城' },
        meal_ids: [],
        note: '',
      },
      {
        day_no: 2,
        date: '2032-06-02',
        title: '古城',
        place_keys: ['p1'],
        slots: { morning: '古城漫步', afternoon: '喜洲古镇', evening: '返回昆明' },
        meal_ids: [],
        note: '',
      },
    ],
    places: [{ key: 'p1', name: '大理', type: 'city' }],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

function buildLocalRegisters(ownerMemberId: string): Record<string, unknown> {
  return {
    'plan/title': 'MCP 写回测试',
    'plan/origin': '昆明',
    'plan/destinations': ['大理'],
    'plan/dates': { from: '2032-06-01', to: '2032-06-02' },
    'plan/travelers': 2,
    'plan/budget': { minYuan: null, maxYuan: null },
    'plan/preferences': {},
    'plan/accommodationStandard': null,
    'plan/memberRoles': [],
    'plan/notes': null,
    'plan/lifecycle': { deleted: false, deletedAt: null },
    'plan/activeVersionId': null,
    [`member/${ownerMemberId}/profile`]: { displayName: '拥有者', seq: 0 },
    [`member/${ownerMemberId}/role`]: 'owner',
    [`member/${ownerMemberId}/lifecycle`]: { status: 'active' },
  };
}

describe('MCP 与平台 AI 对已绑定计划的正式写回', () => {
  let harness: Harness;
  let ownerToken: string;
  let otherToken: string;
  let otherMcpToken: string;
  let ownerMcpToken: string;
  let adminToken: string;
  let planId: string;
  let ownerMemberId: string;
  let libraryId: string;
  let fakeProvider: AiProviderClient;

  const rpc = async (
    token: string,
    method: string,
    params?: unknown,
  ): Promise<{ isError: boolean; content: Record<string, unknown> | null; rawText: string }> => {
    const response = await harness
      .request()
      .post('/api/mcp')
      .set('Authorization', `Bearer ${token}`)
      .send({ jsonrpc: '2.0', id: 1, method, ...(params !== undefined ? { params } : {}) });
    expect(response.status).toBe(200);
    if (method === 'tools/list') return { isError: false, content: response.body['result'] as Record<string, unknown>, rawText: '' };
    const result = response.body['result'] as Record<string, unknown>;
    return {
      isError: Boolean(result?.['isError']),
      content: (result?.['structuredContent'] as Record<string, unknown> | undefined) ?? null,
      rawText: String((result?.['content'] as Array<{ text?: string }> | undefined)?.[0]?.text ?? ''),
    };
  };

  const callTool = (token: string, name: string, args: Record<string, unknown>) =>
    rpc(token, 'tools/call', { name, arguments: args });

  const auditCount = async (action: string): Promise<number> => {
    const result = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM audit_log WHERE action = ? AND target_id = ?',
      [action, planId],
    );
    return Number(result.rows[0]?.c ?? 0);
  };

  const waitForJob = async (jobId: string): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    for (;;) {
      const response = await harness
        .request()
        .get(`/api/ai-generations/${jobId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(response.status).toBe(200);
      const status = String(response.body['status']);
      if (['succeeded', 'failed', 'cancelled'].includes(status)) return response.body as Record<string, unknown>;
      if (Date.now() - startedAt > 5000) throw new Error(`任务超时未结束：${status}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  beforeAll(async () => {
    fakeProvider = {
      async testConnection() {
        return { ok: true, code: null, message: '连接成功', latency_ms: 1 };
      },
      async generate() {
        return { text: JSON.stringify({ trip: buildTripV3('平台 AI 写回行程') }) };
      },
      async listModels() {
        return [];
      },
    } satisfies AiProviderClient;

    harness = await createHarness({ aiProvider: fakeProvider });
    const owner = await registerUser(harness, 'wb-owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const other = await registerUser(harness, 'wb-other@example.com', 'password-123', '其他人');
    otherToken = other.token;
    const admin = await registerUser(harness, 'wb-admin@example.com', 'password-123', '管理员');
    adminToken = admin.token;
    await promoteToSuperAdmin(harness, admin.userId);

    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: 'MCP 写回测试',
        origin: '昆明',
        destinations: ['大理'],
        headcount: 2,
        start_date: '2032-06-01',
        end_date: '2032-06-02',
      });
    expect(created.status).toBe(201);
    planId = String(created.body['id']);
    const members = await harness
      .request()
      .get(`/api/plans/${planId}/members`)
      .set('Authorization', `Bearer ${ownerToken}`);
    ownerMemberId = String(
      (members.body as Array<{ id: string; role: string }>).find((item) => item.role === 'owner')?.id ?? '',
    );
    expect(ownerMemberId).not.toBe('');

    // 绑定为已同步计划
    const device = await harness
      .request()
      .post('/api/auth/device-credentials')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ label: '写回测试设备' });
    expect(device.status).toBe(201);
    const deviceToken = String(device.body['token']);
    const manifestHash = 'manifest-mcp-ai-writeback';
    const begin = await harness
      .request()
      .post('/api/sync/v1/bind/begin')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({ manifest_hash: manifestHash });
    expect(begin.status).toBe(201);
    const bindingSessionId = String(begin.body['binding_session_id']);
    const previewToken = String(begin.body['preview_token']);
    const preview = await harness
      .request()
      .post('/api/sync/v1/bind/preview')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: manifestHash,
        local_plans: { [planId]: buildLocalRegisters(ownerMemberId) },
      });
    expect(preview.status).toBe(200);
    const confirm = await harness
      .request()
      .post('/api/sync/v1/bind/confirm')
      .set('Authorization', `Bearer ${deviceToken}`)
      .send({
        binding_session_id: bindingSessionId,
        preview_token: previewToken,
        manifest_hash: manifestHash,
        preview_hash: preview.body['preview_hash'],
      });
    expect(confirm.status).toBe(200);
    libraryId = String(confirm.body['library_id']);

    // MCP 开关与令牌
    const mcpConfig = await harness
      .request()
      .put('/api/admin/mcp-config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true, public_base_url: 'https://tripatlas.example.test', rate_limit_per_minute: 120 });
    expect(mcpConfig.status).toBe(200);
    const ownerTokenRes = await harness
      .request()
      .post('/api/me/mcp-token')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(ownerTokenRes.status).toBe(201);
    ownerMcpToken = String(ownerTokenRes.body['token']);
    const otherTokenRes = await harness
      .request()
      .post('/api/me/mcp-token')
      .set('Authorization', `Bearer ${otherToken}`);
    expect(otherTokenRes.status).toBe(201);
    otherMcpToken = String(otherTokenRes.body['token']);

    // 个人 AI 配置（假供应商）
    const aiConfig = await harness
      .request()
      .put('/api/me/ai-config')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        protocol: 'openai_chat',
        base_url: 'https://api.example.test/v1',
        model: 'gpt-test',
        api_key: 'sk-test-123456',
      });
    expect(aiConfig.status).toBe(200);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('MCP create_version 经 version.create 命令写回、幂等重放并返回冲突错误', async () => {
    const readEmpty = await callTool(ownerMcpToken, 'get_trip', { plan_id: planId });
    expect(readEmpty.isError).toBe(false);
    expect(readEmpty.content?.['has_active_trip']).toBe(false);

    const beforeOps = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ?',
      [libraryId, planId],
    );
    const beforeAudit = await auditCount('plan.command.apply');

    const payload = buildTrip('MCP 首版行程');
    const first = await callTool(ownerMcpToken, 'create_version', {
      plan_id: planId,
      payload,
      base_version_id: null,
      expected_active_version_id: null,
      note: 'MCP 首版',
      client_mutation_id: 'mcp-version-1',
    });
    expect(first.isError).toBe(false);
    expect(first.content?.['write_path']).toBe('bound_command');
    expect(first.content?.['version_no']).toBe(1);
    const versionId = String(first.content?.['version_id']);
    expect(versionId).not.toBe('');
    expect(first.content?.['active_version_id']).toBe(versionId);
    expect(first.content?.['op_id']).toBeTruthy();

    // 幂等重放：同键返回同一版本与操作，不新增操作/审计
    const replay = await callTool(ownerMcpToken, 'create_version', {
      plan_id: planId,
      payload,
      base_version_id: null,
      expected_active_version_id: null,
      note: 'MCP 首版',
      client_mutation_id: 'mcp-version-1',
    });
    expect(replay.isError).toBe(false);
    expect(replay.content?.['version_id']).toBe(versionId);
    expect(replay.content?.['op_id']).toBe(first.content?.['op_id']);
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit + 1);
    const afterOps = await harness.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM sync_ops WHERE library_id = ? AND plan_id = ?',
      [libraryId, planId],
    );
    expect(Number(afterOps.rows[0]?.c)).toBe(Number(beforeOps.rows[0]?.c) + 1);

    // 并发冲突：期望生效版本不匹配 -> 命令层 CONFLICT
    const conflict = await callTool(ownerMcpToken, 'create_version', {
      plan_id: planId,
      payload: buildTrip('并发写入'),
      base_version_id: versionId,
      expected_active_version_id: 'itin_wrong',
      client_mutation_id: 'mcp-version-conflict',
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.rawText).toContain('当前生效行程版本已变化');
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit + 1);

    const second = await callTool(ownerMcpToken, 'create_version', {
      plan_id: planId,
      payload: buildTrip('MCP 第二版'),
      base_version_id: versionId,
      expected_active_version_id: versionId,
      note: 'MCP 修订',
      client_mutation_id: 'mcp-version-2',
    });
    expect(second.isError).toBe(false);
    expect(second.content?.['version_no']).toBe(2);
    const version2 = String(second.content?.['version_id']);
    expect(version2).not.toBe(versionId);

    const readNew = await callTool(ownerMcpToken, 'get_trip', { plan_id: planId });
    expect(readNew.isError).toBe(false);
    expect(readNew.content?.['version_id']).toBe(version2);
    expect((readNew.content?.['data'] as Record<string, unknown>)['title']).toBe('MCP 第二版');

    // 非成员禁止正式写回
    const forbidden = await callTool(otherMcpToken, 'create_version', {
      plan_id: planId,
      payload: buildTrip('越权写入'),
    });
    expect(forbidden.isError).toBe(true);
  });

  it('MCP adopt_draft 经 draft.adopt 命令写回，校验冲突与幂等', async () => {
    const current = await callTool(ownerMcpToken, 'get_trip', { plan_id: planId });
    const activeVersionId = String(current.content?.['version_id']);

    const draft = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: planId,
      payload: buildTrip('MCP 草稿采纳'),
      base_version_id: activeVersionId,
      client_mutation_id: 'mcp-draft-adopt-1',
    });
    expect(draft.isError).toBe(false);
    const draftId = String(draft.content?.['draft_id']);
    expect(draftId).not.toBe('');

    const beforeAudit = await auditCount('plan.command.apply');
    const conflict = await callTool(ownerMcpToken, 'adopt_draft', {
      draft_id: draftId,
      expected_active_version_id: 'itin_wrong',
      client_mutation_id: 'mcp-adopt-conflict',
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.rawText).toContain('当前生效行程版本已变化');
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit);

    const adopted = await callTool(ownerMcpToken, 'adopt_draft', {
      draft_id: draftId,
      expected_active_version_id: activeVersionId,
      client_mutation_id: 'mcp-adopt-1',
    });
    expect(adopted.isError).toBe(false);
    expect(adopted.content?.['write_path']).toBe('bound_command');
    expect(adopted.content?.['status']).toBe('adopted');
    expect(adopted.content?.['version_no']).toBe(3);
    const adoptedVersionId = String(adopted.content?.['version_id']);
    expect(adoptedVersionId).not.toBe(activeVersionId);
    expect(adopted.content?.['op_id']).toBeTruthy();
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit + 1);

    const replay = await callTool(ownerMcpToken, 'adopt_draft', {
      draft_id: draftId,
      expected_active_version_id: activeVersionId,
      client_mutation_id: 'mcp-adopt-1',
    });
    expect(replay.isError).toBe(false);
    expect(replay.content?.['version_id']).toBe(adoptedVersionId);
    expect(replay.content?.['op_id']).toBe(adopted.content?.['op_id']);
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit + 1);

    const check = await callTool(ownerMcpToken, 'check_draft', { draft_id: draftId });
    expect(check.isError).toBe(false);
    expect(check.content?.['status']).toBe('adopted');
  });

  it('平台 AI 生成结果通过命令层正式写回，校验成员、冲突与幂等', async () => {
    const current = await callTool(ownerMcpToken, 'get_trip', { plan_id: planId });
    const activeVersionId = String(current.content?.['version_id']);

    const submitted = await harness
      .request()
      .post(`/api/plans/${planId}/ai-generations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ source: 'personal', extra_requirements: '', client_mutation_id: 'aigen-writeback-1' });
    expect(submitted.status).toBe(202);
    const jobId = String(submitted.body['id']);
    const job = await waitForJob(jobId);
    expect(job['status']).toBe('succeeded');
    const draftId = String(job['draft_id']);
    expect(draftId).not.toBe('');

    const beforeAudit = await auditCount('plan.command.apply');
    const conflict = await harness
      .request()
      .post(`/api/ai-generations/${jobId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expected_active_version_id: 'itin_wrong' });
    expect(conflict.status).toBe(409);
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit);

    const adopted = await harness
      .request()
      .post(`/api/ai-generations/${jobId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expected_active_version_id: activeVersionId, client_mutation_id: 'aigen-adopt-1' });
    expect(adopted.status).toBe(200);
    expect(adopted.body['write_path']).toBe('bound_command');
    const version = adopted.body['version'] as Record<string, unknown>;
    expect(version['version_no']).toBe(4);
    expect(version['is_active']).toBe(true);
    expect((adopted.body['draft'] as Record<string, unknown>)['status']).toBe('adopted');
    const versionId = String(version['id']);
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit + 1);

    const replay = await harness
      .request()
      .post(`/api/ai-generations/${jobId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ expected_active_version_id: activeVersionId, client_mutation_id: 'aigen-adopt-1' });
    expect(replay.status).toBe(200);
    expect(String((replay.body['version'] as Record<string, unknown>)['id'])).toBe(versionId);
    expect(await auditCount('plan.command.apply')).toBe(beforeAudit + 1);

    const foreign = await harness
      .request()
      .post(`/api/ai-generations/${jobId}/adopt`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({});
    expect(foreign.status).toBe(404);

    const versions = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(versions.status).toBe(200);
    expect((versions.body['versions'] as Array<Record<string, unknown>>).length).toBe(4);
  });

  it('未绑定计划的 MCP 正式写回沿用在线服务并可幂等重试', async () => {
    const created = await harness
      .request()
      .post('/api/plans')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        name: '未绑定写回测试',
        origin: '昆明',
        destinations: ['大理'],
        headcount: 2,
        start_date: '2032-06-01',
        end_date: '2032-06-02',
      });
    expect(created.status).toBe(201);
    const unboundPlanId = String(created.body['id']);

    const first = await callTool(ownerMcpToken, 'create_version', {
      plan_id: unboundPlanId,
      payload: buildTrip('未绑定首版'),
      client_mutation_id: 'online-version-1',
    });
    expect(first.isError).toBe(false);
    expect(first.content?.['write_path']).toBe('online');
    const versionId = String(first.content?.['version_id']);
    expect(versionId).not.toBe('');
    const replay = await callTool(ownerMcpToken, 'create_version', {
      plan_id: unboundPlanId,
      payload: buildTrip('未绑定首版'),
      client_mutation_id: 'online-version-1',
    });
    expect(replay.isError).toBe(false);
    expect(replay.content?.['version_id']).toBe(versionId);

    const draft = await callTool(ownerMcpToken, 'create_draft', {
      plan_id: unboundPlanId,
      payload: buildTrip('未绑定的草稿'),
      base_version_id: versionId,
      client_mutation_id: 'online-draft-1',
    });
    expect(draft.isError).toBe(false);
    const draftId = String(draft.content?.['draft_id']);
    const adopted = await callTool(ownerMcpToken, 'adopt_draft', {
      draft_id: draftId,
      expected_active_version_id: versionId,
      client_mutation_id: 'online-adopt-1',
    });
    expect(adopted.isError).toBe(false);
    expect(adopted.content?.['write_path']).toBe('online');
    expect(adopted.content?.['version_no']).toBe(2);
    const replayAdopt = await callTool(ownerMcpToken, 'adopt_draft', {
      draft_id: draftId,
      expected_active_version_id: versionId,
      client_mutation_id: 'online-adopt-1',
    });
    expect(replayAdopt.isError).toBe(false);
    expect(replayAdopt.content?.['version_id']).toBe(adopted.content?.['version_id']);
  });
});
