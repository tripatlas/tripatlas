/**
 * Web 登录态 → Android 客户端的一次性登录移交码。
 *
 * - 签发：要求 Web 登录态，返回短时一次性 code（默认 90 秒），库里只存 sha256；
 * - 兑换：匿名端点，App 凭 code 换取设备凭证与公开用户信息，同一事务内标记已消费；
 * - code 不写入日志、审计或响应回显之外的任何位置。
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import type { Database } from '../../db/driver/types.js';
import { readInstanceControlLenient } from '../../instance/identity.js';
import { writeAudit } from '../../lib/audit.js';
import { newToken, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { requireAuth, type AuthDeps } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { restoreExpiredBanIfNeeded, toPublicUser, type AuthServiceDeps } from './service.js';
import { issueDeviceCredentialInTransaction } from '../deviceCredentials/service.js';
import type { DeviceCredentialRepository } from '../deviceCredentials/repository.js';

export interface HandoffDeps {
  db: Database;
  users: AuthServiceDeps['users'];
  logger: Logger;
  maxDevicesPerAccount: number;
  dataDir: string;
  auth: AuthDeps;
  credentials: DeviceCredentialRepository;
}

export const HANDOFF_CODE_TTL_SECONDS = 90;
export const HANDOFF_CODE_PREFIX = 'tth_';

const issueSchema = z.object({}).strict().optional().default({});
const exchangeSchema = z.object({ code: z.string().trim().min(8).max(512) }).strict();

interface RateBucket {
  windowStart: number;
  count: number;
}

const issueBuckets = new Map<string, RateBucket>();
const exchangeBuckets = new Map<string, RateBucket>();
const ISSUE_WINDOW_MS = 60_000;
const ISSUE_MAX_PER_USER = 6;
const EXCHANGE_WINDOW_MS = 60_000;
const EXCHANGE_MAX_PER_IP = 30;

function checkRate(map: Map<string, RateBucket>, key: string, max: number, windowMs: number, scope: string): void {
  const now = Date.now();
  const existing = map.get(key);
  const bucket = !existing || now - existing.windowStart >= windowMs ? { windowStart: now, count: 0 } : existing;
  if (bucket.count >= max) {
    map.set(key, bucket);
    const retryAfterMs = Math.max(1, bucket.windowStart + windowMs - now);
    throw new AppError(429, 'RATE_LIMITED', { reason: 'rate_limited', scope, retry_after_ms: retryAfterMs }, '请求过于频繁，请稍后重试');
  }
  bucket.count += 1;
  map.set(key, bucket);
  if (map.size > 5000) {
    for (const [k, v] of map) {
      if (now - v.windowStart >= windowMs) map.delete(k);
    }
  }
}

function clearRateLimitersForTest(): void {
  issueBuckets.clear();
  exchangeBuckets.clear();
}

export function resetHandoffRateLimiters(): void {
  clearRateLimitersForTest();
}

function newHandoffCode(): string {
  return `${HANDOFF_CODE_PREFIX}${newToken(32)}`;
}

/** 创建 /auth/handoff-codes 与 /auth/handoff-codes/exchange 路由。 */
export function createHandoffRouter(deps: HandoffDeps): Router {
  const router = Router();
  const auth = requireAuth(deps.auth);

  router.post('/auth/handoff-codes', auth, validateBody(issueSchema), async (req: Request, res: Response) => {
    const user = req.user!;
    checkRate(issueBuckets, `user:${user.id}`, ISSUE_MAX_PER_USER, ISSUE_WINDOW_MS, 'user');
    if (req.ip) checkRate(issueBuckets, `ip:${String(req.ip)}`, EXCHANGE_MAX_PER_IP, ISSUE_WINDOW_MS, 'ip');
    const code = newHandoffCode();
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + HANDOFF_CODE_TTL_SECONDS * 1000).toISOString();
    const control = readInstanceControlLenient(deps.dataDir);
    const instanceId = control?.instanceId ?? null;
    // 顺手清理过期记录，避免表无限增长。
    await deps.db.exec('DELETE FROM auth_handoff_codes WHERE expires_at < ?', [createdAt]);
    await deps.db.exec(
      'INSERT INTO auth_handoff_codes (code_hash, user_id, instance_id, created_at, expires_at, created_ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [sha256(code), user.id, instanceId, createdAt, expiresAt, req.ip ?? 'unknown', req.header('user-agent') ?? null],
    );
    deps.logger.info('登录移交码已签发', { userId: user.id, expiresAt });
    res.status(201).json({ code, expires_at: expiresAt, expires_in_seconds: HANDOFF_CODE_TTL_SECONDS });
  });

  router.post('/auth/handoff-codes/exchange', validateBody(exchangeSchema), async (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof exchangeSchema>;
    checkRate(exchangeBuckets, `ip:${req.ip ?? 'unknown'}`, EXCHANGE_MAX_PER_IP, EXCHANGE_WINDOW_MS, 'ip');
    const codeHash = sha256(body.code.trim());
    const invalid = () =>
      new AppError(400, 'VALIDATION_FAILED', { reason: 'handoff_code_invalid' }, '登录移交码无效或已过期，请在 App 中手动登录');

    const result = await deps.db.transaction(async (tx) => {
      const lookup = await tx.query<{
        code_hash: string;
        user_id: string;
        instance_id: string | null;
        expires_at: string;
        consumed_at: string | null;
      }>('SELECT code_hash, user_id, instance_id, expires_at, consumed_at FROM auth_handoff_codes WHERE code_hash = ?', [codeHash]);
      const row = lookup.rows[0];
      const now = nowIso();
      if (!row || row.consumed_at !== null || Date.parse(row.expires_at) <= Date.parse(now)) throw invalid();
      const control = readInstanceControlLenient(deps.dataDir);
      const currentInstance = control?.instanceId ?? null;
      if (row.instance_id !== null && currentInstance !== null && row.instance_id !== currentInstance) throw invalid();
      const user = await deps.users.findById(row.user_id);
      if (!user) throw invalid();
      const restored = await restoreExpiredBanIfNeeded(deps.auth, user);
      if (restored.status === 'banned') {
        throw new AppError(403, 'FORBIDDEN', { reason: 'account_banned', banned_until: restored.banned_until }, '账号已被封禁');
      }
      const updated = await tx.exec(
        'UPDATE auth_handoff_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL',
        [now, codeHash],
      );
      if (updated !== 1) throw invalid();
      const issued = await issueDeviceCredentialInTransaction(
        tx,
        { maxDevicesPerAccount: deps.maxDevicesPerAccount },
        {
          userId: user.id,
          ip: req.ip ?? 'unknown',
          userAgent: req.header('user-agent') ?? null,
          requestId: req.requestId ?? null,
        },
        'Android 客户端（网页登录移交）',
      );
      await tx.exec('UPDATE auth_handoff_codes SET consumed_by_credential_id = ? WHERE code_hash = ?', [issued.credential.id, codeHash]);
      await writeAudit(tx, {
        actorUserId: user.id,
        actorRole: 'user',
        action: 'auth.handoff_exchange',
        targetType: 'device_credential',
        targetId: issued.credential.id,
        result: 'success',
        beforeSnapshot: null,
        afterSnapshot: { label: issued.credential.label, token_hint: issued.credential.token_hint },
        reason: null,
        ip: req.ip ?? 'unknown',
        userAgent: req.header('user-agent') ?? null,
        requestId: req.requestId ?? null,
      });
      return { issued, user: restored };
    });

    deps.logger.info('登录移交码已兑换', { credentialId: result.issued.credential.id, userId: result.user.id });
    res.status(200).json({
      token: result.issued.token,
      credential: result.issued.credential,
      user: toPublicUser(result.user),
    });
  });

  return router;
}
