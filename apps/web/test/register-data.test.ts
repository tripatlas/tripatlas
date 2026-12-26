/**
 * 注册 / 会话的数据层语义（服务端唯一账号体系）。
 * ---------------------------------------------------------------
 * - `signUp` 打 `/api/auth/register`，会话写 `localStorage`（键 `tripatlas.auth.v1`）；
 * - 新账号一律普通用户（不携带任何角色字段）；
 * - `restoreSession` 用本地 token 调 `/api/me` 刷新用户；
 * - 401 → 清会话返回 null；网络不可达 → **抛错**。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { persistSession, restoreSession, signUp } from './support/data/session';
import { isOnlineAccountBannedError } from '@tripatlas/ui/online';

import { fakeServer } from './support/fakeServer';

const AUTH_KEY = 'tripatlas.auth.v1';

describe('注册与会话（服务端直读）', () => {
  beforeEach(() => {
    fakeServer.install();
    fakeServer.reset();
    localStorage.clear();
  });

  afterEach(() => {
    fakeServer.uninstall();
  });

  it('注册写入 localStorage 会话，新账号是普通用户', async () => {
    const session = await signUp({
      email: 'member@example.com',
      password: 'password-123',
      display_name: '成员',
    });

    expect(session.user.platform_role).toBe('user');
    expect(session.user.display_name).toBe('成员');
    const raw = localStorage.getItem(AUTH_KEY);
    expect(raw).toBeTruthy();
    const stored = JSON.parse(raw ?? '{}') as { token?: string };
    expect(stored.token).toBe(session.token);

    const posts = fakeServer.requests.filter(
      (req) => req.method === 'POST' && req.path === '/api/auth/register',
    );
    expect(posts).toHaveLength(1);
    // 请求体不含角色字段（提权只允许服务端授予流程）。
    expect(posts[0]!.body).not.toHaveProperty('platform_role');
  });

  it('restoreSession 调 /api/me 刷新用户', async () => {
    const session = await signUp({
      email: 'member@example.com',
      password: 'password-123',
      display_name: '旧昵称',
    });
    // 服务端侧改名，验证 restoreSession 拉回最新值。
    const stored = fakeServer.state.users.find((u) => u.id === session.user.id);
    expect(stored).toBeTruthy();
    stored!.display_name = '新昵称';

    const restored = await restoreSession();
    expect(restored?.user.display_name).toBe('新昵称');
    const meCalls = fakeServer.requests.filter((req) => req.path === '/api/me');
    expect(meCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('令牌失效（401）→ 清会话返回 null', async () => {
    persistSession({
      token: 'bogus-token',
      user: {
        id: 'u_bogus',
        email: 'x@example.com',
        display_name: 'x',
        platform_role: 'user',
        status: 'active',
        created_at: '2031-01-01T00:00:00.000Z',
      },
    });

    const restored = await restoreSession();
    expect(restored).toBeNull();
    expect(localStorage.getItem(AUTH_KEY)).toBeNull();
  });

  it('网络不可达 → restoreSession 抛错（不静默降级）', async () => {
    const session = await signUp({
      email: 'member@example.com',
      password: 'password-123',
      display_name: '成员',
    });
    fakeServer.setOffline(true);

    await expect(restoreSession()).rejects.toBeTruthy();
    // 本地会话仍保留（等网络恢复后重试）。
    expect(localStorage.getItem(AUTH_KEY)).toBeTruthy();
    expect(session.token).toBeTruthy();
  });

  it('账号被封禁 → restoreSession 清理本地会话并抛出封禁错误', async () => {
    const session = await signUp({
      email: 'banned@example.com',
      password: 'password-123',
      display_name: '被封禁成员',
    });
    const stored = fakeServer.state.users.find((user) => user.id === session.user.id)!;
    stored.status = 'banned';
    stored.banned_until = '2026-12-31T00:00:00.000Z';

    let caught: unknown;
    try {
      await restoreSession();
    } catch (error) {
      caught = error;
    }
    expect(isOnlineAccountBannedError(caught)).toBe(true);
    expect(caught).toMatchObject({
      code: 'ACCOUNT_BANNED',
      bannedUntil: '2026-12-31T00:00:00.000Z',
    });
    expect((caught as Error).message).toContain('账号已被封禁');
    // 封禁账号的本地会话与令牌必须清空，回到登录页由用户切换账号。
    expect(localStorage.getItem(AUTH_KEY)).toBeNull();
  });
});
