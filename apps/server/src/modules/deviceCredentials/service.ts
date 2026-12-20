/**
 * 设备凭证服务。
 *
 * 设备凭证独立于 Web 登录会话：由 Web 登录态一次性换取，明文只在签发/轮换响应里出现一次，
 * 服务端只保存哈希。同步协议端点只接受设备凭证，不接受 Web 会话令牌。
 */
import type { Database, Tx } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { newToken, sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { DeviceCredentialRepository, type DeviceCredentialRow } from './repository.js';

/** 设备凭证服务依赖。 */
export interface DeviceCredentialDeps {
  db: Database;
  credentials: DeviceCredentialRepository;
  maxDevicesPerAccount: number;
  logger: Logger;
}

/** 请求来源信息（审计用）。 */
export interface DeviceCredentialActor {
  userId: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

/** 设备凭证公开视图（不含哈希与明文令牌）。 */
export interface DeviceCredentialView {
  id: string;
  label: string;
  token_hint: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  rotated_from_id: string | null;
}

/** 签发结果：明文令牌只返回这一次。 */
export interface IssuedDeviceCredential {
  credential: DeviceCredentialView;
  token: string;
}

/** 设备凭证令牌前缀。 */
export const DEVICE_CREDENTIAL_PREFIX = 'ttd_';

/** 设备凭证标签默认值与长度上限。 */
const DEFAULT_LABEL = '我的设备';
const MAX_LABEL_LENGTH = 60;

function toView(row: DeviceCredentialRow): DeviceCredentialView {
  return {
    id: row.id,
    label: row.label,
    token_hint: row.token_hint,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    revoked_reason: row.revoked_reason,
    rotated_from_id: row.rotated_from_id,
  };
}

function issueToken(): { token: string; tokenHash: string; tokenHint: string } {
  const token = `${DEVICE_CREDENTIAL_PREFIX}${newToken(32)}`;
  return { token, tokenHash: sha256(token), tokenHint: `${DEVICE_CREDENTIAL_PREFIX}…${token.slice(-4)}` };
}

function normalizeLabel(label: string | undefined): string {
  const trimmed = (label ?? '').trim();
  const value = trimmed.length > 0 ? trimmed.slice(0, MAX_LABEL_LENGTH) : DEFAULT_LABEL;
  return value;
}

/**
 * 在已有事务中签发设备凭证（供 Web 登录态签发与深链移交兑换共用）。
 */
export async function issueDeviceCredentialInTransaction(
  tx: Tx,
  options: { maxDevicesPerAccount: number },
  actor: DeviceCredentialActor,
  rawLabel?: string,
): Promise<IssuedDeviceCredential> {
  const label = normalizeLabel(rawLabel);
  const repo = new DeviceCredentialRepository(tx);
  const active = await repo.countActiveByUser(actor.userId);
  if (active >= options.maxDevicesPerAccount) {
    throw new AppError(
      409,
      'DEVICE_LIMIT_REACHED',
      { limit: options.maxDevicesPerAccount, active },
      `设备凭证数量已达上限（${options.maxDevicesPerAccount} 个），请先撤销不再使用的设备`,
    );
  }
  const issued = issueToken();
  const credentialId = newId('devcred');
  const createdAt = nowIso();
  await repo.create({
    id: credentialId,
    userId: actor.userId,
    label,
    tokenHash: issued.tokenHash,
    tokenHint: issued.tokenHint,
    createdAt,
    rotatedFromId: null,
  });
  await writeAudit(tx, {
    actorUserId: actor.userId,
    actorRole: 'user',
    action: 'device.register',
    targetType: 'device_credential',
    targetId: credentialId,
    result: 'success',
    beforeSnapshot: null,
    afterSnapshot: { label, token_hint: issued.tokenHint },
    reason: null,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  const created = await repo.findById(credentialId);
  if (!created) throw new Error('设备凭证创建后读取失败');
  return { credential: toView(created), token: issued.token };
}

/**
 * 用当前 Web 登录态换取一个设备凭证（一次性返回明文）。
 */
export async function registerDeviceCredential(
  deps: DeviceCredentialDeps,
  actor: DeviceCredentialActor,
  input: { label?: string },
): Promise<IssuedDeviceCredential> {
  const issued = await deps.db.transaction((tx) =>
    issueDeviceCredentialInTransaction(tx, { maxDevicesPerAccount: deps.maxDevicesPerAccount }, actor, input.label),
  );
  deps.logger.info('设备凭证已签发', { credentialId: issued.credential.id, userId: actor.userId });
  return issued;
}

/** 列出当前账号的全部设备凭证。 */
export async function listDeviceCredentials(
  deps: DeviceCredentialDeps,
  userId: string,
): Promise<DeviceCredentialView[]> {
  const rows = await deps.credentials.listByUser(userId);
  return rows.map(toView);
}

/** 撤销自己的一个有效设备凭证。 */
export async function revokeDeviceCredential(
  deps: DeviceCredentialDeps,
  actor: DeviceCredentialActor,
  credentialId: string,
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const repo = new DeviceCredentialRepository(tx);
    const existing = await repo.findById(credentialId);
    if (!existing || existing.user_id !== actor.userId || existing.revoked_at !== null) {
      throw AppError.notFound('设备凭证不存在或已撤销');
    }
    const revoked = await repo.revoke(credentialId, actor.userId, 'user_revoked', nowIso());
    if (!revoked) throw AppError.notFound('设备凭证不存在或已撤销');
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: 'user',
      action: 'device.revoke',
      targetType: 'device_credential',
      targetId: credentialId,
      result: 'success',
      beforeSnapshot: { label: existing.label, revoked_at: null },
      afterSnapshot: { revoked_at: nowIso(), revoked_reason: 'user_revoked' },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
  });
}

/**
 * 轮换设备凭证：同一事务里撤销旧凭证并签发新凭证（明文只返回一次）。
 */
export async function rotateDeviceCredential(
  deps: DeviceCredentialDeps,
  actor: DeviceCredentialActor,
  credentialId: string,
): Promise<IssuedDeviceCredential> {
  const { row, token } = await deps.db.transaction(async (tx) => {
    const repo = new DeviceCredentialRepository(tx);
    const existing = await repo.findById(credentialId);
    if (!existing || existing.user_id !== actor.userId || existing.revoked_at !== null) {
      throw AppError.notFound('设备凭证不存在或已撤销');
    }
    const now = nowIso();
    const revoked = await repo.revoke(credentialId, actor.userId, 'rotated', now);
    if (!revoked) throw AppError.notFound('设备凭证不存在或已撤销');
    const issued = issueToken();
    const newCredentialId = newId('devcred');
    await repo.create({
      id: newCredentialId,
      userId: actor.userId,
      label: existing.label,
      tokenHash: issued.tokenHash,
      tokenHint: issued.tokenHint,
      createdAt: now,
      rotatedFromId: existing.id,
    });
    await writeAudit(tx, {
      actorUserId: actor.userId,
      actorRole: 'user',
      action: 'device.rotate',
      targetType: 'device_credential',
      targetId: newCredentialId,
      result: 'success',
      beforeSnapshot: { revoked_credential_id: existing.id, label: existing.label },
      afterSnapshot: { credential_id: newCredentialId, rotated_from_id: existing.id },
      reason: null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      requestId: actor.requestId,
    });
    const created = await repo.findById(newCredentialId);
    if (!created) throw new Error('设备凭证轮换后读取失败');
    return { row: created, token: issued.token };
  });
  deps.logger.info('设备凭证已轮换', { credentialId: row.id, userId: actor.userId });
  return { credential: toView(row), token };
}
