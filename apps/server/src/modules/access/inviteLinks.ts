/**
 * 平台注册邀请链接。
 *
 * - 创建时仅返回一次完整 token / URL；库里只存 `sha256(token)` 与末 4 位提示；
 * - 名额只按「成功创建账号」扣减：验证码错误、失败请求、过期均不占名额；
 * - 扣名额在建用户的同一事务内以条件 UPDATE 完成，并发下不超卖；
 * - 已注册用户注销账号不退还名额，注册来源记录保留用于管理员查看；
 * - 禁止注册（closed）时链接不销毁，状态显示为「已暂停」，恢复后继续有效。
 */
import type { Database, Row, Tx } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { maskEmail, newToken, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { addDaysIso, newId, nowIso } from '../../lib/ids.js';
import { getRegistrationPolicy, type RegistrationMode } from './registrationPolicy.js';
import type { AccessActor } from './types.js';

/** 邀请链接状态。 */
export type InviteLinkStatus = 'valid' | 'used_up' | 'expired' | 'revoked' | 'paused';

/** 公开查询可能返回的状态（含 token 不存在）。 */
export type PublicInviteLinkStatus = InviteLinkStatus | 'not_found';

/** 邀请链接行。 */
export interface InviteLinkRow extends Row {
  id: string;
  token_hash: string;
  token_hint: string;
  note: string | null;
  max_uses: number;
  used_count: number;
  expires_at: string;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
}

interface InviteLinkJoinedRow extends InviteLinkRow {
  created_by_display_name: string | null;
}

/** 管理端邀请链接视图。 */
export interface InviteLinkView {
  id: string;
  status: InviteLinkStatus;
  note: string | null;
  max_uses: number;
  used_count: number;
  expires_at: string;
  created_by: string;
  created_by_display_name: string | null;
  created_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  token_hint: string;
}

/** 创建结果（token 只在这一次响应中出现）。 */
export interface CreatedInviteLink {
  link: InviteLinkView;
  token: string;
  path: string;
}

/** 公开邀请信息（不泄露内部备注与创建人）。 */
export interface PublicInviteLinkInfo {
  valid: boolean;
  status: PublicInviteLinkStatus;
  expires_at: string | null;
  remaining_uses: number;
}

/** 通过邀请链接注册的账号视图。 */
export interface InviteLinkUserView {
  user_id: string;
  display_name: string;
  email_masked: string | null;
  registered_at: string;
}

/** 邀请链接创建入参。 */
export interface CreateInviteLinkInput {
  note?: string | null;
  expires_in_days?: number;
  max_uses: number;
}

/** 分页查询。 */
export interface InviteLinkQuery {
  page: number;
  pageSize: number;
}

const DEFAULT_EXPIRES_IN_DAYS = 7;

/** 计算链接在给定时间与注册策略下的状态。 */
export function computeInviteLinkStatus(
  row: Pick<InviteLinkRow, 'revoked_at' | 'expires_at' | 'used_count' | 'max_uses'>,
  mode: RegistrationMode,
  nowMs: number = Date.now(),
): InviteLinkStatus {
  if (row.revoked_at) return 'revoked';
  const expiresMs = Date.parse(row.expires_at);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return 'expired';
  if (Number(row.used_count) >= Number(row.max_uses)) return 'used_up';
  if (mode === 'closed') return 'paused';
  return 'valid';
}

function toView(row: InviteLinkJoinedRow, mode: RegistrationMode, nowMs: number = Date.now()): InviteLinkView {
  return {
    id: row.id,
    status: computeInviteLinkStatus(row, mode, nowMs),
    note: row.note,
    max_uses: Number(row.max_uses),
    used_count: Number(row.used_count),
    expires_at: row.expires_at,
    created_by: row.created_by,
    created_by_display_name: row.created_by_display_name ?? null,
    created_at: row.created_at,
    revoked_at: row.revoked_at ?? null,
    revoked_by: row.revoked_by ?? null,
    token_hint: row.token_hint,
  };
}

async function getJoinedLink(db: Database | Tx, id: string): Promise<InviteLinkJoinedRow | undefined> {
  const { rows } = await db.query<InviteLinkJoinedRow>(
    `SELECT l.id, l.token_hash, l.token_hint, l.note, l.max_uses, l.used_count, l.expires_at,
            l.created_by, l.created_at, l.revoked_at, l.revoked_by,
            u.display_name AS created_by_display_name
       FROM platform_invite_links l
       LEFT JOIN users u ON u.id = l.created_by
      WHERE l.id = ?`,
    [id],
  );
  return rows[0];
}

/** 创建注册邀请链接。 */
export async function createInviteLink(
  db: Database,
  actor: AccessActor,
  input: CreateInviteLinkInput,
): Promise<CreatedInviteLink> {
  const days = input.expires_in_days ?? DEFAULT_EXPIRES_IN_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw AppError.validation({ expires_in_days: '有效期必须在 1–365 天之间' }, '邀请链接有效期不合法');
  }
  if (!Number.isInteger(input.max_uses) || input.max_uses < 1 || input.max_uses > 100_000) {
    throw AppError.validation({ max_uses: '可注册人数必须在 1–100000 之间' }, '邀请链接可注册人数不合法');
  }
  const note = (input.note ?? '').trim();
  if (note.length > 200) {
    throw AppError.validation({ note: '备注不能超过 200 个字符' }, '邀请链接备注过长');
  }
  const noteValue = note.length > 0 ? note : null;
  const token = `tinv_${newToken(24)}`;
  const tokenHash = sha256(token);
  const tokenHint = token.slice(-4);
  const id = newId('invite');
  const at = nowIso();
  const expiresAt = addDaysIso(at, days);
  const mode = (await getRegistrationPolicy(db)).mode;

  await db.transaction(async (tx) => {
    await tx.exec(
      `INSERT INTO platform_invite_links
         (id, token_hash, token_hint, note, max_uses, used_count, expires_at, created_by, created_at, revoked_at, revoked_by)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, NULL)`,
      [id, tokenHash, tokenHint, noteValue, input.max_uses, expiresAt, actor.userId, at],
    );
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.invite_link.create',
      targetType: 'invite_link',
      targetId: id,
      result: 'success',
      afterSnapshot: {
        note: noteValue,
        max_uses: input.max_uses,
        expires_in_days: days,
        expires_at: expiresAt,
        token_hint: tokenHint,
      },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });

  const row = await getJoinedLink(db, id);
  if (!row) throw AppError.notFound('邀请链接创建失败');
  return {
    link: toView(row, mode),
    token,
    path: `/join/${token}`,
  };
}

/** 分页列出邀请链接（含当前状态）。 */
export async function listInviteLinks(
  db: Database,
  query: InviteLinkQuery,
): Promise<{ items: InviteLinkView[]; total: number; page: number; pageSize: number }> {
  const mode = (await getRegistrationPolicy(db)).mode;
  const offset = (query.page - 1) * query.pageSize;
  const { rows } = await db.query<InviteLinkJoinedRow>(
    `SELECT l.id, l.token_hash, l.token_hint, l.note, l.max_uses, l.used_count, l.expires_at,
            l.created_by, l.created_at, l.revoked_at, l.revoked_by,
            u.display_name AS created_by_display_name
       FROM platform_invite_links l
       LEFT JOIN users u ON u.id = l.created_by
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT ? OFFSET ?`,
    [query.pageSize, offset],
  );
  const count = await db.query<{ total: number | string }>('SELECT COUNT(*) AS total FROM platform_invite_links');
  const nowMs = Date.now();
  return {
    items: rows.map((row) => toView(row, mode, nowMs)),
    total: Number(count.rows[0]?.total ?? 0),
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** 吊销邀请链接（已吊销时幂等）。 */
export async function revokeInviteLink(
  db: Database,
  actor: AccessActor,
  id: string,
): Promise<InviteLinkView> {
  const existing = await getJoinedLink(db, id);
  if (!existing) throw AppError.notFound('邀请链接不存在');
  const mode = (await getRegistrationPolicy(db)).mode;
  if (existing.revoked_at) return toView(existing, mode);
  const at = nowIso();
  const beforeStatus = computeInviteLinkStatus(existing, mode, Date.now());
  await db.transaction(async (tx) => {
    await tx.exec(
      'UPDATE platform_invite_links SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL',
      [at, actor.userId, id],
    );
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: actor.platformRole,
      action: 'platform.invite_link.revoke',
      targetType: 'invite_link',
      targetId: id,
      result: 'success',
      beforeSnapshot: {
        status: beforeStatus,
        used_count: Number(existing.used_count),
        max_uses: Number(existing.max_uses),
      },
      afterSnapshot: { status: 'revoked', revoked_at: at },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
  const refreshed = await getJoinedLink(db, id);
  return toView(refreshed ?? { ...existing, revoked_at: at, revoked_by: actor.userId }, mode);
}

/** 分页查看通过某邀请链接注册的账号。 */
export async function listInviteLinkUsers(
  db: Database,
  linkId: string,
  query: InviteLinkQuery,
): Promise<{ items: InviteLinkUserView[]; total: number; page: number; pageSize: number }> {
  const exists = await db.query<{ id: string }>('SELECT id FROM platform_invite_links WHERE id = ?', [linkId]);
  if (!exists.rows[0]) throw AppError.notFound('邀请链接不存在');
  const offset = (query.page - 1) * query.pageSize;
  const { rows } = await db.query<{
    user_id: string;
    display_name: string;
    email: string;
    registered_at: string;
  }>(
    `SELECT r.user_id, r.created_at AS registered_at, u.display_name, u.email
       FROM platform_invite_registrations r
       JOIN users u ON u.id = r.user_id
      WHERE r.invite_link_id = ?
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ? OFFSET ?`,
    [linkId, query.pageSize, offset],
  );
  const count = await db.query<{ total: number | string }>(
    'SELECT COUNT(*) AS total FROM platform_invite_registrations WHERE invite_link_id = ?',
    [linkId],
  );
  return {
    items: rows.map((row) => ({
      user_id: row.user_id,
      display_name: row.display_name,
      email_masked: maskEmail(row.email),
      registered_at: row.registered_at,
    })),
    total: Number(count.rows[0]?.total ?? 0),
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** 公开查询邀请链接是否可用（不暴露备注、创建人、已用人数上限细节）。 */
export async function getPublicInviteLinkInfo(
  db: Database,
  token: string,
): Promise<PublicInviteLinkInfo> {
  const normalized = token.trim();
  const empty: PublicInviteLinkInfo = {
    valid: false,
    status: 'not_found',
    expires_at: null,
    remaining_uses: 0,
  };
  if (!normalized) return empty;
  const { rows } = await db.query<InviteLinkRow>(
    'SELECT * FROM platform_invite_links WHERE token_hash = ?',
    [sha256(normalized)],
  );
  const row = rows[0];
  if (!row) return empty;
  const mode = (await getRegistrationPolicy(db)).mode;
  const status = computeInviteLinkStatus(row, mode, Date.now());
  return {
    valid: status === 'valid',
    status,
    expires_at: row.expires_at,
    remaining_uses: Math.max(0, Number(row.max_uses) - Number(row.used_count)),
  };
}

/** 按 token 查找邀请链接行（注册事务内解析用）。 */
export async function findInviteLinkByToken(
  executor: Database | Tx,
  token: string,
): Promise<InviteLinkRow | undefined> {
  const normalized = token.trim();
  if (!normalized) return undefined;
  const { rows } = await executor.query<InviteLinkRow>(
    'SELECT * FROM platform_invite_links WHERE token_hash = ?',
    [sha256(normalized)],
  );
  return rows[0];
}

/** 事务内条件扣减邀请名额（防超卖）；命中返回 true。 */
export async function consumeInviteLinkTx(
  tx: Tx,
  linkId: string,
  at: string = nowIso(),
): Promise<boolean> {
  const changed = await tx.exec(
    `UPDATE platform_invite_links
        SET used_count = used_count + 1
      WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses`,
    [linkId, at],
  );
  return changed === 1;
}

/** 事务内记录邀请注册来源。 */
export async function recordInviteRegistrationTx(
  tx: Tx,
  linkId: string,
  userId: string,
  at: string = nowIso(),
): Promise<void> {
  await tx.exec(
    `INSERT INTO platform_invite_registrations (id, invite_link_id, user_id, created_at)
     VALUES (?, ?, ?, ?)`,
    [newId('invreg'), linkId, userId, at],
  );
}
