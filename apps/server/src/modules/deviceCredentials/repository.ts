/**
 * 设备凭证仓储。
 *
 * 明文令牌只在签发时返回一次；库里只保存 `sha256(token)` 与不可逆的展示提示。
 */
import type { Database, Row, Tx } from '../../db/driver/types.js';

/** 设备凭证行。 */
export interface DeviceCredentialRow extends Row {
  id: string;
  user_id: string;
  label: string;
  token_hash: string;
  token_hint: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  rotated_from_id: string | null;
}

const COLUMNS =
  'id, user_id, label, token_hash, token_hint, created_at, last_used_at, revoked_at, revoked_reason, rotated_from_id';

/** 设备凭证仓储。 */
export class DeviceCredentialRepository {
  constructor(private readonly db: Database | Tx) {}

  /** 按令牌哈希查找（包含已撤销行，便于返回明确的 DEVICE_REVOKED）。 */
  async findByTokenHash(tokenHash: string): Promise<DeviceCredentialRow | undefined> {
    const result = await this.db.query<DeviceCredentialRow>(
      `SELECT ${COLUMNS} FROM device_credentials WHERE token_hash = ?`,
      [tokenHash],
    );
    return result.rows[0];
  }

  /** 按 id 查找。 */
  async findById(id: string): Promise<DeviceCredentialRow | undefined> {
    const result = await this.db.query<DeviceCredentialRow>(
      `SELECT ${COLUMNS} FROM device_credentials WHERE id = ?`,
      [id],
    );
    return result.rows[0];
  }

  /** 列出某账号的全部设备凭证（含已撤销，最新在前）。 */
  async listByUser(userId: string): Promise<DeviceCredentialRow[]> {
    const result = await this.db.query<DeviceCredentialRow>(
      `SELECT ${COLUMNS} FROM device_credentials WHERE user_id = ? ORDER BY created_at DESC, id DESC`,
      [userId],
    );
    return result.rows;
  }

  /** 统计某账号当前有效的设备凭证数量。 */
  async countActiveByUser(userId: string): Promise<number> {
    const result = await this.db.query<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM device_credentials WHERE user_id = ? AND revoked_at IS NULL',
      [userId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  /** 新建设备凭证。 */
  async create(input: {
    id: string;
    userId: string;
    label: string;
    tokenHash: string;
    tokenHint: string;
    createdAt: string;
    rotatedFromId?: string | null;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO device_credentials
        (id, user_id, label, token_hash, token_hint, created_at, last_used_at, revoked_at, revoked_reason, rotated_from_id)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
      [
        input.id,
        input.userId,
        input.label,
        input.tokenHash,
        input.tokenHint,
        input.createdAt,
        input.rotatedFromId ?? null,
      ],
    );
  }

  /** 撤销一个有效设备凭证；返回是否命中有效行。 */
  async revoke(id: string, userId: string, reason: string, at: string): Promise<boolean> {
    const changed = await this.db.exec(
      'UPDATE device_credentials SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
      [at, reason, id, userId],
    );
    return changed > 0;
  }

  /** 记录最近一次使用时间。 */
  async touchLastUsed(id: string, at: string): Promise<void> {
    await this.db.exec('UPDATE device_credentials SET last_used_at = ? WHERE id = ?', [at, id]);
  }
}
