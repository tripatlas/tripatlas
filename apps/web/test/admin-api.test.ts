/**
 * 平台管理接口的传输层归一化。
 * ---------------------------------------------------------------
 * 服务端分页参数是 `pageSize`、列表字段是 `name/owner/...`；
 * 前端 DTO 是 `page_size/title/owner_display_name/...`。
 * 这里锁住「改名」发生在传输层，避免页面拿到一堆 undefined 而显示空表。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminApi } from '../src/services/http/admin';

/** 伪造一次 200 JSON 响应。 */
function mockFetch(payload: unknown): ReturnType<typeof vi.fn> {
  const spy = vi.fn(async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('平台管理接口映射', () => {
  it('分页参数直接使用 pageSize，计划字段 server DTO → web DTO', async () => {
    const spy = mockFetch({
      items: [
        {
          id: 'plan-1',
          name: '西南环线',
          owner: { id: 'user-1', display_name: '管理员', email_masked: 'a***@example.com' },
          member_count: 3,
          itinerary_version_count: 2,
          status: 'active',
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    });

    const page = await adminApi.listPlans({ page: 1, pageSize: 20 });
    const url = String(spy.mock.calls[0]?.[0]);
    expect(url).toContain('pageSize=20');
    expect(url).not.toContain('page_size=');
    expect(page.page_size).toBe(20);
    expect(page.items[0]?.title).toBe('西南环线');
    expect(page.items[0]?.owner_user_id).toBe('user-1');
    expect(page.items[0]?.owner_display_name).toBe('管理员');
    expect(page.items[0]?.member_count).toBe(3);
  });

  it('用户列表保留超管身份，审计日志带操作者昵称', async () => {
    mockFetch({
      items: [
        {
          id: 'user-1',
          display_name: '管理员',
          email_masked: 'a***@example.com',
          platform_role: 'super_admin',
          status: 'active',
          plan_count: 1,
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    });
    const users = await adminApi.listUsers({ page: 1, pageSize: 20 });
    expect(users.items[0]?.platform_role).toBe('super_admin');
    expect(users.items[0]?.has_plans).toBe(true);

    mockFetch({
      items: [
        {
          id: 'audit-1',
          actor_user_id: 'user-1',
          actor_display_name: '管理员',
          action: 'platform.plan.list',
          target_type: 'plan',
          target_id: null,
          result: 'success',
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    });
    const audits = await adminApi.listAuditLogs({ page: 1, pageSize: 20 });
    expect(audits.items[0]?.actor_display_name).toBe('管理员');
    expect(audits.items[0]?.target_id).toBe('');
  });

  it('管理员重置密码响应保留一次性 reset_token 契约', async () => {
    const spy = mockFetch({ reset_sent: true, expires_in: 1800, reset_token: 'reset-token-123' });
    const result = await adminApi.resetPassword('user-1');
    expect(result.reset_token).toBe('reset-token-123');
    expect(result.reset_sent).toBe(true);
    expect(String(spy.mock.calls[0]?.[0])).toContain('/api/admin/users/user-1/password-reset');
  });
});
