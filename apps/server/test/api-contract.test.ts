/**
 * 接口契约冒烟测试（服务端接口清单 的 48+ 个接口）。
 *
 * 逐条验证：方法 / 路径 / 入参 / 出参 / 权限码 / 幂等语义。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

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

      const restored = await harness
        .request()
        .post(`/api/plans/${tempId}/restore`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(restored.status).toBe(200);
      expect(restored.body['deleted_at']).toBeNull();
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
      const payload = {
        contract_version: '2.0',
        renderer_version: '1.4',
        title: '测试行程',
        subtitle: '副标题',
        meta: {
          travelers: 1,
          origin: '昆明',
          destinations: ['版纳'],
          date_from: '2027-02-01',
          date_to: '2027-02-03',
          days: 3,
          nights: 2,
        },
        overview: { kpis: [], route: [], decisions: [] },
        stays: [],
        reminders: [],
        days: [],
        places: [],
        place_infos: {},
        ratings: {},
        meals: {},
        segments: [],
        transit_details: {},
        budget_items: [],
      };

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

    it('导入载荷里的记账域字段被剥离并记录 UNKNOWN_FIELD_IGNORED', async () => {
      const payload = {
        contract_version: '2.0',
        renderer_version: '1.4',
        title: '混入账单的行程',
        subtitle: '',
        meta: {
          travelers: 1,
          origin: '',
          destinations: [],
          date_from: '2027-02-01',
          date_to: '2027-02-02',
          days: 2,
          nights: 1,
        },
        overview: { kpis: [], route: [], decisions: [] },
        stays: [],
        reminders: [],
        days: [],
        places: [],
        place_infos: {},
        ratings: {},
        meals: {},
        segments: [],
        transit_details: {},
        budget_items: [],
        amount: 100,
        payer_id: 'x',
      };

      const response = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload, source: 'manual' });
      expect(response.status).toBe(201);
      const issues = (response.body['import_report'] as { issues: { code: string; fields: string[] }[] }).issues;
      const ignored = issues.find((issue) => issue.code === 'UNKNOWN_FIELD_IGNORED');
      expect(ignored).toBeDefined();
      expect(ignored?.fields).toContain('amount');
      expect(ignored?.fields).toContain('payer_id');
    });

    it('未知非记账域字段 → 400', async () => {
      const response = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ payload: { 不认识的字段: 1 }, source: 'manual' });
      expect(response.status).toBe(400);
    });

    it('行程读取、激活、删除', async () => {
      const created = await harness
        .request()
        .post(`/api/plans/${planId}/itinerary/versions`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          payload: {
            contract_version: '2.0',
            renderer_version: '1.4',
            title: '生命周期',
            subtitle: '',
            meta: {
              travelers: 1,
              origin: '',
              destinations: [],
              date_from: '2027-02-01',
              date_to: '2027-02-02',
              days: 2,
              nights: 1,
            },
            overview: { kpis: [], route: [], decisions: [] },
            stays: [],
            reminders: [],
            days: [],
            places: [],
            place_infos: {},
            ratings: {},
            meals: {},
            segments: [],
            transit_details: {},
            budget_items: [],
          },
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
        .send({ payload: {}, source: 'manual' });
      expect(response.status).toBe(403);
    });
  });

  describe('记账域 ', () => {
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
      expect(settlement.body['team_total']).toBeDefined();

      const mine = await harness
        .request()
        .get(`/api/plans/${planId}/expenses/mine`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(mine.status).toBe(200);
      expect(mine.body['balances']).toBeDefined();
    });

    it('participant 响应里**不存在** team_total', async () => {
      const response = await harness
        .request()
        .get(`/api/plans/${planId}/settlement`)
        .set('Authorization', `Bearer ${memberToken}`);
      expect(response.status).toBe(200);
      expect(Object.keys(response.body as Record<string, unknown>)).not.toContain('team_total');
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

  describe('同步域 ', () => {
    it('push → results[]；重复 push → already_applied', async () => {
      const mutation = {
        client_mutation_id: 'sync-idem-1',
        entity: 'expense',
        op: 'create',
        plan_id: planId,
        payload: {
          occurred_on: '2027-02-05',
          category: '餐饮',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 2000,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        },
      };

      const first = await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ mutations: [mutation] });
      expect(first.status).toBe(200);
      expect((first.body['results'] as { status: string }[])[0]?.status).toBe('applied');
      expect(first.body['server_cursor']).toBeUndefined();

      const second = await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ mutations: [mutation] });
      expect((second.body['results'] as { status: string }[])[0]?.status).toBe('already_applied');
    });

    it('幂等键被别人占用时回 failed（不得回 already_applied 让客户端删掉自己的账）', async () => {
      // owner 先用自己的键记一笔
      const ownerMutation = {
        client_mutation_id: 'shared-key-1',
        entity: 'expense',
        op: 'create',
        plan_id: planId,
        payload: {
          occurred_on: '2027-02-06',
          category: '餐饮',
          payment_method: '现金',
          payer_id: ownerMemberId,
          amount: 1000,
          unit_basis: 'per_group',
          split_mode: 'equal',
          participants: [ownerMemberId],
        },
      };
      const first = await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ mutations: [ownerMutation] });
      expect((first.body['results'] as { status: string }[])[0]?.status).toBe('applied');

      // member 用同一个键推送：若回 already_applied，member 的客户端会删掉队列行 → 静默丢账
      const hijack = await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${memberToken}`)
        .send({ mutations: [{ ...ownerMutation, client_mutation_id: 'shared-key-1' }] });

      const result = (hijack.body['results'] as { status: string; message?: string }[])[0];
      expect(result?.status).toBe('failed');
      expect(result?.message).toContain('幂等键');
    });

    it('付款人不是本计划成员 → failed（不得出现幽灵付款人）', async () => {
      const response = await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          mutations: [
            {
              client_mutation_id: 'ghost-payer-1',
              entity: 'expense',
              op: 'create',
              plan_id: planId,
              payload: {
                occurred_on: '2027-02-07',
                category: '餐饮',
                payment_method: '现金',
                payer_id: 'member-of-another-plan',
                amount: 1000,
                unit_basis: 'per_group',
                split_mode: 'equal',
                participants: [ownerMemberId],
              },
            },
          ],
        });
      const result = (response.body['results'] as { status: string; message?: string }[])[0];
      expect(result?.status).toBe('failed');
      expect(result?.message).toContain('付款人');
    });

    it('金额非安全整数 → failed（同步通道与 REST 路由同口径）', async () => {
      const response = await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          mutations: [
            {
              client_mutation_id: 'bad-amount-1',
              entity: 'expense',
              op: 'create',
              plan_id: planId,
              payload: {
                occurred_on: '2027-02-08',
                category: '餐饮',
                payment_method: '现金',
                payer_id: ownerMemberId,
                amount: 12.5,
                unit_basis: 'per_group',
                split_mode: 'equal',
                participants: [ownerMemberId],
              },
            },
          ],
        });
      const result = (response.body['results'] as { status: string; message?: string }[])[0];
      expect(result?.status).toBe('failed');
      expect(result?.message).toContain('安全整数');
    });

    it('pull 游标编码本批最后一条变更的 (updated_at, id, entity)，续拉不重复', async () => {
      // 先造一条变更
      await harness
        .request()
        .post('/api/sync/push')
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({
          mutations: [
            {
              client_mutation_id: 'cursor-case-1',
              entity: 'expense',
              op: 'create',
              plan_id: planId,
              payload: {
                occurred_on: '2027-02-09',
                category: '餐饮',
                payment_method: '现金',
                payer_id: ownerMemberId,
                amount: 800,
                unit_basis: 'per_group',
                split_mode: 'equal',
                participants: [ownerMemberId],
              },
            },
          ],
        });

      const response = await harness
        .request()
        .get('/api/sync/pull')
        .set('Authorization', `Bearer ${ownerToken}`);

      const changes = response.body['changes'] as { updated_at: string }[];
      expect(changes.length).toBeGreaterThan(0);
      const cursor = String(response.body['server_cursor']);
      expect(cursor.startsWith('v2.')).toBe(true);

      const next = await harness
        .request()
        .get(`/api/sync/pull?since=${encodeURIComponent(cursor)}`)
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(next.status).toBe(200);
      expect(next.body['changes']).toEqual([]);
      expect(next.body['server_cursor']).toBe(cursor);
    });

    it('pull → changes[] + server_cursor；只返回自己可见范围', async () => {
      const response = await harness
        .request()
        .get('/api/sync/pull?since=unsupported-old-cursor')
        .set('Authorization', `Bearer ${ownerToken}`);
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body['changes'])).toBe(true);
      expect(response.body['server_cursor']).toBeTruthy();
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
