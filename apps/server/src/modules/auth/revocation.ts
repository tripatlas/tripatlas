/**
 * 账号凭据统一吊销。
 *
 * 口令变更、管理员重置口令、封禁与恢复完成后，必须同时吊销：
 * Web 登录会话、设备凭证、MCP 令牌。Web 登出只撤销当前会话，不经过这里。
 */
import type { Database, Tx } from '../../db/driver/types.js';
import { nowIso } from '../../lib/ids.js';

/** 吊销数量。 */
export interface RevocationCounts {
  sessions: number;
  deviceCredentials: number;
  mcpTokens: number;
}

/**
 * 吊销某账号的全部登录态与长期凭据。
 *
 * @param executor 数据库或事务句柄。
 * @param userId 目标账号。
 * @param at 吊销时间（ISO 字符串）。
 * @param reason 写入设备凭证的吊销原因。
 */
export async function revokeAllUserCredentials(
  executor: Database | Tx,
  userId: string,
  at: string = nowIso(),
  reason = 'account_credentials_revoked',
): Promise<RevocationCounts> {
  const sessions = await executor.exec('DELETE FROM sessions WHERE user_id = ?', [userId]);
  const deviceCredentials = await executor.exec(
    'UPDATE device_credentials SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL',
    [at, reason, userId],
  );
  const mcpTokens = await executor.exec(
    'UPDATE user_mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    [at, userId],
  );
  return { sessions, deviceCredentials, mcpTokens };
}
