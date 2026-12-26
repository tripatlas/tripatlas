/**
 * MCP 接入配置与用户令牌服务。
 *
 * 管理员控制全局开关、公开地址与基础限流；每个用户拥有独立的连接令牌，
 * 令牌只以哈希和密文落库，用于公开 `/api/mcp` 的 Bearer 鉴权。
 */
import type { Database, Row } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import {
  decryptScopedSecret,
  encryptScopedSecret,
  newToken,
  sha256,
} from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import { UserRepository } from '../auth/repository.js';
import { restoreExpiredBanIfNeeded } from '../auth/service.js';

/** 默认每分钟请求上限。 */
export const DEFAULT_MCP_RATE_LIMIT = 60;

/** 平台配置行。 */
interface McpConfigRow extends Row {
  id: string;
  enabled: number;
  public_base_url: string | null;
  rate_limit_per_minute: number;
  allow_direct_write: number;
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台配置视图。 */
export interface McpConfigView {
  enabled: boolean;
  public_base_url: string | null;
  rate_limit_per_minute: number;
  /** 是否允许外部 AI 调用直接写回正式版本的工具（默认关闭）。 */
  allow_direct_write: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台配置写入入参。 */
export interface McpConfigInput {
  enabled: boolean;
  public_base_url: string | null;
  rate_limit_per_minute: number;
  allow_direct_write?: boolean;
}

/** 操作者上下文。 */
export interface McpConfigActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

/** 用户 MCP 访问视图（仅返回给已登录本人）。 */
export interface McpAccessView {
  enabled: boolean;
  endpoint: string;
  has_token: boolean;
  token: string | null;
  token_hint: string | null;
  created_at: string | null;
  last_used_at: string | null;
}

/** 令牌解析后的用户。 */
export interface McpTokenUser {
  userId: string;
  platformRole: string;
  displayName: string;
}

/** 读取平台 MCP 配置（无记录返回默认关闭）。 */
export async function getMcpConfig(db: Database): Promise<McpConfigView> {
  const { rows } = await db.query<McpConfigRow>(
    "SELECT * FROM platform_mcp_config WHERE id = 'singleton'",
  );
  const row = rows[0];
  if (!row) {
    return {
      enabled: false,
      public_base_url: null,
      rate_limit_per_minute: DEFAULT_MCP_RATE_LIMIT,
      allow_direct_write: false,
      updated_at: null,
      updated_by: null,
    };
  }
  const enabled = Number(row.enabled) === 1;
  return {
    enabled,
    public_base_url: row.public_base_url,
    rate_limit_per_minute: Number(row.rate_limit_per_minute) || DEFAULT_MCP_RATE_LIMIT,
    allow_direct_write: enabled && Number(row.allow_direct_write ?? 0) === 1,
    updated_at: row.updated_at ?? null,
    updated_by: row.updated_by ?? null,
  };
}

/** 校验并归一化公开访问基地址。 */
export function normalizeMcpPublicBaseUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw AppError.validation({ public_base_url: '地址格式不正确' }, '公开访问地址格式不正确');
  }
  const localHttp =
    url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !localHttp) {
    throw AppError.validation(
      { public_base_url: '需要 https 地址（本地 localhost 可用 http）' },
      '公开访问地址必须使用 https',
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw AppError.validation(
      { public_base_url: '不能包含账号、查询参数或锚点' },
      '公开访问地址不能带账号或参数',
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** 保存平台 MCP 配置并写审计。 */
export async function saveMcpConfig(
  db: Database,
  actor: McpConfigActor,
  input: McpConfigInput,
): Promise<McpConfigView> {
  const before = await getMcpConfig(db);
  const publicBaseUrl = normalizeMcpPublicBaseUrl(input.public_base_url);
  // 关闭总开关时不允许保留直写能力，避免之后重新开启时静默恢复直写。
  const allowDirectWrite = input.enabled === true && input.allow_direct_write === true;
  const at = nowIso();
  await db.exec(
    `INSERT INTO platform_mcp_config (id, enabled, public_base_url, rate_limit_per_minute, allow_direct_write, updated_at, updated_by)
     VALUES ('singleton', ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       enabled = excluded.enabled,
       public_base_url = excluded.public_base_url,
       rate_limit_per_minute = excluded.rate_limit_per_minute,
       allow_direct_write = excluded.allow_direct_write,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
    [input.enabled ? 1 : 0, publicBaseUrl, input.rate_limit_per_minute, allowDirectWrite ? 1 : 0, at, actor.userId],
  );
  await writeAudit(db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.mcp_config.update',
    targetType: 'system',
    targetId: 'mcp',
    result: 'success',
    beforeSnapshot: {
      enabled: before.enabled,
      public_base_url: before.public_base_url,
      rate_limit_per_minute: before.rate_limit_per_minute,
      allow_direct_write: before.allow_direct_write,
    },
    afterSnapshot: {
      enabled: input.enabled,
      public_base_url: publicBaseUrl,
      rate_limit_per_minute: input.rate_limit_per_minute,
      allow_direct_write: allowDirectWrite,
    },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  return getMcpConfig(db);
}

/** 计算对外可用的端点地址。 */
export function buildMcpEndpoint(publicBaseUrl: string | null, fallbackOrigin: string): string {
  const base = (publicBaseUrl ?? fallbackOrigin).replace(/\/+$/, '');
  return `${base}/api/mcp`;
}

interface ActiveTokenRow extends Row {
  id: string;
  user_id: string;
  token_ciphertext: string;
  token_hint: string;
  created_at: string;
  last_used_at: string | null;
}

/** 读取用户当前有效令牌行。 */
async function getActiveTokenRow(db: Database, userId: string): Promise<ActiveTokenRow | undefined> {
  const { rows } = await db.query<ActiveTokenRow>(
    `SELECT id, user_id, token_ciphertext, token_hint, created_at, last_used_at
       FROM user_mcp_tokens
      WHERE user_id = ? AND revoked_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1`,
    [userId],
  );
  return rows[0];
}

/** 读取用户的 MCP 访问视图（含可复制的个人令牌）。 */
export async function getMcpAccess(
  db: Database,
  secretKey: string,
  userId: string,
  fallbackOrigin: string,
): Promise<McpAccessView> {
  const config = await getMcpConfig(db);
  const row = await getActiveTokenRow(db, userId);
  const token = row
    ? decryptScopedSecret(row.token_ciphertext, secretKey, `mcp_token:${userId}`)
    : null;
  return {
    enabled: config.enabled,
    endpoint: buildMcpEndpoint(config.public_base_url, fallbackOrigin),
    has_token: Boolean(row),
    token,
    token_hint: row?.token_hint ?? null,
    created_at: row?.created_at ?? null,
    last_used_at: row?.last_used_at ?? null,
  };
}

/** 生成或重置用户 MCP 令牌（旧令牌立即失效）。 */
export async function rotateMcpToken(
  db: Database,
  secretKey: string,
  userId: string,
  fallbackOrigin: string,
): Promise<McpAccessView> {
  const at = nowIso();
  const token = `tmcp_${newToken(24)}`;
  const tokenHash = sha256(token);
  const id = newId('mcptok');
  await db.transaction(async (tx) => {
    await tx.exec(
      'UPDATE user_mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
      [at, userId],
    );
    await tx.exec(
      `INSERT INTO user_mcp_tokens (id, user_id, token_hash, token_ciphertext, token_hint, created_at, last_used_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      [
        id,
        userId,
        tokenHash,
        encryptScopedSecret(token, secretKey, `mcp_token:${userId}`),
        token.slice(-4),
        at,
      ],
    );
  });
  return getMcpAccess(db, secretKey, userId, fallbackOrigin);
}

/** 吊销用户全部 MCP 令牌。 */
export async function revokeMcpToken(
  db: Database,
  secretKey: string,
  userId: string,
  fallbackOrigin: string,
): Promise<McpAccessView> {
  await db.exec(
    'UPDATE user_mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    [nowIso(), userId],
  );
  return getMcpAccess(db, secretKey, userId, fallbackOrigin);
}

/** 按 Bearer 令牌解析有效用户（无效返回 null，并更新最近使用时间）。 */
export async function resolveMcpToken(db: Database, token: string): Promise<McpTokenUser | null> {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const { rows } = await db.query<{
    user_id: string;
    platform_role: string;
    display_name: string;
    status: 'active' | 'banned';
    banned_until: string | null;
    token_id: string;
  }>(
    `SELECT t.id AS token_id, t.user_id, u.platform_role, u.display_name, u.status, u.banned_until
       FROM user_mcp_tokens t
       JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL AND u.deleted_at IS NULL`,
    [sha256(trimmed)],
  );
  const row = rows[0];
  if (!row) return null;
  // 临时封禁到期后按统一规则恢复 active；永久封禁与未到期封禁仍拒绝。
  const restored = await restoreExpiredBanIfNeeded(
    { users: new UserRepository(db) },
    { id: row.user_id, status: row.status, banned_until: row.banned_until },
  );
  if (restored.status !== 'active') return null;
  await db.exec('UPDATE user_mcp_tokens SET last_used_at = ? WHERE id = ?', [nowIso(), row.token_id]);
  return { userId: row.user_id, platformRole: row.platform_role, displayName: row.display_name };
}

/** 读取平台的 MCP 配置（用于公开端点开关判定）。 */
export async function isMcpEnabled(
  db: Database,
): Promise<{ enabled: boolean; rateLimit: number; allowDirectWrite: boolean }> {
  const config = await getMcpConfig(db);
  return { enabled: config.enabled, rateLimit: config.rate_limit_per_minute, allowDirectWrite: config.allow_direct_write };
}

/** 令牌统一前缀。 */
export const MCP_TOKEN_PREFIX = 'tmcp_';

/** 未开启或令牌无效时的 HTTP 错误响应体。 */
export function mcpDisabledError(): { code: string; message: string } {
  return { code: 'MCP_DISABLED', message: 'MCP 接入暂未开启' };
}

/** 令牌无效错误响应体。 */
export function mcpUnauthorizedError(): { code: string; message: string } {
  return { code: 'MCP_UNAUTHORIZED', message: 'MCP 连接令牌无效或已吊销' };
}
