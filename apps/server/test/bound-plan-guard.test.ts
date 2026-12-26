/**
 * 已绑定计划的统一写守卫：未接入命令层的业务写路由一律 403 PLAN_BOUND_COMMAND_ONLY，
 * 临时草稿 / 临时 AI 生成 / 草稿放弃打回 / 读接口不受影响，未绑定计划行为不变。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createHarness, createPlan, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

const harnesses: Harness[] = [];

async function setup(): Promise<Harness> {
  const harness = await createHarness();
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

async function bindPlan(harness: Harness, planId: string, userId: string): Promise<void> {
  const now = new Date().toISOString();
  await harness.db.exec(
    `INSERT INTO plan_libraries (id, account_user_id, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    [`lib_${planId}`, userId, now, now],
  );
  await harness.db.exec(
    `INSERT INTO plan_library_bindings
       (plan_id, library_id, owner_user_id, bound_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [planId, `lib_${planId}`, userId, now, now, now],
  );
}

function expectBoundOnly(response: { status: number; body: Record<string, unknown> }, path: string) {
  expect(response.status).toBe(403);
  const error = response.body['error'] as { code: string; details: Record<string, unknown> };
  expect(error.code).toBe('PLAN_BOUND_COMMAND_ONLY');
  expect(error.details['path']).toBe(path);
}

describe('已绑定计划统一写守卫', () => {
  it('拒绝未接入命令层的写路由，同时放行读接口与未绑定计划', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'owner@example.com');
    const bound = await createPlan(harness, owner.token, '已绑定计划');
    const unbound = await createPlan(harness, owner.token, '未绑定计划');
    await bindPlan(harness, bound.planId, owner.userId);

    const api = harness.request();
    const auth = { Authorization: `Bearer ${owner.token}` };

    // 计划写路由
    expectBoundOnly(
      await api.patch(`/api/plans/${bound.planId}`).set(auth).send({ name: '改名', revision: 1 }),
      `/api/plans/${bound.planId}`,
    );
    expectBoundOnly(
      await api.delete(`/api/plans/${bound.planId}`).set(auth),
      `/api/plans/${bound.planId}`,
    );
    expectBoundOnly(
      await api.post(`/api/plans/${bound.planId}/restore`).set(auth),
      `/api/plans/${bound.planId}/restore`,
    );
    // 所有权转移由服务端执行计划库迁移，不在守卫拒绝范围；目标成员不存在时由业务返回 404
    const boundTransfer = await api
      .post(`/api/plans/${bound.planId}/transfer-ownership`)
      .set(auth)
      .send({ to_member_id: 'x' });
    expect(boundTransfer.status).toBe(404);
    expect((boundTransfer.body as { error?: { code?: string } }).error?.code).not.toBe(
      'PLAN_BOUND_COMMAND_ONLY',
    );
    // 成员、行程、记账、分享、票据、草稿采纳
    // 成员账号邀请与接受已接入命令层，不在守卫拒绝范围
    expect(
      (
        await api
          .post(`/api/plans/${bound.planId}/members/invitations`)
          .set(auth)
          .send({ role: 'participant' })
      ).status,
    ).toBe(201);
    expectBoundOnly(
      await api.put(`/api/plans/${bound.planId}/phases`).set(auth).send({ phases: [] }),
      `/api/plans/${bound.planId}/phases`,
    );
    expectBoundOnly(
      await api.post(`/api/plans/${bound.planId}/itinerary/versions`).set(auth).send({}),
      `/api/plans/${bound.planId}/itinerary/versions`,
    );
    expectBoundOnly(
      await api.post(`/api/plans/${bound.planId}/expenses`).set(auth).send({}),
      `/api/plans/${bound.planId}/expenses`,
    );
    expectBoundOnly(
      await api.post(`/api/plans/${bound.planId}/receipts`).set(auth),
      `/api/plans/${bound.planId}/receipts`,
    );

    const beforeBindDraft = await api
      .post(`/api/plans/${bound.planId}/drafts`)
      .set(auth)
      .send({ trip: buildTripV1('临时草稿', { days: 1 }), source_channel: 'ai_mcp' });
    // 临时草稿创建在白名单内：合法行程请求可创建（不返回 PLAN_BOUND_COMMAND_ONLY）
    expect(beforeBindDraft.status).toBe(201);
    expect((beforeBindDraft.body as { error?: { code?: string } }).error?.code).not.toBe(
      'PLAN_BOUND_COMMAND_ONLY',
    );

    // 临时 AI 生成在白名单内（空 body 应到达路由校验并返回 400，而非 403）
    const aiGen = await api.post(`/api/plans/${bound.planId}/ai-generations`).set(auth).send({});
    expect(aiGen.status).toBe(400);

    // 读接口正常
    expect((await api.get(`/api/plans/${bound.planId}`).set(auth)).status).toBe(200);
    expect((await api.get(`/api/plans/${bound.planId}/members`).set(auth)).status).toBe(200);
    expect((await api.get(`/api/plans/${bound.planId}/expenses`).set(auth)).status).toBe(200);

    // 未绑定计划保持在线行为
    const unboundBefore = await api.get(`/api/plans/${unbound.planId}`).set(auth);
    const unboundRevision = Number(unboundBefore.body['revision']);
    const update = await api
      .patch(`/api/plans/${unbound.planId}`)
      .set(auth)
      .send({ name: '改名成功', revision: unboundRevision });
    expect(update.status).toBe(200);
    const invitation = await api
      .post(`/api/plans/${unbound.planId}/members/invitations`)
      .set(auth)
      .send({ role: 'participant' });
    expect(invitation.status).toBe(201);
  });

  it('允许接受绑定前发出的邀请，且绑定后可以创建并接受新邀请', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'owner@example.com');
    const guest = await registerUser(harness, 'guest@example.com');
    const guest2 = await registerUser(harness, 'guest2@example.com');
    const { planId } = await createPlan(harness, owner.token, '计划');
    const api = harness.request();

    const invitation = await api
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ role: 'participant', max_uses: 1 });
    expect(invitation.status).toBe(201);
    const inviteToken = String(invitation.body['token']);

    await bindPlan(harness, planId, owner.userId);

    const accept = await api
      .post(`/api/invitations/${inviteToken}/accept`)
      .set('Authorization', `Bearer ${guest.token}`)
      .send({});
    expect(accept.status).toBe(200);
    expect(accept.body['role']).toBe('participant');

    const create = await api
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ role: 'participant' });
    expect(create.status).toBe(201);

    const created = await api
      .post(`/api/invitations/${String(create.body['token'])}/accept`)
      .set('Authorization', `Bearer ${guest2.token}`)
      .send({});
    expect(created.status).toBe(200);
    expect(created.body['role']).toBe('participant');
  });

  it('拒绝绑定计划的草稿在线采纳接口，但放行草稿放弃与打回', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'owner@example.com');
    const { planId } = await createPlan(harness, owner.token, '计划');
    const api = harness.request();
    const auth = { Authorization: `Bearer ${owner.token}` };

    // 非法行程（没有地点/步骤）→ 400；旧字段 payload 不再接受。
    const invalidV1 = await api
      .post(`/api/plans/${planId}/drafts`)
      .set(auth)
      .send({
        trip: { v: 1, title: '非法草稿', places: {}, days: [] },
        source_channel: 'manual',
      });
    expect(invalidV1.status).toBe(400);
    const legacyBody = await api
      .post(`/api/plans/${planId}/drafts`)
      .set(auth)
      .send({ payload: buildTripV1('旧字段草稿', { days: 1 }), source_channel: 'manual' });
    expect(legacyBody.status).toBe(400);

    const draft = await api
      .post(`/api/plans/${planId}/drafts`)
      .set(auth)
      .send({ trip: buildTripV1('导入草稿', { days: 1 }), source_channel: 'manual' });
    expect(draft.status).toBe(201);
    const draftId = String(draft.body['id']);

    await bindPlan(harness, planId, owner.userId);

    const adopt = await api.post(`/api/drafts/${draftId}/adopt`).set(auth);
    expect(adopt.status).toBe(403);
    expect((adopt.body['error'] as { code: string }).code).toBe('PLAN_BOUND_COMMAND_ONLY');

    const reject = await api.post(`/api/drafts/${draftId}/reject`).set(auth).send({ reply: '再改改' });
    expect(reject.status).not.toBe(403);
    const discard = await api.delete(`/api/drafts/${draftId}`).set(auth);
    expect(discard.status).not.toBe(403);
  });

  it('拦截大小写、尾斜杠、编码与重复斜杠变体的写请求，并保留白名单与计划 id 大小写语义', async () => {
    const harness = await setup();
    const owner = await registerUser(harness, 'owner@example.com');
    const { planId } = await createPlan(harness, owner.token, '绑定计划');
    await bindPlan(harness, planId, owner.userId);
    const api = harness.request();
    const auth = { Authorization: `Bearer ${owner.token}` };

    const draft = await api
      .post(`/api/plans/${planId}/drafts`)
      .set(auth)
      .send({ trip: buildTripV1('变体测试草稿', { days: 1 }), source_channel: 'manual' });
    expect(draft.status).toBe(201);
    const draftId = String(draft.body['id']);

    expectBoundOnly(
      await api.patch(`/API/plans/${planId}`).set(auth).send({ name: '改名', revision: 1 }),
      `/API/plans/${planId}`,
    );
    expectBoundOnly(
      await api.post(`/api/plans/${planId}/expenses/`).set(auth).send({}),
      `/api/plans/${planId}/expenses/`,
    );
    expectBoundOnly(
      await api.post(`/Api/Plans/${planId}/EXPENSES`).set(auth).send({}),
      `/Api/Plans/${planId}/EXPENSES`,
    );
    expectBoundOnly(
      await api.put(`/API/plans/${planId}/phases/`).set(auth).send({ phases: [] }),
      `/API/plans/${planId}/phases/`,
    );
    expectBoundOnly(
      await api.post(`/api/%70lans/${planId}/expenses`).set(auth).send({}),
      `/api/%70lans/${planId}/expenses`,
    );
    expectBoundOnly(
      await api.post(`/api/plans/${planId}//expenses`).set(auth).send({}),
      `/api/plans/${planId}//expenses`,
    );
    expectBoundOnly(
      await api.delete(`/API/PLANS/${planId}`).set(auth),
      `/API/PLANS/${planId}`,
    );

    expectBoundOnly(await api.post(`/API/drafts/${draftId}/ADOPT`).set(auth), `/API/drafts/${draftId}/ADOPT`);
    expectBoundOnly(
      await api.post(`/api/drafts/${draftId}/adopt/`).set(auth),
      `/api/drafts/${draftId}/adopt/`,
    );
    expectBoundOnly(
      await api.post(`/API/Drafts/${draftId}/Apply/`).set(auth),
      `/API/Drafts/${draftId}/Apply/`,
    );

    // 白名单路由同样按大小写不敏感静态段匹配：大写路径仍进入路由处理而不是被守卫拒绝
    const upperDraft = await api
      .post(`/API/plans/${planId}/DRAFTS`)
      .set(auth)
      .send({ trip: buildTripV1('大小写草稿', { days: 1 }), source_channel: 'manual' });
    expect(upperDraft.status).toBe(201);
    const upperReject = await api
      .post(`/API/drafts/${draftId}/REJECT`)
      .set(auth)
      .send({ reply: '再改改' });
    expect(upperReject.status).toBe(200);

    // 计划 id 保留原始大小写：大小写不同的 id 不命中绑定计划，不得误报 PLAN_BOUND_COMMAND_ONLY
    if (planId !== planId.toUpperCase()) {
      const changedId = await api
        .post(`/api/plans/${planId.toUpperCase()}/expenses`)
        .set(auth)
        .send({});
      expect((changedId.body as { error?: { code?: string } }).error?.code).not.toBe(
        'PLAN_BOUND_COMMAND_ONLY',
      );
    }
  });

  it('管理端路径不受计划守卫影响', async () => {
    const harness = await setup();
    const admin = await registerUser(harness, 'admin@example.com');
    await harness.db.exec("UPDATE users SET platform_role = 'super_admin' WHERE id = ?", [admin.userId]);
    const owner = await registerUser(harness, 'owner@example.com');
    const { planId } = await createPlan(harness, owner.token, '计划');
    await bindPlan(harness, planId, owner.userId);

    const res = await harness
      .request()
      .post(`/api/admin/plans/${planId}/flags`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reason: '调查', flag: 'review' });
    // 具体参数校验可能不同，但绝不能是 PLAN_BOUND_COMMAND_ONLY
    const code = (res.body as { error?: { code?: string } }).error?.code;
    expect(code).not.toBe('PLAN_BOUND_COMMAND_ONLY');
    expect(res.status).not.toBe(403);
  });
});
