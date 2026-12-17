/**
 * 受控恢复（灾难恢复 CLI 的核心逻辑）。
 *
 * 流程（必须持有单实例锁，即要求服务端已停写）：
 * 1. 恢复前校验备份：清单、缺失、大小、哈希、数据库副本可恢复性；
 * 2. 计算 `nextEpoch = max(控制值, DB 镜像值, 备份值) + 1`；
 * 3. 恢复数据库、uploads（blob/票据）、secrets 与实例控制元数据；
 * 4. 轮换分享令牌盐，撤销全部分享链接、全部会话、MCP 令牌（以及未来新增的设备凭证）；
 * 5. 在事务内写入新的实例镜像与审计日志，再原子写入新的控制文件。
 *
 * 不接受直接拷贝数据目录：没有通过 `verifyServerBackup` 的目录一律拒绝。
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { runPostgresTool, verifyServerBackup, type ServerBackupManifest } from '../backup/backup.js';
import { createDatabase } from '../db/connection.js';
import type { Database } from '../db/driver/types.js';
import { resolveMigrationsDir, runMigrations } from '../db/migrate.js';
import { writeAudit } from '../lib/audit.js';
import { newUuid, nowIso } from '../lib/ids.js';
import { rotateShareTokenSalt } from '../lib/shareTokens.js';
import {
  INSTANCE_CONTROL_FORMAT_VERSION,
  computeInstanceChecksum,
  readInstanceControlLenient,
  writeInstanceControl,
  writeInstanceMirror,
  type InstanceControlFile,
  type InstanceIdentity,
  type InstanceMirrorRow,
} from './identity.js';
import { acquireInstanceLock } from './lock.js';

/** 恢复审计动作名。 */
export const RECOVERY_AUDIT_ACTION = 'system.recovery_completed';

/** 受控恢复选项。 */
export interface RecoverInstanceOptions {
  /** 备份目录（必须包含 manifest.json）。 */
  backupDir: string;
  dataDir: string;
  databaseUrl: string;
  ssl?: boolean;
  /** 是否真正执行恢复；false 时仅校验备份并输出将执行的计划（dry-run）。 */
  apply?: boolean;
  /** 审计中的操作理由。 */
  reason?: string;
  /** 可注入环境变量（pg_restore 路径）。 */
  env?: NodeJS.ProcessEnv;
  /** 测试可注入当前时间函数。 */
  now?: () => string;
}

/** 当前状态摘要（用于 epoch 计算与审计 before 快照）。 */
export interface RecoveryPreviousState {
  controlEpoch: number | null;
  databaseEpoch: number | null;
  backupEpoch: number | null;
  controlInstanceId: string | null;
  databaseInstanceId: string | null;
  backupInstanceId: string | null;
}

/** 恢复计划（dry-run 也返回）。 */
export interface RecoveryPlan {
  backupDir: string;
  driver: 'sqlite' | 'postgres';
  createdAt: string;
  nextInstanceId: string;
  nextEpoch: number;
  previous: RecoveryPreviousState;
  backupManifest: ServerBackupManifest;
}

/** 恢复执行结果（apply 模式）。 */
export interface RecoveryResult extends RecoveryPlan {
  applied: boolean;
  restored: {
    database: boolean;
    uploads: boolean;
    secrets: boolean;
    control: boolean;
  };
  revoked: {
    sessions: number;
    shareLinks: number;
    mcpTokens: number;
    deviceCredentials: number;
  };
  shareTokenSaltRotated: boolean;
  auditId: string | null;
}

/** 从数据库读取实例镜像（宽松；库不存在/损坏/缺表均返回 null）。 */
async function readMirrorLenientFromDatabase(databaseUrl: string, ssl?: boolean): Promise<InstanceMirrorRow | null> {
  if (databaseUrl.startsWith('file:')) {
    const file = databaseUrl.replace(/^file:/, '');
    if (!file || file === ':memory:' || file.startsWith(':') || !existsSync(file)) return null;
  }
  let db: Database | undefined;
  try {
    db = createDatabase(databaseUrl, { max: 1, ssl });
    const { rows } = await db.query<InstanceMirrorRow & Record<string, unknown>>(
      'SELECT instance_id, epoch, checksum, updated_at FROM server_instance_meta WHERE id = 1',
    );
    const row = rows[0];
    if (!row) return null;
    const epoch = Number(row.epoch);
    if (!Number.isInteger(epoch) || epoch < 1 || typeof row.instance_id !== 'string') return null;
    return {
      instance_id: row.instance_id,
      epoch,
      checksum: typeof row.checksum === 'string' ? row.checksum : '',
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
    };
  } catch {
    return null;
  } finally {
    await db?.close().catch(() => undefined);
  }
}

/** 从已校验的备份目录读取附带控制文件（可能不存在/损坏）。 */
function readBackupControl(backupDir: string): InstanceControlFile | null {
  // 备份目录根下若存在 instance-control.json，与 DATA_DIR 布局一致，可复用宽松读取。
  return readInstanceControlLenient(backupDir);
}

/** 计算恢复计划（需要已校验的备份）。 */
async function buildPlan(
  options: RecoverInstanceOptions,
  backup: { backupDir: string; manifest: ServerBackupManifest },
): Promise<RecoveryPlan> {
  const control = readInstanceControlLenient(options.dataDir);
  const mirror = await readMirrorLenientFromDatabase(options.databaseUrl, options.ssl);
  const backupControl = readBackupControl(backup.backupDir);

  const backupEpochValue = Math.max(
    backup.manifest.identity.epoch ?? 0,
    backupControl?.epoch ?? 0,
    0,
  );
  const backupInstanceId = backup.manifest.identity.instanceId ?? backupControl?.instanceId ?? null;

  const previous: RecoveryPreviousState = {
    controlEpoch: control?.epoch ?? null,
    databaseEpoch: mirror?.epoch ?? null,
    backupEpoch: backupEpochValue > 0 ? backupEpochValue : null,
    controlInstanceId: control?.instanceId ?? null,
    databaseInstanceId: mirror?.instance_id ?? null,
    backupInstanceId,
  };

  const nextEpoch = Math.max(control?.epoch ?? 0, mirror?.epoch ?? 0, backupEpochValue, 0) + 1;
  const nextInstanceId = backupInstanceId ?? control?.instanceId ?? mirror?.instance_id ?? newUuid();

  return {
    backupDir: backup.backupDir,
    driver: backup.manifest.driver,
    createdAt: backup.manifest.createdAt,
    nextInstanceId,
    nextEpoch,
    previous,
    backupManifest: backup.manifest,
  };
}

/** 恢复 SQLite 数据库文件（先写临时文件，再替换目标并清理 WAL/SHM）。 */
function restoreSqliteDatabase(databaseUrl: string, backupDbFile: string): void {
  const target = databaseUrl.replace(/^file:/, '');
  if (!target || target === ':memory:' || target.startsWith(':')) {
    throw new Error('受控恢复不支持内存 SQLite 数据库');
  }
  mkdirSync(dirname(target), { recursive: true });
  const staged = `${target}.recovering-${process.pid}-${Date.now()}`;
  copyFileSync(backupDbFile, staged);
  rmSync(target, { force: true });
  rmSync(`${target}-wal`, { force: true });
  rmSync(`${target}-shm`, { force: true });
  try {
    renameSync(staged, target);
  } catch (error) {
    try {
      copyFileSync(staged, target);
      rmSync(staged, { force: true });
    } catch {
      throw error;
    }
  }
}

/** 恢复 PostgreSQL 数据库（pg_restore --clean --if-exists）。 */
function restorePostgresDatabase(databaseUrl: string, backupDumpFile: string, env: NodeJS.ProcessEnv): void {
  runPostgresTool(
    env.PG_RESTORE_PATH || 'pg_restore',
    ['--clean', '--if-exists', '--no-owner', '--dbname', databaseUrl, backupDumpFile],
    'BACKUP_FAILED',
    env,
  );
}

/** 用备份目录整体替换某个数据子目录（备份未包含时恢复为空目录）。 */
function replaceDirectoryFromBackup(backupRoot: string, dataDir: string, dirName: 'uploads' | 'secrets'): void {
  const target = join(dataDir, dirName);
  const source = join(backupRoot, dirName);
  rmSync(target, { recursive: true, force: true });
  if (existsSync(source)) cpSync(source, target, { recursive: true });
  else mkdirSync(target, { recursive: true });
}

/**
 * 检测当前 schema 中已存在的设备凭证表（TODO 第 6 节的设备凭证迁移尚未落地，
 * 恢复流程对约定的候选表名保持前向兼容：只要表存在且带 `revoked_at` 列就全部撤销）。
 */
async function detectDeviceCredentialTable(db: Database): Promise<string | null> {
  const candidates = ['device_credentials', 'sync_device_credentials', 'user_device_credentials'];
  for (const name of candidates) {
    if (db.driver === 'sqlite') {
      const { rows } = await db.query<{ name: string }>(`PRAGMA table_info(${name})`);
      if (rows.some((row) => row.name === 'revoked_at')) return name;
    } else {
      const { rows } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ? AND column_name = 'revoked_at'`,
        [name],
      );
      if (rows.length > 0) return name;
    }
  }
  return null;
}

/** 执行受控恢复（或 dry-run 计划）。 */
export async function recoverInstance(options: RecoverInstanceOptions): Promise<RecoveryResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? nowIso;
  const backupRoot = resolve(options.backupDir);
  mkdirSync(options.dataDir, { recursive: true });

  // 先校验备份，缺失/损坏/哈希不一致时在触碰任何状态前失败。
  const verified = await verifyServerBackup(backupRoot, { env });

  const lock = await acquireInstanceLock({
    databaseUrl: options.databaseUrl,
    dataDir: options.dataDir,
    ssl: options.ssl,
  });

  let db: Database | undefined;
  try {
    const plan = await buildPlan(options, verified);
    if (options.apply !== true) {
      return {
        ...plan,
        applied: false,
        restored: { database: false, uploads: false, secrets: false, control: false },
        revoked: { sessions: 0, shareLinks: 0, mcpTokens: 0, deviceCredentials: 0 },
        shareTokenSaltRotated: false,
        auditId: null,
      };
    }

    const manifest = verified.manifest;

    // ── 1. 恢复数据库文件 / dump ─────────────────────────────────
    if (manifest.driver === 'sqlite') {
      restoreSqliteDatabase(options.databaseUrl, join(backupRoot, manifest.database.path));
    } else {
      restorePostgresDatabase(options.databaseUrl, join(backupRoot, manifest.database.path), env);
    }

    // ── 2. 恢复 blobs / 票据（uploads）与密钥（secrets）──────────
    replaceDirectoryFromBackup(backupRoot, options.dataDir, 'uploads');
    replaceDirectoryFromBackup(backupRoot, options.dataDir, 'secrets');

    // ── 3. 轮换分享令牌盐 ───────────────────────────────────────
    rotateShareTokenSalt(options.dataDir);

    // ── 4. 打开恢复后的数据库，迁移到当前 schema，撤销凭证并写审计 ──
    db = createDatabase(options.databaseUrl, {
      max: 1,
      ssl: options.ssl,
    });
    await runMigrations(db, resolveMigrationsDir());

    const at = now();
    const identity: InstanceIdentity = {
      instanceId: plan.nextInstanceId,
      epoch: plan.nextEpoch,
      checksum: computeInstanceChecksum(plan.nextInstanceId, plan.nextEpoch),
      updatedAt: at,
    };

    const deviceCredentialTable = await detectDeviceCredentialTable(db);
    let revoked = { sessions: 0, shareLinks: 0, mcpTokens: 0, deviceCredentials: 0 };
    let auditId: string | null = null;
    await db.transaction(async (tx) => {
      const sessionCount = await tx.query<{ total: number }>('SELECT COUNT(*) AS total FROM sessions');
      const mcpCount = await tx.query<{ total: number }>(
        'SELECT COUNT(*) AS total FROM user_mcp_tokens WHERE revoked_at IS NULL',
      );
      const activeShareCount = await tx.query<{ total: number }>(
        'SELECT COUNT(*) AS total FROM share_links WHERE revoked = 0',
      );
      let deviceCredentialCount = 0;
      if (deviceCredentialTable) {
        const countResult = await tx.query<{ total: number }>(
          `SELECT COUNT(*) AS total FROM ${deviceCredentialTable} WHERE revoked_at IS NULL`,
        );
        deviceCredentialCount = Number(countResult.rows[0]?.total ?? 0);
      }
      revoked = {
        sessions: Number(sessionCount.rows[0]?.total ?? 0),
        mcpTokens: Number(mcpCount.rows[0]?.total ?? 0),
        shareLinks: Number(activeShareCount.rows[0]?.total ?? 0),
        deviceCredentials: deviceCredentialCount,
      };

      // 撤销全部会话
      await tx.exec('DELETE FROM sessions');
      // 撤销 MCP 令牌
      await tx.exec('UPDATE user_mcp_tokens SET revoked_at = ? WHERE revoked_at IS NULL', [at]);
      // 撤销全部分享链接（分享令牌盐已轮换，旧链接必须失效）
      await tx.exec('UPDATE share_links SET revoked = 1, revoked_at = ? WHERE revoked = 0', [at]);
      // 撤销全部设备凭证（表名来自固定候选清单，无注入面；当前 schema 尚无该表时跳过）
      if (deviceCredentialTable) {
        await tx.exec(`UPDATE ${deviceCredentialTable} SET revoked_at = ? WHERE revoked_at IS NULL`, [at]);
      }

      await writeInstanceMirror(tx, identity);
      auditId = await writeAudit(tx, {
        actorUserId: 'system:recovery',
        actorRole: 'system',
        action: RECOVERY_AUDIT_ACTION,
        targetType: 'system',
        targetId: identity.instanceId,
        result: 'success',
        beforeSnapshot: {
          controlEpoch: plan.previous.controlEpoch,
          databaseEpoch: plan.previous.databaseEpoch,
          backupEpoch: plan.previous.backupEpoch,
          controlInstanceId: plan.previous.controlInstanceId,
          databaseInstanceId: plan.previous.databaseInstanceId,
          backupInstanceId: plan.previous.backupInstanceId,
        },
        afterSnapshot: {
          instanceId: identity.instanceId,
          epoch: identity.epoch,
          restoredFrom: basename(backupRoot),
          revokedSessions: revoked.sessions,
          // 避免键名包含 token/secret（审计摘要会按敏感键打码）
          revokedMcpCredentials: revoked.mcpTokens,
          revokedShareLinks: revoked.shareLinks,
          revokedDeviceCredentials: revoked.deviceCredentials,
          shareSaltRotated: true,
        },
        reason: options.reason ?? '受控恢复：从校验通过的备份恢复数据库、文件与密钥，轮换分享令牌盐并撤销全部凭证',
        ip: 'local',
        userAgent: 'tripatlas-recover-cli',
        requestId: null,
      });
    });

    // ── 5. 写入新的控制文件（数据库外真相源）────────────────────
    writeInstanceControl(options.dataDir, {
      formatVersion: INSTANCE_CONTROL_FORMAT_VERSION,
      instanceId: identity.instanceId,
      epoch: identity.epoch,
      updatedAt: identity.updatedAt,
    });

    return {
      ...plan,
      applied: true,
      restored: { database: true, uploads: true, secrets: true, control: true },
      revoked,
      shareTokenSaltRotated: true,
      auditId,
    };
  } finally {
    await db?.close().catch(() => undefined);
    await lock.release();
  }
}
