/**
 * 超级管理员的默认禁止项 + 强制写审计（超管的默认禁止项 / 审计日志强制写入）。
 *
 * 覆盖：
 * - 非超管访问平台管理接口 → 403 且**写审计**；
 * - 超管自助提权 → 403 `SELF_ELEVATION_FORBIDDEN` 且写审计；
 * - 超管修改他人账单金额 → 403 `SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION` 且写审计；
 * - 超管代替用户支付 → 403 `SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT` 且写审计；
 * - 超管删除他人分享链接 → 403 `SUPER_ADMIN_FORBIDDEN_SHARE_DELETE` 且写审计；
 * - 最后一个超管不可被回收 → 403 `LAST_SUPER_ADMIN_PROTECTED` 且写审计；
 * - 超管成功操作也写审计（`platform.user.list` 等）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

/** 读取审计表中指定 action 前缀的记录。 */
async function auditRows(harness: Harness, actionLike: string): Promise<{ action: string; result: string; reason: string | null }[]> {
  const { rows } = await harness.db.query<{ action: string; result: string; reason: string | null }>(
    'SELECT action, result, reason FROM audit_log WHERE action LIKE ? ORDER BY created_at ASC, id ASC',
    [`${actionLike}%`],
  );
  return rows;
}

describe('超级管理员禁止项与强制审计（超管的默认禁止项 / 审计日志强制写入）', () => {
  let harness: Harness;
  let adminToken: string;
  let adminUserId: string;
  let userToken: string;
  let planId: string;
  let ownerMemberId: string;
  let expenseId: string;
  let shareLinkId: string;

  beforeAll(async () => {
    harness = await createHarness();
    const admin = await registerUser(harness, 'admin@example.com', 'password-123', '平台管理员');
    adminToken = admin.token;
    adminUserId = admin.userId;
    await promoteToSuperAdmin(harness, adminUserId);

    const normal = await registerUser(harness, 'normal@example.com', 'password-123', '普通用户甲');
    userToken = normal.token;

    const plan = await createPlan(harness, userToken, '他人的旅行计划');
    planId = plan.planId;
    ownerMemberId = plan.ownerMemberId;

    // 造一笔账单与一个分享链接（由普通用户创建）
    const expense = await harness
      .request()
      .post(`/api/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({
        occurred_on: '2027-02-01',
        category: '住宿',
        payment_method: '微信',
        payer_id: ownerMemberId,
        amount: 120000,
        unit_basis: 'per_group',
        split_mode: 'equal',
        participants: [ownerMemberId],
      });
    expenseId = String(expense.body['id']);

    const link = await harness
      .request()
      .post(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({});
    shareLinkId = String(link.body['id']);
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  it('非超管访问平台管理接口 → 403，且尝试本身被写审计', async () => {
    const response = await harness.request().get('/api/admin/users?page=1&pageSize=10').set('Authorization', `Bearer ${userToken}`);
    expect(response.status).toBe(403);
    expect((response.body as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const rows = await auditRows(harness, 'platform.access.denied');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.result).toBe('denied');
  });

  it('超管自助提权 → 403 SELF_ELEVATION_FORBIDDEN，且写审计', async () => {
    const response = await harness
      .request()
      .post(`/api/admin/users/${adminUserId}/grant-superadmin`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '想给自己提权' });
    expect(response.status).toBe(403);
    expect((response.body as { error: { details: { forbidden_code: string } } }).error.details.forbidden_code).toBe(
      'SELF_ELEVATION_FORBIDDEN',
    );

    const rows = await auditRows(harness, 'platform.user.grant_superadmin');
    expect(rows.some((row) => row.action.endsWith('_denied') && row.result === 'denied')).toBe(true);
  });

  it('超管修改他人账单金额 → 403 SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION，且写审计', async () => {
    const response = await harness
      .request()
      .patch(`/api/admin/plans/${planId}/expenses/${expenseId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 1 });
    expect(response.status).toBe(403);
    expect((response.body as { error: { details: { forbidden_code: string } } }).error.details.forbidden_code).toBe(
      'SUPER_ADMIN_FORBIDDEN_AMOUNT_MUTATION',
    );

    const rows = await auditRows(harness, 'platform.expense.amount_update');
    expect(rows.some((row) => row.action.endsWith('_denied') && row.result === 'denied')).toBe(true);
  });

  it('超管代替用户支付 → 403 SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT，且写审计', async () => {
    const response = await harness
      .request()
      .post(`/api/admin/plans/${planId}/expenses`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ payer_id: ownerMemberId, amount: 100 });
    expect(response.status).toBe(403);
    expect((response.body as { error: { details: { forbidden_code: string } } }).error.details.forbidden_code).toBe(
      'SUPER_ADMIN_FORBIDDEN_PAYMENT_ACT',
    );

    const rows = await auditRows(harness, 'platform.expense.payment_act');
    expect(rows.some((row) => row.action.endsWith('_denied') && row.result === 'denied')).toBe(true);
  });

  it('超管删除他人分享链接 → 403 SUPER_ADMIN_FORBIDDEN_SHARE_DELETE，且写审计', async () => {
    const response = await harness
      .request()
      .delete(`/api/admin/plans/${planId}/share-links/${shareLinkId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(403);
    expect((response.body as { error: { details: { forbidden_code: string } } }).error.details.forbidden_code).toBe(
      'SUPER_ADMIN_FORBIDDEN_SHARE_DELETE',
    );

    const rows = await auditRows(harness, 'platform.share_link.delete');
    expect(rows.some((row) => row.action.endsWith('_denied') && row.result === 'denied')).toBe(true);

    // 分享链接本身**仍然存在**（可撤销、不可删记录）
    const links = await harness
      .request()
      .get(`/api/plans/${planId}/share-links`)
      .set('Authorization', `Bearer ${userToken}`);
    expect((links.body as { id: string }[]).some((item) => item.id === shareLinkId)).toBe(true);
  });

  it('超管成功操作也写审计（查询本身被记录）', async () => {
    const response = await harness
      .request()
      .get('/api/admin/users?page=1&pageSize=10')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(200);

    const rows = await auditRows(harness, 'platform.user.list');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.result === 'success')).toBe(true);
  });

  it('平台计划 / 用户列表：分页用 pageSize，当前超管与计划都在列表里', async () => {
    const plans = await harness
      .request()
      .get('/api/admin/plans?page=1&pageSize=10')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(plans.status).toBe(200);
    const planItems = plans.body['items'] as Array<{
      id: string;
      name: string;
      owner: { id: string; display_name: string };
    }>;
    const plan = planItems.find((item) => item.id === planId);
    expect(plan).toBeDefined();
    expect(plan?.owner.id).toBeTruthy();
    expect(plan?.owner.display_name).toBe('普通用户甲');

    const users = await harness
      .request()
      .get('/api/admin/users?page=1&pageSize=10')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(users.status).toBe(200);
    const userItems = users.body['items'] as Array<{ id: string; display_name: string }>;
    expect(userItems.some((item) => item.id === adminUserId)).toBe(true);
    expect(userItems.some((item) => item.id === adminUserId && item.display_name === '平台管理员')).toBe(true);
  });

  it('审计日志返回操作者昵称（不是一串 user id）', async () => {
    const response = await harness
      .request()
      .get('/api/admin/audit-logs?page=1&pageSize=10')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(200);
    const items = response.body['items'] as Array<{
      actor_user_id: string;
      actor_display_name: string;
      action: string;
    }>;
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((item) => item.actor_display_name === '平台管理员')).toBe(true);
    expect(items.every((item) => item.actor_display_name !== '')).toBe(true);
  });

  it('平台列表缺少 pageSize → 400 PAGINATION_REQUIRED（前端已统一传 pageSize）', async () => {
    const response = await harness
      .request()
      .get('/api/admin/plans?page=1&page_size=20')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(400);
    expect((response.body as { error: { code: string } }).error.code).toBe('PAGINATION_REQUIRED');
  });

  it('最后一个超管不可被回收 → 403 LAST_SUPER_ADMIN_PROTECTED，且写审计', async () => {
    const other = await registerUser(harness, 'admin2@example.com', 'password-123', '平台管理员二号');
    await promoteToSuperAdmin(harness, other.userId);

    const response = await harness
      .request()
      .post(`/api/admin/users/${other.userId}/revoke-superadmin`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '回收测试' });
    expect(response.status).toBe(200); // 还有两个超管 → 允许回收

    // 现在只剩一个超管 → 不可再回收
    const last = await harness
      .request()
      .post(`/api/admin/users/${adminUserId}/revoke-superadmin`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: '回收最后一个' });
    expect(last.status).toBe(403);
    expect((last.body as { error: { code: string } }).error.code).toBe('LAST_SUPER_ADMIN_PROTECTED');

    const rows = await auditRows(harness, 'platform.user.revoke_superadmin');
    expect(rows.some((row) => row.action.endsWith('_denied'))).toBe(true);
  });

  it('超管**不出现在任何旅行的成员列表**（平台级角色与计划级角色分表正交）', async () => {
    const members = await harness
      .request()
      .get(`/api/plans/${planId}/members`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(members.status).toBe(200);
    const ids = (members.body as { id: string }[]).map((member) => member.id);
    expect(ids).not.toContain(adminUserId);
    expect((members.body as { id: string }[]).length).toBe(1);
  });

  it('超管访问他人计划详情走 /api/admin 专用路由（只读）', async () => {
    const response = await harness
      .request()
      .get(`/api/admin/plans/${planId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(response.status).toBe(200);
    expect(response.body['id']).toBe(planId);
  });
});
