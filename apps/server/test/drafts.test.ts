/**
 * 草稿与提案。
 * ---------------------------------------------------------------
 * 验收口径：
 * - **草稿永不写真源**：创建 / 打回都不产生 `itinerary_versions` 行 → 不进版本列表、
 * 不出现在分享页、不影响任何现有读取路径；
 * - 采纳 = 落一个**新版本**（`source = 'ai'`，`note` 记基准版本）；
 * - 基准版本落后 → 允许采纳但响应带 `conflict`；基准版本超前 → 409；
 * - 打回保留草稿（可再采纳）；过期草稿读取 200 + `expired: true`，写操作 410；
 * - 记账域字段一律剥离并记入 `issues`（账单永不被行程草稿影响）；
 * - 草稿详情返回结构化 `diff`（改前 → 改后）；首版草稿没有“改前”，`diff` 恒为 null；
 * - 基准落后当前版本时，`conflict_diff` 给出当前版本与草稿的差异（看会覆盖什么）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';

/** 最小可用的 TripData 载荷（两天 + 一段航班 + 一条预算）。 */
function buildTrip(): Record<string, unknown> {
  return {
    contract_version: '2.0',
    renderer_version: '1.5',
    title: '草稿行程',
    meta: {
      travelers: 2,
      origin: '杭州',
      destinations: ['云岭'],
      date_from: '2031-05-01',
      date_to: '2031-05-02',
      days: 2,
      nights: 1,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [
      {
        day_no: 1,
        title: 'D1 出发',
        place_keys: ['p1', 'p2'],
        slots: { morning: '机场集合', afternoon: '飞抵', evening: '入住' },
      },
      {
        day_no: 2,
        title: 'D2 云岭',
        place_keys: ['p2', 'p3'],
        slots: { morning: '上山', afternoon: '古村', evening: '夜游' },
      },
    ],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [{ id: 's1', day_no: 1, mode: 'air', from_key: 'p1', to_key: 'p2', name: '航班' }],
    transit_details: {},
    budget_items: [{ id: 'b1', day_no: 1, category: '城际交通', item: '往返', low: 1000, high: 2000 }],
  };
}

/** 深拷贝一份载荷（避免用例之间互相污染）。 */
function clone(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/** 取出第 N 天（1 起）。 */
function dayOf(payload: Record<string, unknown>, dayNo: number): Record<string, unknown> {
  const days = payload['days'] as Array<Record<string, unknown>>;
  const day = days.find((item) => Number(item['day_no']) === dayNo);
  if (!day) throw new Error(`载荷里没有第 ${dayNo} 天`);
  return day;
}

/** 相对基准行程有真实改动的草稿载荷（避免撞上“无改动不升级版本”的门禁）。 */
function modifiedTrip(): Record<string, unknown> {
  const payload = clone(buildTrip());
  dayOf(payload, 1)['title'] = 'D1 出发（已调整）';
  return payload;
}

describe('草稿与提案', () => {
  let harness: Harness;
  let ownerToken: string;
  let participantToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '拥有者');
    ownerToken = owner.token;
    const participant = await registerUser(harness, 'p@example.com', 'password-123', '同行');
    participantToken = participant.token;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  /** 新建一个计划，并落一个 v1（作为草稿的基准版本）。 */
  async function planWithVersion(): Promise<{ planId: string; versionId: string }> {
    const plan = await createPlan(harness, ownerToken, '草稿语义');
    const created = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source: 'import' });
    expect(created.status).toBe(201);
    return { planId: plan.planId, versionId: String(created.body['id']) };
  }

  /** 建草稿，返回响应体。 */
  async function createDraft(
    planId: string,
    body: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const response = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: modifiedTrip(), source_channel: 'ai_mcp', ...body });
    expect(response.status).toBe(201);
    return response.body as Record<string, unknown>;
  }

  /** 取出生效版本的 id（`active` 可能是 null）。 */
function activeIdOf(view: Record<string, unknown>): unknown {
  const active = view['active'];
  return active && typeof active === 'object' ? (active as Record<string, unknown>)['id'] : null;
}

/** 读行程（版本列表）。 */
  async function readItinerary(planId: string): Promise<Record<string, unknown>> {
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(200);
    return response.body as Record<string, unknown>;
  }

  it('创建草稿不写版本列表（核心不变量）', async () => {
    const { planId, versionId } = await planWithVersion();
    const before = await readItinerary(planId);
    expect(before['versions']).toHaveLength(1);

    const draft = await createDraft(planId);
    expect(draft['status']).toBe('pending');
    expect(draft['base_version_id']).toBe(versionId);
    expect(Number(draft['base_version_no'])).toBe(1);
    expect(draft['conflict']).toBeNull();
    expect(String(draft['expires_at'])).not.toBe('');

    // 关键断言：版本列表一条都没多 —— 草稿不进版本列表。
    const after = await readItinerary(planId);
    expect(after['versions']).toHaveLength(1);
    expect(activeIdOf(after)).toBe(activeIdOf(before));
  });

  it('采纳草稿：落一个新版本（source=ai、note 记基准版本），草稿置 adopted', async () => {
    const { planId } = await planWithVersion();
    const draft = await createDraft(planId);
    const draftId = String(draft['id']);

    const adopted = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    const version = adopted.body['version'] as Record<string, unknown>;
    expect(version['source']).toBe('ai');
    expect(String(version['note'])).toContain('基于 v1');
    expect(version['is_active']).toBe(true);
    expect(Number(version['version_no'])).toBe(2);

    const detail = adopted.body['draft'] as Record<string, unknown>;
    expect(detail['status']).toBe('adopted');
    expect(detail['adopted_version_id']).toBe(version['id']);
    expect(detail['conflict']).toBeNull();

    // 采纳后才进版本列表：多一条，且成为当前版本。
    const after = await readItinerary(planId);
    expect(after['versions']).toHaveLength(2);
    expect(activeIdOf(after)).toBe(version['id']);

    // 重复采纳是幂等的：不产生第二个版本。
    const again = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(again.status).toBe(201);
    expect((again.body['version'] as Record<string, unknown>)['id']).toBe(version['id']);
    expect((await readItinerary(planId))['versions']).toHaveLength(2);
  });

  it('草稿内容与当前版本完全一致：采纳返回 409，不生成新版本', async () => {
    const { planId } = await planWithVersion();
    const draft = await createDraft(planId, { payload: buildTrip() });
    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(draft['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(409);
    expect(String(adopted.body['error']['message'])).toContain('内容和当前版本相同');
    expect((await readItinerary(planId))['versions']).toHaveLength(1);
  });

  it('并发采纳同一草稿：只落一个版本，两个请求返回同一版本', async () => {
    const { planId } = await planWithVersion();
    const draftId = String((await createDraft(planId))['id']);

    const [first, second] = await Promise.all([
      harness.request().post(`/api/drafts/${draftId}/adopt`).set('Authorization', `Bearer ${ownerToken}`),
      harness.request().post(`/api/drafts/${draftId}/adopt`).set('Authorization', `Bearer ${ownerToken}`),
    ]);
    expect([first.status, second.status]).toEqual([201, 201]);
    const firstVersion = first.body['version'] as Record<string, unknown>;
    const secondVersion = second.body['version'] as Record<string, unknown>;
    expect(firstVersion['id']).toBe(secondVersion['id']);
    expect(Number(firstVersion['version_no'])).toBe(2);

    const after = await readItinerary(planId);
    expect(after['versions']).toHaveLength(2);
    expect(activeIdOf(after)).toBe(firstVersion['id']);

    const audit = await harness.db.query<{ total: number }>(
      "SELECT COUNT(*) AS total FROM audit_log WHERE action = 'draft.adopt' AND target_id = ?",
      [draftId],
    );
    expect(Number(audit.rows[0]?.total)).toBe(1);
  });

  it('基准版本落后：允许采纳，但响应与详情都带 conflict（按版本 ID 定位）', async () => {
    const { planId, versionId } = await planWithVersion();
    const draft = await createDraft(planId);

    // 草稿创建后真源又前进了一个版本（v2）
    const advanced = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source: 'manual' });
    expect(advanced.status).toBe(201);
    expect(Number(advanced.body['version_no'])).toBe(2);
    const conflict = {
      base_version_id: versionId,
      current_version_id: String(advanced.body['id']),
      base_version_no: 1,
      current_version_no: 2,
    };

    const detail = await harness
      .request()
      .get(`/api/drafts/${String(draft['id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['conflict']).toEqual(conflict);
    expect(detail.body['diff']).not.toBeNull();
    expect(detail.body['conflict_diff']).not.toBeNull();

    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(draft['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    expect((adopted.body['draft'] as Record<string, unknown>)['conflict']).toEqual(conflict);
    expect(Number((adopted.body['version'] as Record<string, unknown>)['version_no'])).toBe(3);
  });

  it('只接受 base_version_id：旧数字字段 400，不存在的基准版本 409', async () => {
    const { planId, versionId } = await planWithVersion();

    const legacy = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source_channel: 'ai_mcp', base_version_no: 1 });
    expect(legacy.status).toBe(400);

    const missing = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source_channel: 'ai_mcp', base_version_id: 'missing-version-id' });
    expect(missing.status).toBe(409);

    // 手工造一条引用不存在基准版本的草稿，采纳被拒绝且不污染真源。
    const draftId = 'draft_missing_base_0001';
    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    await harness.db.exec(
      `INSERT INTO drafts (id, plan_id, version_no, base_version_id, payload, issues, source_channel, status,
                           reply, created_by, created_at, expires_at, adopted_version_id)
       VALUES (?, ?, 1, 'missing-version-id', ?, NULL, 'ai_mcp', 'pending', NULL, NULL, ?, ?, NULL)`,
      [draftId, planId, JSON.stringify(buildTrip()), createdAt, expiresAt],
    );

    const adopted = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(409);
    expect(adopted.body['error']['code']).toBe('CONFLICT');
    expect((await readItinerary(planId))['versions']).toHaveLength(1);

    // 引用已删除版本同样拒绝创建。
    const removed = await harness
      .request()
      .post(`/api/plans/${planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source: 'manual' });
    expect(removed.status).toBe(201);
    const deleted = await harness
      .request()
      .delete(`/api/plans/${planId}/itinerary/versions/${String(removed.body['id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(deleted.status).toBe(204);
    const deletedBase = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source_channel: 'manual', base_version_id: String(removed.body['id']) });
    expect(deletedBase.status).toBe(409);
    expect(versionId).toBeTruthy();
  });

  it('打回：status=rejected + reply 落库；已打回草稿不能再采纳（409）', async () => {
    const { planId } = await planWithVersion();
    const draftId = String((await createDraft(planId))['id']);

    const rejected = await harness
      .request()
      .post(`/api/drafts/${draftId}/reject`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reply: '第 2 天太赶，减少一个景点' });
    expect(rejected.status).toBe(200);
    expect(rejected.body['status']).toBe('rejected');
    expect(rejected.body['reply']).toBe('第 2 天太赶，减少一个景点');

    // 打回不删草稿、不写版本。
    expect((await readItinerary(planId))['versions']).toHaveLength(1);

    const adopted = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(409);
    expect(String(adopted.body['error']['message'])).toContain('已打回');
    expect((await readItinerary(planId))['versions']).toHaveLength(1);
  });

  it('过期：读取 200 + expired:true，写操作 410', async () => {
    const { planId } = await planWithVersion();
    const draftId = String((await createDraft(planId))['id']);

    // 把 TTL 挪到过去（过期由时间推导，不靠状态列）。
    await harness.db.exec('UPDATE drafts SET expires_at = ? WHERE id = ?', [
      new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      draftId,
    ]);

    const detail = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['expired']).toBe(true);
    expect(detail.body['status']).toBe('expired');

    // 列表里过期项也被标记（?status=expired 能筛出来）。
    const expiredList = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=expired`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(expiredList.status).toBe(200);
    expect((expiredList.body as Array<Record<string, unknown>>).map((item) => item['id'])).toEqual([draftId]);

    // 默认只列 pending：过期项仍在（**未处理**），但状态被标记为 expired。
    const pendingList = await harness
      .request()
      .get(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((pendingList.body as Array<Record<string, unknown>>).map((item) => item['status'])).toEqual(['expired']);
    expect((pendingList.body as Array<Record<string, unknown>>)[0]?.['expired']).toBe(true);

    const adopt = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopt.status).toBe(410);
    expect(adopt.body['error']['code']).toBe('DRAFT_EXPIRED');
    expect(String(adopt.body['error']['message'])).toContain('草稿已过期');

    const reject = await harness
      .request()
      .post(`/api/drafts/${draftId}/reject`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reply: '过期了' });
    expect(reject.status).toBe(410);

    // 过期草稿永不进版本列表。
    expect((await readItinerary(planId))['versions']).toHaveLength(1);
  });

  it('记账域字段被剥离（R-3）：不入库、记 issues、采纳后的版本里也没有', async () => {
    const { planId } = await planWithVersion();
    const payload = { ...modifiedTrip(), expenses: [{ id: 'e1' }], amount: 12345, payer_id: 'm1' };
    const draft = await createDraft(planId, { payload });

    const detail = await harness
      .request()
      .get(`/api/drafts/${String(draft['id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    const storedPayload = detail.body['payload'] as Record<string, unknown>;
    expect(storedPayload['expenses']).toBeUndefined();
    expect(storedPayload['amount']).toBeUndefined();
    expect(storedPayload['payer_id']).toBeUndefined();

    const issues = detail.body['issues'] as Array<Record<string, unknown>>;
    expect(issues).toHaveLength(1);
    expect(issues[0]?.['code']).toBe('LEDGER_FIELD_STRIPPED');
    expect([...(issues[0]?.['fields'] as string[])].sort()).toEqual(['amount', 'expenses', 'payer_id']);

    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(draft['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    const versionId = String((adopted.body['version'] as Record<string, unknown>)['id']);

    const version = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary/versions/${versionId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(version.status).toBe(200);
    expect(version.body['data']['expenses']).toBeUndefined();
    expect(version.body['data']['amount']).toBeUndefined();
  });

  it('改动对比：diff 按天给出「原值 → 新值」', async () => {
    const { planId } = await planWithVersion();
    const payload = clone(buildTrip());
    dayOf(payload, 2)['slots'] = { morning: '上山', afternoon: '古城深度', evening: '夜游' };
    const draft = await createDraft(planId, { payload });

    const detail = await harness
      .request()
      .get(`/api/drafts/${String(draft['id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['conflict']).toBeNull();
    expect(detail.body['conflict_diff']).toBeNull();
    const diff = detail.body['diff'] as Record<string, unknown>;
    expect(diff).not.toBeNull();
    expect(diff['changed_day_nos']).toEqual([2]);
    const days = diff['days'] as Array<Record<string, unknown>>;
    expect(days.map((day) => day['day_no'])).toEqual([1, 2]);
    expect(days[0]?.['changed']).toBe(false);
    expect(days[1]?.['changed']).toBe(true);
    expect(days[1]?.['lines']).toContainEqual(
      expect.objectContaining({
        kind: 'value',
        label: '下午',
        before: '古村',
        after: '古城深度',
      }),
    );
  });

  it('首版草稿（base_version_id = null）：diff 为 null，不伪造空行程对比', async () => {
    const plan = await createPlan(harness, ownerToken, '首版草稿');
    const draft = await createDraft(plan.planId);

    const detail = await harness
      .request()
      .get(`/api/drafts/${String(draft['id'])}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['base_version_id']).toBeNull();
    expect(Number(detail.body['base_version_no'])).toBe(0);
    expect(detail.body['diff']).toBeNull();
    expect(detail.body['conflict_diff']).toBeNull();

    const adopted = await harness
      .request()
      .post(`/api/drafts/${String(draft['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopted.status).toBe(201);
    expect(adopted.body['version']['version_no']).toBe(1);
    expect(String(adopted.body['version']['note'])).toContain('首版');
  });

  it('participant 不能建草稿 / 不能采纳 → 403（itinerary:write）', async () => {
    const { planId } = await planWithVersion();
    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
    await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ display_name: '同行' });

    const draftId = String((await createDraft(planId))['id']);

    const create = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ payload: buildTrip(), source_channel: 'manual' });
    expect(create.status).toBe(403);

    const adopt = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(adopt.status).toBe(403);

    const reject = await harness
      .request()
      .post(`/api/drafts/${draftId}/reject`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({});
    expect(reject.status).toBe(403);

    const discard = await harness
      .request()
      .delete(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(discard.status).toBe(403);
  });
});

describe('放弃草稿（discard）', () => {
  let harness: Harness;
  let ownerToken: string;
  let participantToken: string;

  beforeAll(async () => {
    harness = await createHarness();
    ownerToken = (await registerUser(harness, 'discard-owner@example.com', 'password-123', '拥有者')).token;
    participantToken = (await registerUser(harness, 'discard-p@example.com', 'password-123', '同行')).token;
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function planWithDraft(): Promise<{ planId: string; draftId: string; versionCount: number }> {
    const plan = await createPlan(harness, ownerToken, '放弃草稿');
    const created = await harness
      .request()
      .post(`/api/plans/${plan.planId}/itinerary/versions`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: buildTrip(), source: 'import' });
    expect(created.status).toBe(201);
    const draft = await harness
      .request()
      .post(`/api/plans/${plan.planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: modifiedTrip(), source_channel: 'inbox_text' });
    expect(draft.status).toBe(201);
    return { planId: plan.planId, draftId: String(draft.body['id']), versionCount: 1 };
  }

  it('放弃待确认草稿：状态变 discarded、不出现在待确认列表、不新增版本', async () => {
    const { planId, draftId } = await planWithDraft();

    const discarded = await harness
      .request()
      .delete(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(discarded.status).toBe(200);
    expect(discarded.body['status']).toBe('discarded');

    const pending = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=pending`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(pending.status).toBe(200);
    expect((pending.body as Array<Record<string, unknown>>).map((item) => item['id'])).not.toContain(draftId);

    const all = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=all`)
      .set('Authorization', `Bearer ${ownerToken}`);
    const row = (all.body as Array<Record<string, unknown>>).find((item) => item['id'] === draftId);
    expect(row?.['status']).toBe('discarded');

    const detail = await harness
      .request()
      .get(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body['status']).toBe('discarded');

    const itinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((itinerary.body['versions'] as unknown[]).length).toBe(1);
  });

  it('已放弃的草稿不能再采纳 / 打回 / 再次放弃（409）', async () => {
    const { draftId } = await planWithDraft();
    const first = await harness
      .request()
      .delete(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(first.status).toBe(200);

    const again = await harness
      .request()
      .delete(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(again.status).toBe(409);

    const adopt = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopt.status).toBe(409);

    const reject = await harness
      .request()
      .post(`/api/drafts/${draftId}/reject`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(reject.status).toBe(409);
  });

  it('已采纳的草稿不能放弃；participant 不能放弃；不存在的草稿 404', async () => {
    const { planId, draftId } = await planWithDraft();
    const adopt = await harness
      .request()
      .post(`/api/drafts/${draftId}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adopt.status).toBe(201);

    const deleteAdopted = await harness
      .request()
      .delete(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(deleteAdopted.status).toBe(409);

    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    await harness
      .request()
      .post(`/api/invitations/${String(invitation.body['token'])}/accept`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ display_name: '同行' });
    const fresh = await planWithDraft();
    const forbidden = await harness
      .request()
      .delete(`/api/drafts/${fresh.draftId}`)
      .set('Authorization', `Bearer ${participantToken}`);
    expect(forbidden.status).toBe(403);

    const missing = await harness
      .request()
      .delete('/api/drafts/no_such_draft')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(missing.status).toBe(404);
  });

  it('列表摘要包含行程标题', async () => {
    const { planId, draftId } = await planWithDraft();
    const response = await harness
      .request()
      .get(`/api/plans/${planId}/drafts?status=all`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(response.status).toBe(200);
    const row = (response.body as Array<Record<string, unknown>>).find((item) => item['id'] === draftId);
    expect(row?.['title']).toBe('草稿行程');
    expect(row?.['trip_summary']).toEqual({ days: 2, places: 0, budget_items: 1 });
  });

  it('导入草稿带“不可采纳”标记或没有每日安排时，采纳返回 409', async () => {
    const { planId } = await planWithDraft();
    const marked = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        payload: buildTrip(),
        source_channel: 'inbox_text',
        issues: [{ code: 'IMPORT_DRAFT_NOT_ADOPTABLE', message: '只认出文字日程，只能查看。' }],
      });
    expect(marked.status).toBe(201);
    const adoptMarked = await harness
      .request()
      .post(`/api/drafts/${String(marked.body['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adoptMarked.status).toBe(409);
    expect(String(adoptMarked.body['error']['message'])).toContain('不能采纳');

    const emptyTrip = buildTrip();
    emptyTrip['days'] = [];
    const empty = await harness
      .request()
      .post(`/api/plans/${planId}/drafts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ payload: emptyTrip, source_channel: 'inbox_json' });
    expect(empty.status).toBe(201);
    const adoptEmpty = await harness
      .request()
      .post(`/api/drafts/${String(empty.body['id'])}/adopt`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(adoptEmpty.status).toBe(409);
    const itinerary = await harness
      .request()
      .get(`/api/plans/${planId}/itinerary`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((itinerary.body['versions'] as unknown[]).length).toBe(1);
  });

  it('过期草稿仍可放弃（从待确认列表清理），但不能采纳', async () => {
    const { draftId } = await planWithDraft();
    await harness.db.exec('UPDATE drafts SET expires_at = ? WHERE id = ?', [
      new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      draftId,
    ]);
    const discarded = await harness
      .request()
      .delete(`/api/drafts/${draftId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(discarded.status).toBe(200);
    expect((discarded.body as Record<string, unknown>)['status']).toBe('discarded');
  });
});
