/**
 * 同步凭证存储端口（设备凭证与会话）。
 *
 * 凭证按「实例 × 账号」命名空间隔离，`token` 只允许存在于端侧安全存储，永不进 SQLite / 备份 / 日志。
 * 本文件为纯类型，不依赖 Node / DOM / React / MUI。
 */

/** 凭证命名空间：同一实例不同账号、不同本地空间互不覆盖。 */
export interface SyncCredentialScope {
  readonly instanceId: string;
  readonly accountId: string;
  /** 多本地空间命名空间隔离键；默认兼容空间可省略。 */
  readonly spaceId?: string;
}

export type SyncDeviceCredentialState = 'active' | 'revoked' | 'missing';

/** 设备凭证记录：`token` 只允许存在于安全存储，永不进 SQLite / 备份 / 日志。 */
export interface SyncDeviceCredentialRecord {
  readonly scope: SyncCredentialScope;
  readonly deviceId: string;
  readonly token: string;
  readonly label: string;
  readonly issuedAt: string;
  readonly state: SyncDeviceCredentialState;
  readonly revokedAt?: string | null;
}

/** Web 登录会话（仅用于设备管理与换取设备凭证，不用于同步端点）。 */
export interface SyncSessionRecord {
  readonly scope: SyncCredentialScope;
  readonly sessionToken: string;
  readonly accountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string | null;
}

export interface SyncCredentialStore {
  read(scope: SyncCredentialScope): Promise<SyncDeviceCredentialRecord | null>;
  write(record: SyncDeviceCredentialRecord): Promise<void>;
  /** 仅标记失效，保留记录用于界面展示“此设备已被撤销”。 */
  markRevoked(input: { scope: SyncCredentialScope; revokedAt: string }): Promise<void>;
  readSession(scope: SyncCredentialScope): Promise<SyncSessionRecord | null>;
  writeSession(record: SyncSessionRecord): Promise<void>;
  /** 只清同步凭证（设备凭证 + 会话），绝不触碰 AI Key；返回删除数量。 */
  clearSyncCredentials(scope?: SyncCredentialScope): Promise<number>;
}
