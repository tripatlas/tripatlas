import { beforeEach, describe, expect, it, vi } from 'vitest';

const { hashPasswordMock } = vi.hoisted(() => ({ hashPasswordMock: vi.fn() }));

vi.mock('../src/lib/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/crypto.js')>();
  return {
    ...actual,
    hashPassword: (password: string) => hashPasswordMock(password),
  };
});

import { sha256 } from '../src/lib/crypto.js';
import { consumePasswordReset, type AdminServiceDeps } from '../src/modules/admin/service.js';
import { createHarness, registerUser, type Harness } from './helpers/harness.js';

function adminDeps(harness: Harness): AdminServiceDeps {
  return { db: harness.db } as unknown as AdminServiceDeps;
}

let resetSeq = 0;

async function insertReset(
  harness: Harness,
  userId: string,
  token: string,
  options: { expiresAt?: string; usedAt?: string | null } = {},
): Promise<void> {
  resetSeq += 1;
  await harness.db.exec(
    `INSERT INTO password_resets (id, user_id, token_hash, expires_at, used_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      `preset_test_${resetSeq}`,
      userId,
      sha256(token),
      options.expiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString(),
      options.usedAt ?? null,
      'admin_test',
      new Date().toISOString(),
    ],
  );
}

beforeEach(() => {
  hashPasswordMock.mockReset();
  hashPasswordMock.mockImplementation(async (password: string) => `scrypt$mock$${password}`);
});

describe('密码重置消费先校验令牌再执行口令哈希', () => {
  it('不存在、过期、已使用、用户已删除或参数不合法时拒绝且不调用哈希', async () => {
    const harness = await createHarness();
    try {
      const { userId } = await registerUser(harness, 'reset-order@example.com', 'old-password-123', '重置顺序');
      const deleted = await registerUser(harness, 'reset-order-deleted@example.com', 'old-password-123', '已注销');
      hashPasswordMock.mockClear();
      const deps = adminDeps(harness);

      await expect(
        consumePasswordReset(deps, { reset_token: '', new_password: 'new-password-123' }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: { reason: 'reset_token_invalid' },
      });

      await expect(
        consumePasswordReset(deps, { reset_token: 'valid-length-token', new_password: 'short' }),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });

      await expect(
        consumePasswordReset(deps, { reset_token: 'unknown-reset-token', new_password: 'new-password-123' }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: { reason: 'reset_token_invalid' },
      });

      const expiredToken = 'expired-reset-token-0001';
      await insertReset(harness, userId, expiredToken, { expiresAt: '2000-01-01T00:00:00.000Z' });
      await expect(
        consumePasswordReset(deps, { reset_token: expiredToken, new_password: 'new-password-123' }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: { reason: 'reset_token_invalid' },
      });

      const usedToken = 'used-reset-token-0001';
      await insertReset(harness, userId, usedToken, { usedAt: new Date().toISOString() });
      await expect(
        consumePasswordReset(deps, { reset_token: usedToken, new_password: 'new-password-123' }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: { reason: 'reset_token_invalid' },
      });

      const deletedToken = 'deleted-user-reset-token-0001';
      await insertReset(harness, deleted.userId, deletedToken);
      await harness.db.exec('UPDATE users SET deleted_at = ? WHERE id = ?', [
        new Date().toISOString(),
        deleted.userId,
      ]);
      await expect(
        consumePasswordReset(deps, { reset_token: deletedToken, new_password: 'new-password-123' }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_FAILED',
        details: { reason: 'reset_token_invalid' },
      });

      expect(hashPasswordMock).not.toHaveBeenCalled();
    } finally {
      await harness.cleanup();
    }
  });

  it('有效令牌仅执行一次口令哈希并完成密码更新', async () => {
    const harness = await createHarness();
    try {
      const { userId } = await registerUser(harness, 'reset-order-ok@example.com', 'old-password-123', '有效重置');
      hashPasswordMock.mockClear();
      const deps = adminDeps(harness);
      const token = 'valid-reset-token-0001';
      await insertReset(harness, userId, token);

      const result = await consumePasswordReset(deps, {
        reset_token: token,
        new_password: 'new-password-123',
      });
      expect(result).toEqual({ reset: true, user_id: userId });
      expect(hashPasswordMock).toHaveBeenCalledTimes(1);
      expect(hashPasswordMock).toHaveBeenCalledWith('new-password-123');
      const stored = await harness.db.query<{ password_hash: string }>(
        'SELECT password_hash FROM users WHERE id = ?',
        [userId],
      );
      expect(stored.rows[0]?.password_hash).toBe('scrypt$mock$new-password-123');
      const resetRow = await harness.db.query<{ used_at: string | null }>(
        'SELECT used_at FROM password_resets WHERE token_hash = ?',
        [sha256(token)],
      );
      expect(resetRow.rows[0]?.used_at).toBeTruthy();
    } finally {
      await harness.cleanup();
    }
  });
});
