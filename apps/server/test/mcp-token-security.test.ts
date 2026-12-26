/**
 * MCP 令牌解析安全回归：已注销用户令牌失效，临时封禁到期自动恢复，永久封禁不恢复。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveMcpToken } from '../src/modules/ai/mcpConfig.js';
import { createHarness, registerUser, type Harness } from './helpers/harness.js';

describe('MCP 令牌解析', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.cleanup();
  });

  async function issueMcpToken(
    email: string,
    displayName: string,
  ): Promise<{ userId: string; token: string; sessionToken: string }> {
    const user = await registerUser(harness, email, 'password-123', displayName);
    const issued = await harness
      .request()
      .post('/api/me/mcp-token')
      .set('Authorization', `Bearer ${user.token}`);
    expect(issued.status).toBe(201);
    return { userId: user.userId, token: String(issued.body['token']), sessionToken: user.token };
  }

  async function userState(userId: string): Promise<{ status: string; banned_until: string | null; ban_reason: string | null } | undefined> {
    const { rows } = await harness.db.query<{ status: string; banned_until: string | null; ban_reason: string | null }>(
      'SELECT status, banned_until, ban_reason FROM users WHERE id = ?',
      [userId],
    );
    return rows[0];
  }

  it('已注销用户的令牌解析返回 null', async () => {
    const { userId, token } = await issueMcpToken('mcp-deleted@example.com', '已注销用户');
    expect((await resolveMcpToken(harness.db, token))?.userId).toBe(userId);

    await harness.db.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), userId]);
    expect(await resolveMcpToken(harness.db, token)).toBeNull();
  });

  it('临时封禁未到期拒绝；到期后自动恢复 active 并放行令牌', async () => {
    const { userId, token } = await issueMcpToken('mcp-temp-ban@example.com', '临时封禁用户');
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    await harness.db.exec(
      "UPDATE users SET status = 'banned', banned_until = ?, ban_reason = '临时封禁' WHERE id = ?",
      [future, userId],
    );
    expect(await resolveMcpToken(harness.db, token)).toBeNull();
    expect(await userState(userId)).toMatchObject({ status: 'banned', banned_until: future });

    const past = new Date(Date.now() - 60_000).toISOString();
    await harness.db.exec('UPDATE users SET banned_until = ? WHERE id = ?', [past, userId]);
    const resolved = await resolveMcpToken(harness.db, token);
    expect(resolved).toEqual({ userId, platformRole: 'user', displayName: '临时封禁用户' });
    expect(await userState(userId)).toMatchObject({ status: 'active', banned_until: null, ban_reason: null });

    const { rows } = await harness.db.query<{ last_used_at: string | null }>(
      'SELECT last_used_at FROM user_mcp_tokens WHERE user_id = ? AND revoked_at IS NULL',
      [userId],
    );
    expect(rows[0]?.last_used_at).not.toBeNull();
  });

  it('永久封禁与已吊销令牌不恢复', async () => {
    const permanent = await issueMcpToken('mcp-perm-ban@example.com', '永久封禁用户');
    await harness.db.exec(
      "UPDATE users SET status = 'banned', banned_until = NULL, ban_reason = '永久封禁' WHERE id = ?",
      [permanent.userId],
    );
    expect(await resolveMcpToken(harness.db, permanent.token)).toBeNull();
    expect(await userState(permanent.userId)).toMatchObject({ status: 'banned', banned_until: null });

    const revoked = await issueMcpToken('mcp-revoked@example.com', '已吊销令牌用户');
    const revokedResponse = await harness
      .request()
      .delete('/api/me/mcp-token')
      .set('Authorization', `Bearer ${revoked.sessionToken}`);
    expect(revokedResponse.status).toBe(200);
    expect(await resolveMcpToken(harness.db, revoked.token)).toBeNull();
  });
});
