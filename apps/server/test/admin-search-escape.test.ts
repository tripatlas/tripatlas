import { describe, expect, it } from 'vitest';

import { createHarness, createPlan, promoteToSuperAdmin, registerUser, type Harness } from './helpers/harness.js';

async function adminTokenFor(harness: Harness): Promise<string> {
  const { userId } = await registerUser(harness, 'admin-escape@example.com', 'password-123', 'Admin Escape');
  await promoteToSuperAdmin(harness, userId);
  return harness.login('admin-escape@example.com', 'password-123');
}

describe('管理端搜索 LIKE 转义与 ESCAPE', () => {
  it('用户、计划与审计日志搜索把 % / _ / \\ 按字面字符匹配', async () => {
    const harness = await createHarness();
    try {
      const adminToken = await adminTokenFor(harness);
      await registerUser(harness, 'percent-user@example.com', 'password-123', 'Percent%User');
      await registerUser(harness, 'underscore-user@example.com', 'password-123', 'Under_Score');
      await registerUser(harness, 'backslash-user@example.com', 'password-123', 'Back\\Slash');
      await registerUser(harness, 'plain-user@example.com', 'password-123', 'Plain User');

      await createPlan(harness, adminToken, '100%行程');
      await createPlan(harness, adminToken, 'a_b行程');
      await createPlan(harness, adminToken, 'c\\d行程');
      await createPlan(harness, adminToken, '普通行程');

      const searchUsers = async (q: string) => {
        const response = await harness
          .request()
          .get('/api/admin/users')
          .query({ page: 1, pageSize: 50, q })
          .set('Authorization', `Bearer ${adminToken}`);
        expect(response.status).toBe(200);
        return response.body as { items: Array<{ display_name: string }>; total: number };
      };
      const percentUsers = await searchUsers('%');
      expect(percentUsers.total).toBe(1);
      expect(percentUsers.items.map((item) => item.display_name)).toEqual(['Percent%User']);
      const underscoreUsers = await searchUsers('_');
      expect(underscoreUsers.total).toBe(1);
      expect(underscoreUsers.items.map((item) => item.display_name)).toEqual(['Under_Score']);
      const backslashUsers = await searchUsers('\\');
      expect(backslashUsers.total).toBe(1);
      expect(backslashUsers.items.map((item) => item.display_name)).toEqual(['Back\\Slash']);
      expect((await searchUsers('%%')).total).toBe(0);
      expect((await searchUsers('%_')).total).toBe(0);

      const searchPlans = async (q: string) => {
        const response = await harness
          .request()
          .get('/api/admin/plans')
          .query({ page: 1, pageSize: 50, q })
          .set('Authorization', `Bearer ${adminToken}`);
        expect(response.status).toBe(200);
        return response.body as { items: Array<{ name: string }>; total: number };
      };
      const percentPlans = await searchPlans('%');
      expect(percentPlans.total).toBe(1);
      expect(percentPlans.items.map((item) => item.name)).toEqual(['100%行程']);
      const underscorePlans = await searchPlans('_');
      expect(underscorePlans.total).toBe(1);
      expect(underscorePlans.items.map((item) => item.name)).toEqual(['a_b行程']);
      const backslashPlans = await searchPlans('\\');
      expect(backslashPlans.total).toBe(1);
      expect(backslashPlans.items.map((item) => item.name)).toEqual(['c\\d行程']);
      expect((await searchPlans('%%')).total).toBe(0);

      const searchAuditActions = async (action: string) => {
        const response = await harness
          .request()
          .get('/api/admin/audit-logs')
          .query({ page: 1, pageSize: 100, action })
          .set('Authorization', `Bearer ${adminToken}`);
        expect(response.status).toBe(200);
        return response.body as { items: Array<{ action: string }>; total: number };
      };
      const literalPrefix = await searchAuditActions('platform.user.list');
      expect(literalPrefix.total).toBeGreaterThan(0);
      expect(literalPrefix.items.every((item) => item.action.startsWith('platform.user.list'))).toBe(true);
      expect((await searchAuditActions('%')).total).toBe(0);
      expect((await searchAuditActions('platform.user._ist')).total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });
});
