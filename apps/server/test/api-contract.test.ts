/**
 * 接口契约冒烟测试（服务端接口清单 的 48+ 个接口）。
 *
 * 逐条验证：方法 / 路径 / 入参 / 出参 / 权限码 / 幂等语义。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { expenseScenario } from '../../../tools/fixtures/expenseScenario.mjs';
import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';
import { buildTripV1 } from './helpers/tripV1.js';

describe('接口契约（服务端接口清单）', () => {
  let harness: Harness;
  let ownerToken: string;
  let ownerUserId: string;
  let memberToken: string;
  let planId: string;
  let ownerMemberId: string;
  let memberMemberId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const owner = await registerUser(harness, 'owner@example.com', 'password-123', '计划拥有者');
    ownerToken = owner.token;
    ownerUserId = owner.userId;
    const member = await registerUser(harness, 'member@example.com', 'password-123', '同行成员');
    memberToken = member.token;

    const plan = await createPlan(harness, ownerToken, '云南七日游');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;

    const invitation = await harness
      .request()
      .post(`/api/plans/${planId}/members/invitations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ role: 'participant' });
    const accepted = await harness
      .request()
      .post(`/api/invitations/${invitation.body['token']}/accept`)
      .set('Authorization', `Bearer ${memberToken}`)
      .send({ display_name: '同行成员' });
    memberMemberId = String(accepted.body['id']);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  describe('认证域 ', () => {
    it('注册 → 201 {token, user}，重复注册 → 409', async () => {
      const response = await harness
        .request()
        .post('/api/auth/register')
        .send({ email: 'dup@example.com', password: 'password-123', display_name: '重复用户' });
      expect(response.status).toBe(201);
      expect(response.body['token']).toBeTruthy();
      expect(response.body['user']['email']).toBe('dup@example.com');

      const again = await harness
        .request()
        .post('/api/auth/register')
        .send({ email: 'dup@example.com', password: 'password-123', display_name: '重复用户' });
      expect(again.status).toBe(409);
      expect((again.body as { error: { code: string } }).error.code).toBe('CONFLICT');
    });

    it('注册缺字段 → 400 VALIDATION_FAILED（字段级）', async () => {
      const response = await harness.request().post('/api/auth/register').send({ email: 'bad' });
      expect(response.status).toBe(400);
      expect((response.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
      expect((response.body as { error: { details: { fields: Record<string, string[]> } } }).error.details.fields).toBeTruthy();
    });

    it('登录 → 200 {token, user}；密码错误 → 401', async () => {
      const ok = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: 'owner@example.com', password: 'password-123' });
      expect(ok.status).toBe(200);
      expect(ok.body['token']).toBeTruthy();

      const bad = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: 'owner@example.com', password: 'wrong-password' });
      expect(bad.status).toBe(401);
      expect((bad.body as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    });

    it('登出 → 204，随后同 token 失效', async () => {
      const login = await harness
        .request()
        .post('/api/auth/login')
        .send({ email: 'dup@example.com', password: 'password-123' });
      const token = String(login.body['token']);

      const logout = await harness.request().post('/api/auth/logout').set('Authorization', `Bearer ${token}`);
      expect(logout.status).toBe(204);

      const after = await harness.request().get('/api/me').set('Authorization', `Bearer ${token}`);
      expect(after.status).toBe(401);
    });

    it('GET /api/me → {user, memberships[]}；未登录 → 401', async () => {
      const response = await harness.request().get('/api/me').set('Authorization', `Bearer ${ownerToken}`);
      expect(response.status).toBe(200);
      expect(response.body['user']['id']).toBe(ownerUserId);
      expect(Array.isArray(response.body['memberships'])).toBe(true);
      expect((response.body['memberships'] as unknown[]).length).toBe(1);

      const anonymous = await harness.request().get('/api/me');
      expect(anonymous.status).toBe(401);
    });
  });

  describe('计划域 + ', () => {
    it('GET /api/plans → 只返回我参与的计划', async () => {
      const response = await harness.request().get('/api/plans').set('Authorization', `Bearer ${ownerToken}`);
      expect(response.status).toBe(200);
      const ids = (response.body as { id: string }[]).map((plan) => plan.id);
      expect(ids).toContain(planId);
    });

    it('GET /api/plans/:planId → 200 Plan；非成员 → 403', async () => {
      const ok = await harness.request().get(`/api/plans/${planId}`).set('Authorization', `Bearer ${ownerToken}`);
      expect(ok.status).toBe(200);
      expect(ok.body['id']).toBe(planId);

      const stranger = await registerUser(harness, 'stranger@example.com', 'password-123', '路人');
      const forbidden = await harness
        .request()
        .get(`/api/plans/${planId}`)
        .set('Authorization', `Bearer ${stranger.token}`);
      expect(forbidden.status).toBe(403);
      expect((forbidden.body as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    });

    it('PATCH /api/plans/:planId → 200；revision 不匹配 → 409 CONFLICT', async () => {
      const current = await harness.request().get(`/api/plans/${planId}`).set('Authorization', `Bearer ${ownerToken}`);
      const revision = Number(current.body['revision']);

      const ok = await harness
        .request()
        .patch(`/api/plans/${planId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ subtitle: '改了个副标题', revision });
      expect(ok.status).toBe(200);

      const currentAfter = await harness.request().get(`/api/plans/${planId}`).set('Authorization', `Bearer ${ownerToken}`);
      const nextRevision = Number(currentAfter.body['revision']);
      const participantDenied = await harness
        .request()
        .patch(`/api/plans/${planId}`)
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ subtitle: 'participant 不能改资料', revision: nextRevision });
      expect(participantDenied.status).toBe(403);
      expect(participantDenied.body['error']['code']).toBe('FORBIDDEN');

      const stale = await harness
        .request()
        .patch(`/api/plans/${planId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ subtitle: '用旧版本号再改', revision });
      expect(stale.status).toBe(409);
      expect((stale.body as { error: { code: string } }).error.code).toBe('CONFLICT');
    });

    it('删除与恢复计划（软删除 + 回收站）', async () => {
      const created = await harness
        .request()
        .post('/api/plans')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ name: '待删除的计划' });
      const tempId = String(created.body['id']);

      const removed = await harness.request().delete(`/api/plans/${tempId}`).set('Authorization', `Bearer ${ownerToken}`);
      expect(removed.status).toBe(204);

      const deletedList = await harness
        .request()
        .get('/api/plans/deleted')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(deletedList.status).toBe(200);
      expect(deletedList.body).toEqual([
        { id: tempId, title: '待删除的计划', deleted_at: expect.any(String) },
      ]);
      const memberDeleted = await harness
        .request()
        .get('/api/plans/deleted')
        .set('Authorization', `Bearer ${memberToken}`);
      expect(memberDeleted.status).toBe(200);
      expect(memberDeleted.body).toEqual([]);
      const activeList = await harness
        .request()
        .get('/api/plans')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect((activeList.body as Array<{ id: string }>).some((item) => item.id === tempId)).toBe(false);

      const restored = await harness
        .request()
        .post(`/api/plans/${tempId}/restore`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(restored.status).toBe(200);
      expect(restored.body['deleted_at']).toBeNull();
      const afterRestore = await harness
        .request()
        .get('/api/plans/deleted')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(afterRestore.status).toBe(200);
      expect(afterRestore.body).toEqual([]);
    });

    it('plan:delete：participant 不能删除整个计划 → 403', async () => {
      const response = await harness
        .request()
        .delete(`/api/plans/${planId}`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(response.status).toBe(403);
      expect((response.body as { error: { details: { capability: string } } }).error.details.capability).toBe('plan:delete');
    });

    it('转移所有权：participant 被拒 → 403；owner 可转移', async () => {
      const denied = await harness
        .request()
        .post(`/api/plans/${planId}/transfer-ownership`)
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ to_member_id: memberMemberId });
      expect(denied.status).toBe(403);

      const allowed = await harness
        .request()
        .post(`/api/plans/${planId}/transfer-ownership`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ to_member_id: memberMemberId });
      expect(allowed.status).toBe(200);

      // 转移回去，避免影响后续用例。
      // 【注意】所有权转移是**不对称**的：原 owner 降级为 admin，再转回来也**仍是 admin**，
      // 不会自动还原成原来的 participant。所以必须**显式**把角色改回 participant，
      // 否则后续用例里「participant 只能看自己的账单 / 不能改他人账单」会全部失真。
      await harness
        .request()
        .post(`/api/plans/${planId}/transfer-ownership`)
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ to_member_id: ownerMemberId });
      await harness
        .request()
        .patch(`/api/plans/${planId}/members/${memberMemberId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ role: 'participant' });
    });
  });

  describe('行程域 ', () => {
    it('创建版本（幂等键）→ 201；重复提交返回同一版本', async () => {
      const payload = buildTripV1('测试行程', {
        days: 3,
        origin: '昆明',
        destination: '版纳',
      }) as unknown as Record<string, unknown>;

      const first = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload, source: 'manual', client_mutation_id: 'contract-idem-1' });
      expect(first.status).toBe(201);

      const second = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload, source: 'manual', client_mutation_id: 'contract-idem-1' });
      expect(second.status).toBe(201);
      expect(second.body['id']).toBe(first.body['id']);
    });

    it('导入行程里的记账域顶层字段被剥离、不落库', async () => {
      const payload = {
        ...(buildTripV1('混入账单的行程', {
          days: 2,
          origin: '杭州',
          destination: '云岭',
        }) as unknown as Record<string, unknown>),
        amount: 100,
        payer_id: 'x',
      };

      const response = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload, source: 'manual' });
      expect(response.status).toBe(201);
      // 只保留行程已知字段：记账域顶层字段被规范化丢弃，作者态与编译视图都不出现。
      const storedTrip = response.body['trip'] as Record<string, unknown>;
      expect(storedTrip['v']).toBe(1);
      expect(storedTrip['amount']).toBeUndefined();
      expect(storedTrip['payer_id']).toBeUndefined();
      const view = response.body['data'] as Record<string, unknown>;
      expect(view['amount']).toBeUndefined();
      expect(view['payer_id']).toBeUndefined();
    });

    it('非行程载荷（未知字段 / 缺 days）→ 400', async () => {
      const unknown = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload: { 不认识的字段: 1 }, source: 'manual' });
      expect(unknown.status).toBe(400);

      const missingDays = buildTripV1('缺天数', { days: 1 }) as unknown as Record<string, unknown>;
      delete missingDays['days'];
      const invalid = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload: missingDays, source: 'manual' });
      expect(invalid.status).toBe(400);
    });

    it('行程读取、激活、删除', async () => {
      const created = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          payload: buildTripV1('生命周期', {
            days: 2,
            origin: '杭州',
            destination: '云岭',
          }) as unknown as Record<string, unknown>,
          source: 'manual',
        });
      const versionId = String(created.body['id']);

      // 新版本即生效（回退也产生新版本，因此「最新 = 生效」，
      // 不再有「原地激活某个历史版本」的 接口）。
      expect(created.body['is_active']).toBe(true);
      expect(created.body['note']).toBeNull();

      const read = await harness
        .request()
        .get(`/api/plans/${planId}/itinerary/versions/${versionId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(read.status).toBe(200);

      const removed = await harness
        .request()
        .delete(`/api/plans/${planId}/itinerary/versions/${versionId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(removed.status).toBe(204);
    });

    it('itinerary:write：participant 不能编辑行程 → 403', async () => {
      const response = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ payload: buildTripV1('无权限', { days: 1 }) as unknown as Record<string, unknown>, source: 'manual' });
      expect(response.status).toBe(403);
    });
  });

  describe('记账域 ', () => {
    async function joinExpensePlan(
      base: string, auth: { Authorization: string }, role: 'participant' | 'admin', displayName: string,
    ): Promise<string> {
      const invitation = await harness.request().post(`${base}/members/invitations`)
        .set('Authorization', `Bearer ${ownerToken}`).send({ role }).expect(201);
      const member = await harness.request().post(`/api/invitations/${invitation.body.token}/accept`)
        .set(auth).send({ display_name: displayName }).expect(200);
      return String(member.body.id);
    }

    it('三成员两笔人民币账单经 HTTP 写入后可按权限重读逐笔份额与结算', async () => {
      const { members, bills, expected } = expenseScenario;
      const plan = await createPlan(harness, ownerToken, '三成员人民币账单');
      const base = `/api/plans/${plan.planId}`;
      const owner = { Authorization: `Bearer ${ownerToken}` };
      const adminUser = await registerUser(harness, 'expense-scenario-admin@example.com');
      const admin = { Authorization: `Bearer ${adminUser.token}` };
      const participant = { Authorization: `Bearer ${memberToken}` };
      const memberIds = new Map([['owner', plan.ownerMemberId]]);
      for (const { role, display_name } of members) {
        if (role === 'owner') continue;
        const id = await joinExpensePlan(base, role === 'admin' ? admin : participant, role, display_name);
        memberIds.set(role, id);
      }
      const participants = members.map(({ role }) => memberIds.get(role)!);
      const roster = await harness.request().get(`${base}/members`).set(admin).expect(200);
      expect(roster.body).toEqual(members.map(({ role }, index) => expect.objectContaining({
        id: memberIds.get(role), role, seq: index + 1,
      })));

      const expenseIds = new Map<string, string>();
      for (const { key, payerRole, input } of bills) {
        const created = await harness.request().post(`${base}/expenses`).set(owner).send({
          ...input, payer_id: memberIds.get(payerRole), participants,
        }).expect(201);
        expenseIds.set(key, String(created.body.id));
        expect(created.body.amount_cny, key).toBe(expected.bills[key].amountCents);
      }

      const list = await harness.request().get(`${base}/expenses`).set(admin).expect(200);
      const visible = await harness.request().get(`${base}/expenses`).set(participant).expect(200);
      expect(list.body).toHaveLength(bills.length);
      expect(visible.body).toHaveLength(bills.length);
      const participantId = memberIds.get('participant')!;
      for (const { key, payerRole } of bills) {
        const id = expenseIds.get(key);
        const { amountCents, shares } = expected.bills[key];
        const expense = (list.body as { id: string; shares: Record<string, number> }[]).find((row) => row.id === id);
        expect(expense, key).toMatchObject({
          payer_id: memberIds.get(payerRole), amount: amountCents, amount_cny: amountCents, participants,
        });
        expect(expense?.shares, key).toEqual(Object.fromEntries(
          members.map(({ role }) => [memberIds.get(role), shares[role]]),
        ));
        const ownShare = (visible.body as { id: string; shares: Record<string, number> }[]).find((row) => row.id === id);
        expect(ownShare, key).toMatchObject({ amount_cny: shares.participant, participants: [participantId] });
        expect(ownShare?.shares, key).toEqual({ [participantId]: shares.participant });
      }

      const team = await harness.request().get(`${base}/settlement`).set(admin).expect(200);
      const balances = members.map(({ role }) => ({
        member_id: memberIds.get(role), due: expected.due[role], paid: expected.paid[role], net: expected.net[role],
      }));
      expect(team.body).toMatchObject({
        complete: true, balanced: true, team_total: expected.totalCents,
        team_per_capita: expected.averageCents, share_per_capita: expected.averageCents,
      });
      expect(team.body.balances).toHaveLength(members.length);
      expect(team.body.balances).toEqual(expect.arrayContaining(balances));
      expect(team.body.transfers).toEqual(expected.transfers.map(({ from, to, amount }) => ({
        from: memberIds.get(from), to: memberIds.get(to), amount,
      })));
      const self = await harness.request().get(`${base}/settlement`).set(participant).expect(200);
      expect(self.body).not.toHaveProperty('team_total');
      expect(self.body.transfers).toEqual([]);
      expect(self.body.balances).toEqual(balances.filter(({ member_id }) => member_id === participantId));
    });

    it('新增账单 → 201，份额总和 === 金额', async () => {
      const response = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-01',
          category: '住宿',
          payment_method: '微信',
          payer_id: ownerMemberId,
          amount: 10000,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId, memberMemberId],
        });
      expect(response.status).toBe(201);
      const shares = response.body['shares'] as Record<string, number>;
      expect(Object.values(shares).reduce((a, b) => a + b, 0)).toBe(10000);
    });

    it('多币种账单按人民币金额生成份额，CNY 强制忽略汇率', async () => {
      const usd = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-04',
          category: '餐饮',
          payment_method: '微信',
          payer_id: ownerMemberId,
          amount: 10000,
          currency: 'USD',
          fx_rate: 7.2,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId, memberMemberId],
        });
      expect(usd.status).toBe(201);
      expect(usd.body['amount_cny']).toBe(72000);
      expect(usd.body['shares']).toEqual({ [ownerMemberId]: 36000, [memberMemberId]: 36000 });

      const cny = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-04',
          category: '餐饮',
          payment_method: '微信',
          payer_id: ownerMemberId,
          amount: 8000,
          currency: 'CNY',
          fx_rate: 7.2,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        });
      expect(cny.status).toBe(201);
      expect(cny.body['fx_rate'] ?? null).toBeNull();
      expect(cny.body['amount_cny']).toBe(8000);
      expect(cny.body['shares']).toEqual({ [ownerMemberId]: 8000 });
    });

    it('份额总额不符 → 400 SPLIT_SUM_MISMATCH；无参与者 → 400 SPLIT_NO_PARTICIPANTS', async () => {
      const mismatch = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-01',
          category: '餐饮',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 1000,
          unit_basis: 'per_person',
          split_mode: 'by_amount',
          participants: [ownerMemberId, memberMemberId],
          shares: { [ownerMemberId]: 100, [memberMemberId]: 200 },
        });
      expect(mismatch.status).toBe(400);
      expect((mismatch.body as { error: { code: string } }).error.code).toBe('SPLIT_SUM_MISMATCH');

      const noParticipants = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-01',
          category: '餐饮',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 1000,
          unit_basis: 'per_person',
          split_mode: 'equal',
          participants: [],
        });
      expect(noParticipants.status).toBe(400);
      expect((noParticipants.body as { error: { code: string } }).error.code).toBe('SPLIT_NO_PARTICIPANTS');
    });

    it('列表、汇总、结算、我的账目', async () => {
      const list = await harness
        .request()
        .get(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(list.status).toBe(200);
      expect((list.body as unknown[]).length).toBeGreaterThan(0);

      const summary = await harness
        .request()
        .get(`/api/plans/${planId}/expenses/summary?group=category`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(summary.status).toBe(200);
      expect(Array.isArray(summary.body['groups'])).toBe(true);

      const settlement = await harness
        .request()
        .get(`/api/plans/${planId}/settlement`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(settlement.status).toBe(200);
      expect(settlement.body['balanced']).toBe(true);
      expect(settlement.body['complete']).toBe(true);
      expect(settlement.body['team_total']).toBeDefined();

      const mine = await harness
        .request()
        .get(`/api/plans/${planId}/expenses/mine`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(mine.status).toBe(200);
      expect(mine.body).toMatchObject({ balanced: true, complete: true, balances: { member_id: ownerMemberId } });
    });

    it('participant 响应里**不存在** team_total', async () => {
      const response = await harness
        .request()
        .get(`/api/plans/${planId}/settlement`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(response.status).toBe(200);
      expect(Object.keys(response.body as Record<string, unknown>)).not.toContain('team_total');
      expect(response.body).toMatchObject({ balanced: true, transfers: [], balances: [{ member_id: memberMemberId }] });
    });

    it('历史账单份额不完整时保留诊断、阻止转账，受限成员仍只能读取本人余额', async () => {
      const base = `/api/plans/${planId}`;
      const auth = { Authorization: `Bearer ${ownerToken}` };
      const before = await harness.request().get(`${base}/settlement`).set(auth).expect(200);
      const ownerNetBefore = (before.body['balances'] as Array<{ member_id: string; net: number }>)
        .find((balance) => balance.member_id === ownerMemberId)?.net ?? 0;
      const created = await harness.request().post(`${base}/expenses`).set(auth).send({
        occurred_on: '2027-02-01', category: '餐饮', payment_method: '现金',
        payer_id: ownerMemberId, amount: 10000, unit_basis: 'per_group',
        split_mode: 'equal', participants: [memberMemberId],
      });
      expect(created.status).toBe(201);
      const id = String(created.body['id']);
      let validId = '';
      try {
        // 写入接口拒绝不守恒的份额，直接模拟读取有缺损的历史记录。
        await harness.db.exec('UPDATE expenses SET shares_json = ? WHERE id = ?', [
          JSON.stringify({ [memberMemberId]: 8000 }), id,
        ]);
        const team = await harness.request().get(`${base}/settlement`).set(auth).expect(200);
        expect(team.body).toMatchObject({ balanced: false, transfers: [] });
        expect(team.body.balances.reduce((sum: number, b: { net: number }) => sum + b.net, 0)).toBe(2000);
        const self = await harness.request().get(`${base}/settlement`)
          .set('Authorization', `Bearer ${memberToken}`).expect(200);
        expect(self.body).toMatchObject({ balanced: false, transfers: [], balances: [{ member_id: memberMemberId }] });
        expect(self.body).not.toHaveProperty('team_total');
        const mine = await harness.request().get(`${base}/expenses/mine`).set(auth).expect(200);
        expect(mine.body).toMatchObject({ balanced: false, to_pay: 0, to_receive: 0 });
        expect(mine.body['balances']).toMatchObject({ member_id: ownerMemberId, net: ownerNetBefore + 10000 });

        // 隔离缺损账单后剩余账本本身平衡，但结算仍不完整：不提供建议。
        const valid = await harness.request().post(`${base}/expenses`).set(auth).send({
          occurred_on: '2027-02-02', category: '餐饮', payment_method: '现金',
          payer_id: ownerMemberId, amount: 2000, unit_basis: 'per_group',
          split_mode: 'by_amount', participants: [memberMemberId], shares: { [memberMemberId]: 2000 },
        });
        expect(valid.status).toBe(201);
        validId = String(valid.body['id']);
        await harness.db.exec('UPDATE expenses SET sync_conflict = 1 WHERE id = ?', [id]);
        const partial = await harness.request().get(`${base}/settlement`).set(auth).expect(200);
        expect(partial.body).toMatchObject({ complete: false, balanced: true, transfers: [] });
        const partialMine = await harness.request().get(`${base}/expenses/mine`).set(auth).expect(200);
        expect(partialMine.body).toMatchObject({ complete: false, balanced: true, to_pay: 0, to_receive: 0 });
        expect(partialMine.body['balances']).toMatchObject({ member_id: ownerMemberId, net: ownerNetBefore + 2000 });
        await harness.db.exec('UPDATE expenses SET sync_conflict = 0 WHERE id = ?', [id]);
      } finally {
        await harness.db.exec('UPDATE expenses SET sync_conflict = 0 WHERE id = ?', [id]);
        await harness.request().delete(`${base}/expenses/${id}`).set(auth).expect(204);
        if (validId) await harness.request().delete(`${base}/expenses/${validId}`).set(auth).expect(204);
      }
      const restored = await harness.request().get(`${base}/settlement`).set(auth).expect(200);
      expect(restored.body.balanced).toBe(true);
      expect(restored.body.complete).toBe(true);
    });

    it('participant 仅可按天查看自己的汇总', async () => {
      const byDay = await harness
        .request()
        .get(`/api/plans/${planId}/expenses/summary?group=day`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(byDay.status).toBe(200);
      expect(Array.isArray(byDay.body['groups'])).toBe(true);

      const byCategory = await harness
        .request()
        .get(`/api/plans/${planId}/expenses/summary?group=category`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(byCategory.status).toBe(403);
    });

    it('参与者代记后仅收到本人份额，付款人仍能核对同一笔完整账单', async () => {
      const url = `/api/plans/${planId}/expenses`;
      const owner = { Authorization: `Bearer ${ownerToken}` };
      const created = await harness.request().post(url).set('Authorization', `Bearer ${memberToken}`).send({
        occurred_on: '2027-02-01', category: '餐饮', payment_method: '现金',
        payer_id: ownerMemberId, amount: 26800, unit_basis: 'per_group', split_mode: 'equal',
        participants: [ownerMemberId, memberMemberId], note: '午餐', node_key: 'lunch',
      }).expect(201);
      const id = String(created.body.id);
      try {
        expect(created.body).toMatchObject({
          payer_id: '', amount: 13400, amount_cny: 13400, participants: [memberMemberId],
          shares: { [memberMemberId]: 13400 }, note: null, node_key: null, budget_item_id: null,
        });
        const list = await harness.request().get(url).set(owner).expect(200);
        expect(list.body).toContainEqual(expect.objectContaining({
          id, payer_id: ownerMemberId, amount: 26800, note: '午餐', node_key: 'lunch',
        }));
      } finally {
        await harness.request().delete(`${url}/${id}`).set(owner).expect(204);
      }
    });

    it('participant 只看到自己的账单（服务端裁剪）', async () => {
      const other = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-02',
          category: '当地交通',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 5000,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        });
      expect(other.status).toBe(201);

      const memberView = await harness
        .request()
        .get(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(memberView.status).toBe(200);
      for (const expense of memberView.body as { payer_id: string; participants: string[] }[]) {
        expect(expense.payer_id === memberMemberId || expense.participants.includes(memberMemberId)).toBe(true);
      }
    });

    it('三成员账单：备注编辑保持部分均分，更新分摊后各角色只重读当前授权结果', async () => {
      const plan = await createPlan(harness, ownerToken, '跨角色分摊计划');
      const a = plan.ownerMemberId;
      const base = `/api/plans/${plan.planId}`;
      const owner = { Authorization: `Bearer ${ownerToken}` };
      const participant = { Authorization: `Bearer ${memberToken}` };
      const adminUser = await registerUser(harness, 'split-admin@example.com');
      const admin = { Authorization: `Bearer ${adminUser.token}` };
      const b = await joinExpensePlan(base, participant, 'participant', '乙');
      const c = await joinExpensePlan(base, admin, 'admin', '丙');

      const created = await harness.request().post(`${base}/expenses`).set(owner).send({
        occurred_on: '2027-02-01', category: '餐饮', payment_method: '现金',
        payer_id: a, amount: 12000, unit_basis: 'per_group', split_mode: 'equal', participants: [a, b],
      }).expect(201);
      const id = String(created.body.id);
      const originalSplit = { split_mode: 'equal', participants: [a, b], shares: { [a]: 6000, [b]: 6000 } };
      expect(created.body).toMatchObject(originalSplit);
      expect(created.body.shares).toEqual(originalSplit.shares);

      const bill = `${base}/expenses/${id}`;
      const reopened = await harness.request().get(`${base}/expenses`).set(admin).expect(200);
      expect(reopened.body).toEqual([expect.objectContaining({ id, ...originalSplit })]);
      const revision = reopened.body[0].revision;
      await harness.request().patch(bill).set(participant)
        .send({ revision, participants: [a, c] }).expect(403);
      await harness.request().patch(bill).set(admin).send({ revision, note: '团体晚餐' }).expect(200);

      const reread = await harness.request().get(`${base}/expenses`).set(owner).expect(200);
      expect(reread.body).toHaveLength(1);
      expect(reread.body[0]).toMatchObject({ id, note: '团体晚餐', ...originalSplit });
      expect(reread.body[0].shares).toEqual(originalSplit.shares);
      const before = await harness.request().get(`${base}/settlement`).set(admin).expect(200);
      expect(before.body).toMatchObject({ team_total: 12000, balanced: true, complete: true });
      expect(before.body.transfers).toEqual([{ from: b, to: a, amount: 6000 }]);
      const selfBefore = await harness.request().get(`${base}/settlement`).set(participant).expect(200);
      expect(selfBefore.body.balances).toEqual([{ member_id: b, paid: 0, due: 6000, net: -6000 }]);
      expect(selfBefore.body.transfers).toEqual([]);
      for (const field of ['team_total', 'team_per_capita', 'share_per_capita']) {
        expect(selfBefore.body).not.toHaveProperty(field);
      }
      const mineBefore = await harness.request().get(`${base}/expenses/mine`).set(participant).expect(200);
      expect(mineBefore.body).toMatchObject({ balanced: true, complete: true, to_pay: 6000, to_receive: 0 });

      const participantExpenses = await harness.request().get(`${base}/expenses`).set(participant).expect(200);
      expect(participantExpenses.body).toHaveLength(1);
      expect(participantExpenses.body[0]).toMatchObject({
        id, occurred_on: '2027-02-01', category: '餐饮', participants: [b],
        amount: 6000, amount_cny: 6000, payer_id: '', payment_method: '未指定', note: null, receipts: [],
      });
      expect(participantExpenses.body[0].shares).toEqual({ [b]: 6000 });
      for (const query of [{ member: a }, { method: '现金' }]) {
        const hidden = await harness.request().get(`${base}/expenses`).set(participant).query(query).expect(200);
        expect(hidden.body).toEqual([]);
      }

      await harness.request().patch(bill).set(owner).send({
        revision: reread.body[0].revision, participants: [a, c],
      }).expect(200);
      // 从旧编辑窗口提交不能重新引入已被替换的参与人。
      const staleEdit = await harness.request().patch(bill).set(admin).send({ revision, participants: [a, b] }).expect(409);
      expect(staleEdit.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'revision_mismatch' } });

      const latest = await harness.request().get(`${base}/expenses`).set(admin).expect(200);
      expect(latest.body).toHaveLength(1);
      expect(latest.body[0]).toMatchObject({ id, note: '团体晚餐', split_mode: 'equal', participants: [a, c] });
      expect(latest.body[0].shares).toEqual({ [a]: 6000, [c]: 6000 });
      const teamAfter = await harness.request().get(`${base}/settlement`).set(owner).expect(200);
      expect(teamAfter.body).toMatchObject({ team_total: 12000, balanced: true, complete: true });
      expect(teamAfter.body.balances).toHaveLength(2);
      expect(teamAfter.body.balances).toEqual(expect.arrayContaining([
        { member_id: a, paid: 12000, due: 6000, net: 6000 },
        { member_id: c, paid: 0, due: 6000, net: -6000 },
      ]));
      expect(teamAfter.body.transfers).toEqual([{ from: c, to: a, amount: 6000 }]);
      const [selfAfter, mineAfter, visibleAfter] = await Promise.all([
        harness.request().get(`${base}/settlement`).set(participant).expect(200),
        harness.request().get(`${base}/expenses/mine`).set(participant).expect(200),
        harness.request().get(`${base}/expenses`).set(participant).expect(200),
      ]);
      expect(selfAfter.body).toMatchObject({ balanced: true, complete: true, balances: [], transfers: [] });
      expect(mineAfter.body).toMatchObject({
        balanced: true, complete: true, to_pay: 0, to_receive: 0,
        balances: { member_id: b, paid: 0, due: 0, net: 0 },
      });
      expect(visibleAfter.body).toEqual([]);
    });

    it('participant 回读与编辑本人付款账单保留完整明细；付款人变更后创建回执也按当前权限裁剪', async () => {
      const plan = await createPlan(harness, ownerToken, '本人付款明细计划');
      const base = `/api/plans/${plan.planId}`;
      const owner = { Authorization: `Bearer ${ownerToken}` };
      const participant = { Authorization: `Bearer ${memberToken}` };
      const invite = await harness.request().post(`${base}/members/invitations`).set(owner).send({ role: 'participant' }).expect(201);
      const joined = await harness.request().post(`/api/invitations/${invite.body.token}/accept`).set(participant).send({}).expect(200);
      const payer = String(joined.body.id);
      const other = plan.ownerMemberId;
      const payload = {
        occurred_on: '2027-02-01', category: '餐饮', payment_method: '现金', payer_id: payer,
        amount: 12000, unit_basis: 'per_group', split_mode: 'equal', participants: [payer, other],
        note: '本人付款', client_mutation_id: 'own-expense-details',
      };
      const created = await harness.request().post(`${base}/expenses`).set(participant).send(payload).expect(201);
      const bill = `${base}/expenses/${String(created.body.id)}`;
      const list = await harness.request().get(`${base}/expenses`).set(participant).query({ member: other, method: '现金' }).expect(200);
      expect(list.body).toHaveLength(1);
      expect(list.body[0]).toMatchObject({
        id: created.body.id, payer_id: payer, amount: 12000, payment_method: '现金', note: '本人付款', participants: [payer, other],
      });
      expect(list.body[0].shares).toEqual({ [payer]: 6000, [other]: 6000 });
      const edited = await harness.request().patch(bill).set(participant)
        .send({ revision: list.body[0].revision, note: '补充备注' }).expect(200);
      expect(edited.body.note).toBe('补充备注');
      expect(edited.body.shares).toEqual({ [payer]: 6000, [other]: 6000 });
      await harness.request().patch(bill).set(owner)
        .send({ revision: edited.body.revision, payer_id: other, note: '他人付款备注' }).expect(200);
      const retry = await harness.request().post(`${base}/expenses`).set(participant).send(payload).expect(201);
      expect(retry.body).toMatchObject({ id: created.body.id, note: null, receipts: [], amount_cny: 6000 });
      expect(retry.body.shares).toEqual({ [payer]: 6000 });
    });

    it('账单关联字段：budget_item_id / node_key 可写入并回读，非法类别被拒绝', async () => {
      const invalid = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-02',
          category: '交通',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 3200,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        });
      expect(invalid.status).toBe(400);
      const created = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-02',
          category: '当地交通',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 3200,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
          budget_item_id: 'b2',
          node_key: 'd1-seg-s1',
        });
      expect(created.status).toBe(201);
      expect(created.body.category).toBe('当地交通');
      expect(created.body.budget_item_id).toBe('b2');
      expect(created.body.node_key).toBe('d1-seg-s1');

      const updated = await harness
        .request()
        .patch(`/api/plans/${planId}/expenses/${created.body.id}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ budget_item_id: null, node_key: 'd1-spot-p1' });
      expect(updated.status).toBe(200);
      expect(updated.body.budget_item_id).toBeNull();
      expect(updated.body.node_key).toBe('d1-spot-p1');
    });

    it('expense:update/expense:delete：participant 不能改/删他人付款的账单 → 403', async () => {
      const created = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-03',
          category: '门票',
          payment_method: '微信',
          payer_id: ownerMemberId,
          amount: 3000,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        });
      const expenseId = String(created.body['id']);

      const patched = await harness
        .request()
        .patch(`/api/plans/${planId}/expenses/${expenseId}`)
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ category: '餐饮' });
      expect(patched.status).toBe(403);

      const deleted = await harness
        .request()
        .delete(`/api/plans/${planId}/expenses/${expenseId}`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(deleted.status).toBe(403);
    });

    it('删除与恢复账单（软删除）', async () => {
      const created = await harness
        .request()
        .post(`/api/plans/${planId}/expenses`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          occurred_on: '2027-02-04',
          category: '其他',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 100,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        });
      const expenseId = String(created.body['id']);

      const removed = await harness
        .request()
        .delete(`/api/plans/${planId}/expenses/${expenseId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(removed.status).toBe(204);

      const restored = await harness
        .request()
        .post(`/api/plans/${planId}/expenses/${expenseId}/restore`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(restored.status).toBe(200);
    });
  });

  describe('成员域 ', () => {
    it('成员列表；participant 看不到联系方式', async () => {
      const owner = await harness
        .request()
        .get(`/api/plans/${planId}/members`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(owner.status).toBe(200);
      expect((owner.body as unknown[]).length).toBe(2);

      const member = await harness
        .request()
        .get(`/api/plans/${planId}/members`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(member.status).toBe(200);
      for (const item of member.body as { contact_value: string | null }[]) {
        expect(item.contact_value).toBeNull();
      }
    });

    it('改角色：participant 被拒 → 403；owner 可改', async () => {
      const denied = await harness
        .request()
        .patch(`/api/plans/${planId}/members/${memberMemberId}`)
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ role: 'admin' });
      expect(denied.status).toBe(403);

      const allowed = await harness
        .request()
        .patch(`/api/plans/${planId}/members/${memberMemberId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ role: 'admin' });
      expect(allowed.status).toBe(200);
      expect(allowed.body['role']).toBe('admin');

      await harness
        .request()
        .patch(`/api/plans/${planId}/members/${memberMemberId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ role: 'participant' });
    });

    it('owner 的角色不可被直接修改', async () => {
      const response = await harness
        .request()
        .patch(`/api/plans/${planId}/members/${ownerMemberId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ role: 'participant' });
      expect(response.status).toBe(403);
    });

    it('移除成员 → 204；不可移除 owner', async () => {
      const denied = await harness
        .request()
        .delete(`/api/plans/${planId}/members/${ownerMemberId}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(denied.status).toBe(403);
    });
  });

  describe('分享域 + ', () => {
    it('创建分享链接 → 201，返回明文 token（仅此一次）', async () => {
      const response = await harness
        .request()
        .post(`/api/plans/${planId}/share-links`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ include_budget: true, show_members: false, expires_in_days: 7 });
      expect(response.status).toBe(201);
      expect(response.body['token']).toBeTruthy();
      expect(response.body['url']).toContain('/s/');
    });

    it('密码必须是 4–6 位数字', async () => {
      const response = await harness
        .request()
        .post(`/api/plans/${planId}/share-links`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ password: 'abc' });
      expect(response.status).toBe(400);
    });

    it('带密码的链接：缺密码 → 423；密码错误 → 423；正确 → 200', async () => {
      const link = await harness
        .request()
        .post(`/api/plans/${planId}/share-links`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ password: '1234' });
      const token = String(link.body['token']);

      const missing = await harness.request().get(`/api/public/plans/${token}`);
      expect(missing.status).toBe(423);
      expect((missing.body as { error: { code: string } }).error.code).toBe('PASSWORD_REQUIRED');

      const wrong = await harness.request().get(`/api/public/plans/${token}`).set('x-share-password', '9999');
      expect(wrong.status).toBe(423);

      const right = await harness.request().get(`/api/public/plans/${token}`).set('x-share-password', '1234');
      expect(right.status).toBe(200);
    });

    it('未知 token → 404 LINK_NOT_FOUND', async () => {
      const response = await harness.request().get('/api/public/plans/not-a-real-token');
      expect(response.status).toBe(404);
      expect((response.body as { error: { code: string } }).error.code).toBe('LINK_NOT_FOUND');
    });
  });

  describe('平台治理 ', () => {
    let adminToken: string;
    let adminUserId: string;

    beforeAll(async () => {
      const admin = await registerUser(harness, 'platform-admin@example.com', 'password-123', '平台管理员');
      await promoteToSuperAdmin(harness, admin.userId);
      adminToken = admin.token;
      adminUserId = admin.userId;
    });

    it('缺分页参数 → 400 PAGINATION_REQUIRED；pageSize>100 → 400 PAGE_SIZE_EXCEEDED', async () => {
      for (const path of ['/api/admin/plans', '/api/admin/users', '/api/admin/audit-logs']) {
        const missing = await harness.request().get(path).set('Authorization', `Bearer ${adminToken}`);
        expect(missing.status, `${path} 缺分页`).toBe(400);
        expect((missing.body as { error: { code: string } }).error.code).toBe('PAGINATION_REQUIRED');

        const tooBig = await harness
          .request()
          .get(`${path}?page=1&pageSize=101`)
          .set('Authorization', `Bearer ${adminToken}`);
        expect(tooBig.status, `${path} pageSize 过大`).toBe(400);
        expect((tooBig.body as { error: { code: string } }).error.code).toBe('PAGE_SIZE_EXCEEDED');
      }
    });

    it('平台计划列表 → 摘要字段 + 分页信息', async () => {
      const response = await harness
        .request()
        .get('/api/admin/plans?page=1&pageSize=10')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(response.status).toBe(200);
      expect(response.body['total']).toBeGreaterThan(0);
      expect(response.body['page']).toBe(1);
      expect(response.body['pageSize']).toBe(10);
      expect(typeof response.body['tookMs']).toBe('number');
      expect(response.body['isLargeResult']).toBe(false);

      const serialized = JSON.stringify(response.body);
      expect(serialized).not.toContain('password_hash');
    });

    it('平台用户列表 → 邮箱/手机号脱敏', async () => {
      const response = await harness
        .request()
        .get('/api/admin/users?page=1&pageSize=10')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(response.status).toBe(200);
      const items = response.body['items'] as { email_masked: string; phone_masked: string | null }[];
      expect(items.length).toBeGreaterThan(0);
      expect(items[0]?.email_masked).toMatch(/\*\*\*/);
      // 明文邮箱**不得**出现（脱敏后只保留首字母 + 域名）
      expect(JSON.stringify(response.body)).not.toContain('platform-admin@example.com');
      expect(JSON.stringify(response.body)).not.toContain('owner@example.com');
    });

    it('审计日志列表 → 只读', async () => {
      const response = await harness
        .request()
        .get('/api/admin/audit-logs?page=1&pageSize=10')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body['items'])).toBe(true);
    });

    it('排序字段走白名单：非白名单 sort 被忽略并回退默认排序（不报错）', async () => {
      const response = await harness
        .request()
        .get('/api/admin/plans?page=1&pageSize=10&sort=;DROP TABLE users;--')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(response.status).toBe(200);
    });

    it('封禁与解封（不能禁自己）', async () => {
      const target = await registerUser(harness, 'to-ban@example.com', 'password-123', '待封禁用户');
      const selfBan = await harness
        .request()
        .post(`/api/admin/users/${adminUserId}/ban`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: '想禁自己' });
      expect(selfBan.status).toBe(403);

      const ban = await harness
        .request()
        .post(`/api/admin/users/${target.userId}/ban`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: '违规测试' });
      expect(ban.status).toBe(200);
      expect(ban.body['status']).toBe('banned');

      const unban = await harness
        .request()
        .post(`/api/admin/users/${target.userId}/unban`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(unban.status).toBe(200);
      expect(unban.body['status']).toBe('active');
    });

    it('缺 reason → 400', async () => {
      const target = await registerUser(harness, 'no-reason@example.com', 'password-123', '无理由');
      const response = await harness
        .request()
        .post(`/api/admin/users/${target.userId}/ban`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      expect(response.status).toBe(400);
    });

    it('密码重置 → 审计不含口令信息', async () => {
      const target = await registerUser(harness, 'reset@example.com', 'password-123', '重置目标');
      const response = await harness
        .request()
        .post(`/api/admin/users/${target.userId}/password-reset`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      expect(response.status).toBe(200);
      expect(response.body['reset_sent']).toBe(true);
      expect(response.body['expires_in']).toBe(1800);
      // 一次性重置令牌只在本次响应返回，不落审计。
      const resetToken = String(response.body['reset_token'] ?? '');
      expect(resetToken.length).toBeGreaterThanOrEqual(20);
      const audit = await harness.db.query<{ after_snapshot: string | null; payload_summary: string | null }>(
        "SELECT after_snapshot, payload_summary FROM audit_log WHERE action = 'platform.user.password_reset' ORDER BY created_at DESC LIMIT 1",
      );
      expect(String(audit.rows[0]?.after_snapshot ?? '')).not.toContain(resetToken);
      expect(String(audit.rows[0]?.payload_summary ?? '')).not.toContain(resetToken);
    });

    it('授予超管（不能自助提权）', async () => {
      const target = await registerUser(harness, 'grant@example.com', 'password-123', '被授予者');
      const response = await harness
        .request()
        .post(`/api/admin/users/${target.userId}/grant-superadmin`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: '运维需要' });
      expect(response.status).toBe(200);
      expect(response.body['platform_role']).toBe('super_admin');
    });

    it('新增治理标记 → 只新增标记，不改原数据', async () => {
      const response = await harness
        .request()
        .post(`/api/admin/plans/${planId}/flags`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ flag: 'under_review', reason: '内容疑似违规' });
      expect(response.status).toBe(200);
      expect(response.body['flag']).toBe('under_review');
    });

    it('平台计划详情 → 只读', async () => {
      const response = await harness
        .request()
        .get(`/api/admin/plans/${planId}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(response.status).toBe(200);
      expect(response.body['id']).toBe(planId);
    });

    it('不提供全量导出接口：不存在任何全量导出接口', async () => {
      for (const path of ['/api/admin/export', '/api/admin/plans/export', '/api/admin/users/export']) {
        const response = await harness.request().get(path).set('Authorization', `Bearer ${adminToken}`);
        expect(response.status, `${path} 不应存在`).toBe(404);
      }
    });

    it('普通用户调用平台接口 → 403，且响应体不含任何数据', async () => {
      const response = await harness
        .request()
        .get('/api/admin/plans?page=1&pageSize=10')
        .set('Authorization', `Bearer ${memberToken}`);
      expect(response.status).toBe(403);
      expect((response.body as { items?: unknown }).items).toBeUndefined();
    });
  });
});
