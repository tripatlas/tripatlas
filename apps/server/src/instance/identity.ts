/**
 * 服务端实例身份与 epoch。
 *
 * 【真相源与镜像】
 * - 数据库外控制文件 `DATA_DIR/instance-control.json` 保存 `instanceId` 与单调 `epoch`；
 * - 数据库表 `server_instance_meta`（id 固定为 1）只保存一份带校验值的镜像；
 * - 启动时在持有单实例锁之后比对两处：任一处缺失、内容不一致或校验值不匹配，
 *   都拒绝启动并要求走受控恢复 CLI（`recover-cli`），绝不静默覆盖。
 *
 * 【校验值】按域分隔（`tripatlas.server.instance.v1`）对 `instanceId` 与 `epoch`
 * 计算 SHA-256，镜像里的 `checksum` 必须与根据字段重算的结果一致，防止字段被单独篡改。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Database, Tx } from '../db/driver/types.js';
import { sha256 } from '../lib/crypto.js';
import { newUuid, nowIso } from '../lib/ids.js';

/** 控制文件名（位于 DATA_DIR 根）。 */
export const INSTANCE_CONTROL_FILENAME = 'instance-control.json';

/** 控制文件格式版本。 */
export const INSTANCE_CONTROL_FORMAT_VERSION = 1;

/** 校验值域分隔前缀。 */
export const INSTANCE_CHECKSUM_DOMAIN = 'tripatlas.server.instance.v1';

/** 控制文件内容。 */
export interface InstanceControlFile {
  formatVersion: 1;
  instanceId: string;
  epoch: number;
  updatedAt: string;
}

/** 已解析并校验通过的实例身份。 */
export interface InstanceIdentity {
  instanceId: string;
  epoch: number;
  checksum: string;
  updatedAt: string;
}

/** 数据库镜像行。 */
export interface InstanceMirrorRow {
  instance_id: string;
  epoch: number;
  checksum: string;
  updated_at: string;
}

/** 实例身份错误码。 */
export type InstanceIdentityErrorCode =
  | 'INSTANCE_DIVERGED'
  | 'INSTANCE_CONTROL_INVALID'
  | 'INSTANCE_MIRROR_INVALID';

/** 实例身份错误：需要受控恢复或修复文件。 */
export class InstanceIdentityError extends Error {
  readonly code: InstanceIdentityErrorCode;

  constructor(code: InstanceIdentityErrorCode, message: string) {
    super(message);
    this.name = 'InstanceIdentityError';
    this.code = code;
  }
}

/** 控制文件绝对路径。 */
export function instanceControlPath(dataDir: string): string {
  return join(dataDir, INSTANCE_CONTROL_FILENAME);
}

/** 计算实例身份校验值（域分隔 SHA-256）。 */
export function computeInstanceChecksum(instanceId: string, epoch: number): string {
  return sha256(`${INSTANCE_CHECKSUM_DOMAIN}\n${instanceId}\n${epoch}`);
}

/** 校验控制文件字段是否合法。 */
function isValidControl(value: unknown): value is InstanceControlFile {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['formatVersion'] === INSTANCE_CONTROL_FORMAT_VERSION &&
    typeof record['instanceId'] === 'string' &&
    record['instanceId'].trim().length > 0 &&
    typeof record['epoch'] === 'number' &&
    Number.isInteger(record['epoch']) &&
    record['epoch'] >= 1 &&
    typeof record['updatedAt'] === 'string' &&
    record['updatedAt'].length > 0
  );
}

/**
 * 严格读取控制文件。
 *
 * @returns 文件不存在时返回 `null`；内容非法时抛出 `INSTANCE_CONTROL_INVALID`。
 */
export function readInstanceControl(dataDir: string): InstanceControlFile | null {
  const path = instanceControlPath(dataDir);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new InstanceIdentityError(
      'INSTANCE_CONTROL_INVALID',
      `实例控制文件 ${path} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isValidControl(parsed)) {
    throw new InstanceIdentityError(
      'INSTANCE_CONTROL_INVALID',
      `实例控制文件 ${path} 内容非法（需要 formatVersion=1、非空 instanceId、epoch ≥ 1）`,
    );
  }
  return parsed;
}

/**
 * 宽松读取控制文件（受控恢复专用）：损坏或缺失时返回 `null`，由恢复流程用
 * DB / 备份中的 epoch 重新建立新控制文件。
 */
export function readInstanceControlLenient(dataDir: string): InstanceControlFile | null {
  try {
    return readInstanceControl(dataDir);
  } catch {
    return null;
  }
}

/** 原子写入控制文件：先写临时文件再 rename，权限 0600。 */
export function writeInstanceControl(dataDir: string, control: InstanceControlFile): string {
  const path = instanceControlPath(dataDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(control, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, path);
  return path;
}

/** 读取数据库中的实例镜像（严格：缺表或内容非法抛错）。 */
export async function readInstanceMirror(db: Database | Tx): Promise<InstanceMirrorRow | null> {
  const { rows } = await db.query<InstanceMirrorRow & Record<string, unknown>>(
    'SELECT instance_id, epoch, checksum, updated_at FROM server_instance_meta WHERE id = 1',
  );
  const row = rows[0];
  if (!row) return null;
  const epoch = Number(row.epoch);
  if (
    typeof row.instance_id !== 'string' ||
    row.instance_id.trim().length === 0 ||
    !Number.isInteger(epoch) ||
    epoch < 1 ||
    typeof row.checksum !== 'string' ||
    typeof row.updated_at !== 'string'
  ) {
    throw new InstanceIdentityError('INSTANCE_MIRROR_INVALID', '数据库中的实例镜像字段非法');
  }
  return {
    instance_id: row.instance_id,
    epoch,
    checksum: row.checksum,
    updated_at: row.updated_at,
  };
}

/**
 * 宽松读取数据库镜像（受控恢复计算 epoch 用）：缺表、缺行、损坏都返回 `null`。
 */
export async function readInstanceMirrorLenient(db: Database | Tx): Promise<InstanceMirrorRow | null> {
  try {
    return await readInstanceMirror(db);
  } catch {
    return null;
  }
}

/** 写入（或更新）单行实例镜像。 */
export async function writeInstanceMirror(
  db: Database | Tx,
  identity: InstanceIdentity,
): Promise<void> {
  await db.exec(
    `INSERT INTO server_instance_meta (id, instance_id, epoch, checksum, updated_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       instance_id = excluded.instance_id,
       epoch = excluded.epoch,
       checksum = excluded.checksum,
       updated_at = excluded.updated_at`,
    [identity.instanceId, identity.epoch, identity.checksum, identity.updatedAt],
  );
}

/** 校验镜像自身一致性（字段与 checksum 匹配）。 */
function validateMirror(mirror: InstanceMirrorRow): InstanceIdentity {
  const expected = computeInstanceChecksum(mirror.instance_id, mirror.epoch);
  if (mirror.checksum !== expected) {
    throw new InstanceIdentityError(
      'INSTANCE_MIRROR_INVALID',
      '数据库实例镜像的校验值与字段不一致，数据库可能被替换或篡改',
    );
  }
  return {
    instanceId: mirror.instance_id,
    epoch: mirror.epoch,
    checksum: mirror.checksum,
    updatedAt: mirror.updated_at,
  };
}

/**
 * 首次启动时生成实例身份，或校验现有控制文件与数据库镜像一致。
 *
 * 必须在持有单实例锁并完成迁移之后调用。
 *
 * @throws {InstanceIdentityError} 任一侧缺失（首次初始化除外）、不一致、校验失败。
 */
export async function ensureInstanceIdentity(db: Database, dataDir: string): Promise<InstanceIdentity> {
  const control = readInstanceControl(dataDir);
  const mirror = await readInstanceMirror(db);

  if (!control && !mirror) {
    const instanceId = newUuid();
    const epoch = 1;
    const updatedAt = nowIso();
    const identity: InstanceIdentity = {
      instanceId,
      epoch,
      checksum: computeInstanceChecksum(instanceId, epoch),
      updatedAt,
    };
    await db.transaction(async (tx) => {
      const existing = await readInstanceMirror(tx);
      if (existing) {
        throw new InstanceIdentityError('INSTANCE_DIVERGED', '初始化实例身份时发现并发写入的数据库镜像');
      }
      await writeInstanceMirror(tx, identity);
    });
    writeInstanceControl(dataDir, {
      formatVersion: INSTANCE_CONTROL_FORMAT_VERSION,
      instanceId,
      epoch,
      updatedAt,
    });
    return identity;
  }

  if (!control) {
    throw new InstanceIdentityError(
      'INSTANCE_DIVERGED',
      '实例控制文件缺失但数据库已有实例镜像；拒绝启动，请使用受控恢复 CLI 处理',
    );
  }
  if (!mirror) {
    throw new InstanceIdentityError(
      'INSTANCE_DIVERGED',
      '数据库实例镜像缺失但控制文件存在；拒绝启动，请使用受控恢复 CLI 处理',
    );
  }

  const validated = validateMirror(mirror);
  if (control.instanceId !== validated.instanceId || control.epoch !== validated.epoch) {
    throw new InstanceIdentityError(
      'INSTANCE_DIVERGED',
      `实例控制文件（instanceId=${control.instanceId}, epoch=${control.epoch}）与数据库镜像` +
        `（instanceId=${validated.instanceId}, epoch=${validated.epoch}）不一致；拒绝启动，请使用受控恢复 CLI 处理`,
    );
  }
  return validated;
}
