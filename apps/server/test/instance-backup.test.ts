/**
 * 单实例约束、实例身份 epoch、服务端一致性备份与受控恢复测试。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  createServerBackup,
  sha256File,
  verifyServerBackup,
} from '../src/backup/backup.js';
import { createDatabase } from '../src/db/connection.js';
import { MIGRATIONS_DIR, runMigrations } from '../src/db/migrate.js';
import {
  computeInstanceChecksum,
  ensureInstanceIdentity,
  readInstanceControl,
  readInstanceMirror,
  writeInstanceControl,
  writeInstanceMirror,
} from '../src/instance/identity.js';
import { acquireInstanceLock, InstanceLockError, SQLITE_INSTANCE_LOCK_FILENAME } from '../src/instance/lock.js';
import { RECOVERY_AUDIT_ACTION, recoverInstance } from '../src/instance/recovery.js';
import { rotateShareTokenSalt } from '../src/lib/shareTokens.js';
import { createHarness, createPlan, registerUser } from './helpers/harness.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const PG_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

describe('单实例约束', () => {
  it('SQLite：同一数据目录第二个实例拿不到锁，释放后可重新获取', async () => {
    const dir = makeTempDir('tripatlas-lock-');
    try {
      const options = { databaseUrl: `file:${join(dir, 'trip.db')}`, dataDir: dir };
      const first = await acquireInstanceLock(options);
      expect(first.driver).toBe('sqlite');
      expect(first.isHeld()).toBe(true);
      expect(existsSync(join(dir, SQLITE_INSTANCE_LOCK_FILENAME))).toBe(true);

      await expect(acquireInstanceLock(options)).rejects.toMatchObject({
        name: 'InstanceLockError',
        code: 'LOCK_UNAVAILABLE',
      });
      await expect(acquireInstanceLock(options)).rejects.toBeInstanceOf(InstanceLockError);

      await first.release();
      expect(first.isHeld()).toBe(false);
      expect(existsSync(join(dir, SQLITE_INSTANCE_LOCK_FILENAME))).toBe(false);

      const second = await acquireInstanceLock(options);
      expect(second.isHeld()).toBe(true);
      await second.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SQLite：持锁进程已不存在时清理陈旧锁；锁文件损坏时拒绝启动', async () => {
    const dir = makeTempDir('tripatlas-lock-stale-');
    try {
      const options = { databaseUrl: `file:${join(dir, 'trip.db')}`, dataDir: dir };
      // pid=0 一定不是存活进程，用于确定性模拟陈旧锁。
      writeFileSync(
        join(dir, SQLITE_INSTANCE_LOCK_FILENAME),
        JSON.stringify({ driver: 'sqlite', pid: 0, token: 'stale', startedAt: new Date().toISOString() }),
      );
      const lock = await acquireInstanceLock(options);
      expect(lock.isHeld()).toBe(true);
      await lock.release();

      writeFileSync(join(dir, SQLITE_INSTANCE_LOCK_FILENAME), '{not-json');
      await expect(acquireInstanceLock(options)).rejects.toMatchObject({ code: 'LOCK_UNAVAILABLE' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('实例锁丢失后：写入请求被 503 拒绝，/readyz 未就绪，读取探针仍可用', async () => {
    let held = true;
    const harness = await createHarness({ instanceLock: { isHeld: () => held } });
    try {
      const user = await registerUser(harness, 'lock-user@example.com');
      const plan = await createPlan(harness, user.token);
      expect(plan.planId).toBeTruthy();

      held = false;
      const blocked = await harness
        .request()
        .post('/api/plans')
        .set('Authorization', `Bearer ${user.token}`)
        .send({ name: '锁丢失后创建' });
      expect(blocked.status).toBe(503);
      expect(blocked.body.error.code).toBe('INSTANCE_LOCK_LOST');

      const ready = await harness.request().get('/readyz');
      expect(ready.status).toBe(503);
      expect(ready.body).toMatchObject({ status: 'not_ready', reason: 'instance_lock_lost' });

      const health = await harness.request().get('/api/health');
      expect(health.status).toBe(200);
      expect(health.body.ok).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it.skipIf(!PG_URL)('PostgreSQL：会话级咨询锁拒绝第二个实例，释放后可重新获取', async () => {
    const dir = makeTempDir('tripatlas-lock-pg-');
    try {
      const options = { databaseUrl: PG_URL, dataDir: dir };
      const first = await acquireInstanceLock(options);
      await expect(acquireInstanceLock(options)).rejects.toMatchObject({ code: 'LOCK_UNAVAILABLE' });
      await first.release();
      const second = await acquireInstanceLock(options);
      expect(second.isHeld()).toBe(true);
      await second.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('实例身份与 epoch', () => {
  it('首次启动生成 instanceId 与 epoch=1，并校验控制文件与数据库镜像一致', async () => {
    const dir = makeTempDir('tripatlas-identity-');
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      await runMigrations(db, MIGRATIONS_DIR);
      const identity = await ensureInstanceIdentity(db, dir);
      expect(identity.instanceId.length).toBeGreaterThan(0);
      expect(identity.epoch).toBe(1);
      expect(identity.checksum).toBe(computeInstanceChecksum(identity.instanceId, identity.epoch));

      const control = readInstanceControl(dir);
      expect(control).toMatchObject({
        formatVersion: 1,
        instanceId: identity.instanceId,
        epoch: 1,
      });
      const mirror = await readInstanceMirror(db);
      expect(mirror).toMatchObject({
        instance_id: identity.instanceId,
        epoch: 1,
        checksum: identity.checksum,
      });

      // 二次启动返回同一身份
      const again = await ensureInstanceIdentity(db, dir);
      expect(again.instanceId).toBe(identity.instanceId);
      expect(again.epoch).toBe(1);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('控制文件与镜像不一致、单侧缺失或镜像校验失败时拒绝启动', async () => {
    const dir = makeTempDir('tripatlas-identity-diverge-');
    const db = createDatabase(`file:${join(dir, 'trip.db')}`);
    try {
      await runMigrations(db, MIGRATIONS_DIR);
      const identity = await ensureInstanceIdentity(db, dir);

      // epoch 不一致
      writeInstanceControl(dir, {
        formatVersion: 1,
        instanceId: identity.instanceId,
        epoch: 2,
        updatedAt: new Date().toISOString(),
      });
      await expect(ensureInstanceIdentity(db, dir)).rejects.toMatchObject({
        name: 'InstanceIdentityError',
        code: 'INSTANCE_DIVERGED',
      });
      writeInstanceControl(dir, {
        formatVersion: 1,
        instanceId: identity.instanceId,
        epoch: 1,
        updatedAt: identity.updatedAt,
      });

      // 镜像校验值被篡改
      await db.exec('UPDATE server_instance_meta SET checksum = ? WHERE id = 1', ['0'.repeat(64)]);
      await expect(ensureInstanceIdentity(db, dir)).rejects.toMatchObject({ code: 'INSTANCE_MIRROR_INVALID' });
      await writeInstanceMirror(db, identity);

      // 只有控制文件（镜像缺失）
      await db.exec('DELETE FROM server_instance_meta WHERE id = 1');
      await expect(ensureInstanceIdentity(db, dir)).rejects.toMatchObject({ code: 'INSTANCE_DIVERGED' });
      await writeInstanceMirror(db, identity);

      // 只有镜像（控制文件缺失）
      rmSync(join(dir, 'instance-control.json'));
      await expect(ensureInstanceIdentity(db, dir)).rejects.toMatchObject({ code: 'INSTANCE_DIVERGED' });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** 构造一个含业务数据、附件与密钥的可恢复实例。 */
async function setupRecoverableInstance(root: string): Promise<{
  dataDir: string;
  databaseUrl: string;
  backupDir: string;
  instanceId: string;
}> {
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const databaseUrl = `file:${join(dataDir, 'trip.db')}`;
  const backupDir = join(root, 'backups');
  const db = createDatabase(databaseUrl);
  try {
    await runMigrations(db, MIGRATIONS_DIR);
    const identity = await ensureInstanceIdentity(db, dataDir);
    const now = '2026-01-01T00:00:00.000Z';
    await db.exec(
      'INSERT INTO users (id, email, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ['u1', 'recover@example.com', 'scrypt$dummy', '恢复用户', now, now],
    );
    await db.exec(
      'INSERT INTO plans (id, owner_user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      ['p1', 'u1', 'Original Plan', now, now],
    );
    await db.exec('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [
      'session-hash-1',
      'u1',
      now,
      '2099-01-01T00:00:00.000Z',
    ]);
    await db.exec(
      `INSERT INTO share_links (id, plan_id, token_hash, token_ciphertext, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['sh1', 'p1', 'share-hash-1', null, 'm1', now],
    );
    await db.exec(
      `INSERT INTO user_mcp_tokens (id, user_id, token_hash, token_ciphertext, token_hint, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ['tok1', 'u1', 'mcp-hash-1', 'cipher', 'abcd', now],
    );
    // 设备凭证表由 007 迁移创建：恢复流程应撤销其中全部未撤销凭证。
    await db.exec(
      `INSERT INTO device_credentials
         (id, user_id, label, token_hash, token_hint, created_at, last_used_at, revoked_at, revoked_reason, rotated_from_id)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
      ['dc1', 'u1', '测试设备', 'device-hash-1', 'ttd_…0000', now],
    );

    mkdirSync(join(dataDir, 'uploads', 'nested'), { recursive: true });
    writeFileSync(join(dataDir, 'uploads', 'receipt1.png'), 'original-receipt-bytes');
    writeFileSync(join(dataDir, 'uploads', 'nested', 'blob.bin'), Buffer.from([1, 2, 3, 4]));
    mkdirSync(join(dataDir, 'secrets'), { recursive: true });
    writeFileSync(join(dataDir, 'secrets', 'jwt_secret'), `${'j'.repeat(40)}\n`);
    writeFileSync(join(dataDir, 'secrets', 'share_token_salt'), `${'s'.repeat(40)}\n`);

    return { dataDir, databaseUrl, backupDir, instanceId: identity.instanceId };
  } finally {
    await db.close();
  }
}

describe('服务端一致性备份', () => {
  it('备份包含数据库、uploads、secrets、控制元数据与 manifest，并检测缺失/损坏/哈希', async () => {
    const root = makeTempDir('tripatlas-backup-');
    try {
      const setup = await setupRecoverableInstance(root);
      const fixedNow = new Date('2026-01-02T03:04:05.000Z');
      const created = await createServerBackup({
        databaseUrl: setup.databaseUrl,
        dataDir: setup.dataDir,
        backupDir: setup.backupDir,
        now: fixedNow,
      });

      expect(created.backupName).toBe('trip-20260102T030405Z');
      expect(created.backupDir).toBe(join(setup.backupDir, 'trip-20260102T030405Z'));
      const manifest = created.manifest;
      expect(manifest).toMatchObject({
        format: 'tripatlas-server-backup',
        formatVersion: 1,
        driver: 'sqlite',
        identity: { instanceId: setup.instanceId, epoch: 1 },
        directories: { uploads: true, secrets: true },
      });
      const paths = manifest.files.map((entry) => entry.path).sort();
      expect(paths).toEqual(
        [
          'instance-control.json',
          'secrets/jwt_secret',
          'secrets/share_token_salt',
          'uploads/nested/blob.bin',
          'uploads/receipt1.png',
        ].sort(),
      );
      expect(manifest.files.find((entry) => entry.kind === 'control')?.path).toBe('instance-control.json');

      // 正式备份目录里不残留临时目录
      const entries = readFileSync(join(setup.backupDir, 'trip-20260102T030405Z', 'manifest.json'), 'utf8');
      expect(entries).toContain('"format": "tripatlas-server-backup"');
      await expect(verifyServerBackup(created.backupDir)).resolves.toMatchObject({
        backupDir: created.backupDir,
      });

      // 文件内容同长度篡改 → SHA-256 不一致
      const tamperedFile = join(created.backupDir, 'uploads', 'receipt1.png');
      const originalContent = readFileSync(tamperedFile);
      writeFileSync(tamperedFile, Buffer.from(originalContent.toString().replace('original', 'tampered')));
      expect(readFileSync(tamperedFile).length).toBe(originalContent.length);
      await expect(verifyServerBackup(created.backupDir)).rejects.toMatchObject({
        code: 'BACKUP_VERIFY_FAILED',
      });
      writeFileSync(tamperedFile, originalContent);

      // 缺失文件
      rmSync(join(created.backupDir, 'secrets', 'jwt_secret'));
      await expect(verifyServerBackup(created.backupDir)).rejects.toThrow(/缺失/);
      writeFileSync(join(created.backupDir, 'secrets', 'jwt_secret'), `${'j'.repeat(40)}\n`);

      // 数据库文件损坏（哈希/大小变化）
      const dbFile = join(created.backupDir, 'database.db');
      writeFileSync(dbFile, `${readFileSync(dbFile).toString('latin1')}corrupt`, 'latin1');
      await expect(verifyServerBackup(created.backupDir)).rejects.toMatchObject({
        code: 'BACKUP_VERIFY_FAILED',
      });

      const dbHash = await sha256File(dbFile);
      expect(dbHash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('受控恢复 CLI 核心流程', () => {
  it('dry-run 仅计算计划；apply 恢复数据库/文件/密钥、epoch+1、轮换盐、撤销会话与令牌并写审计', async () => {
    const root = makeTempDir('tripatlas-recover-');
    try {
      const setup = await setupRecoverableInstance(root);
      const backup = await createServerBackup({
        databaseUrl: setup.databaseUrl,
        dataDir: setup.dataDir,
        backupDir: setup.backupDir,
        now: new Date('2026-01-02T03:04:05.000Z'),
      });
      const oldSalt = readFileSync(join(setup.dataDir, 'secrets', 'share_token_salt'), 'utf8').trim();

      // 备份之后篡改现场：计划名、epoch（控制文件 2、数据库镜像 4）、附件、密钥，并增加额外文件
      const liveDb = createDatabase(setup.databaseUrl);
      try {
        await liveDb.exec("UPDATE plans SET name = 'MUTATED' WHERE id = 'p1'");
        await liveDb.transaction(async (tx) => {
          await writeInstanceMirror(tx, {
            instanceId: setup.instanceId,
            epoch: 4,
            checksum: computeInstanceChecksum(setup.instanceId, 4),
            updatedAt: '2026-01-03T00:00:00.000Z',
          });
        });
      } finally {
        await liveDb.close();
      }
      writeInstanceControl(setup.dataDir, {
        formatVersion: 1,
        instanceId: setup.instanceId,
        epoch: 2,
        updatedAt: '2026-01-03T00:00:00.000Z',
      });
      writeFileSync(join(setup.dataDir, 'uploads', 'receipt1.png'), 'mutated-receipt-bytes');
      writeFileSync(join(setup.dataDir, 'uploads', 'extra.txt'), 'should be removed');
      writeFileSync(join(setup.dataDir, 'secrets', 'jwt_secret'), `${'x'.repeat(40)}\n`);

      // dry-run：计划为 max(2, 4, 1) + 1 = 5，且不改动任何现场
      const dryRun = await recoverInstance({
        backupDir: backup.backupDir,
        dataDir: setup.dataDir,
        databaseUrl: setup.databaseUrl,
        apply: false,
      });
      expect(dryRun.applied).toBe(false);
      expect(dryRun.nextEpoch).toBe(5);
      expect(dryRun.nextInstanceId).toBe(setup.instanceId);
      expect(dryRun.previous).toMatchObject({
        controlEpoch: 2,
        databaseEpoch: 4,
        backupEpoch: 1,
      });
      expect(readInstanceControl(setup.dataDir)?.epoch).toBe(2);
      expect(readFileSync(join(setup.dataDir, 'uploads', 'receipt1.png'), 'utf8')).toBe('mutated-receipt-bytes');

      // 损坏的备份在触碰现场前即被拒绝（同长度篡改触发哈希不一致）
      const tamperedBackup = join(root, 'tampered-backup');
      cpSync(backup.backupDir, tamperedBackup, { recursive: true });
      const tamperedUpload = join(tamperedBackup, 'uploads', 'receipt1.png');
      writeFileSync(tamperedUpload, Buffer.from('ORIGINAL-RECEIPT-BYTES'));
      await expect(
        recoverInstance({
          backupDir: tamperedBackup,
          dataDir: setup.dataDir,
          databaseUrl: setup.databaseUrl,
          apply: true,
        }),
      ).rejects.toThrow(/SHA-256|大小/);
      expect(readInstanceControl(setup.dataDir)?.epoch).toBe(2);

      // apply：受控恢复
      const recoveryAt = '2026-02-03T04:05:06.000Z';
      const applied = await recoverInstance({
        backupDir: backup.backupDir,
        dataDir: setup.dataDir,
        databaseUrl: setup.databaseUrl,
        apply: true,
        reason: '演练恢复',
        now: () => recoveryAt,
      });
      expect(applied.applied).toBe(true);
      expect(applied.nextEpoch).toBe(5);
      expect(applied.nextInstanceId).toBe(setup.instanceId);
      expect(applied.restored).toEqual({ database: true, uploads: true, secrets: true, control: true });
      expect(applied.revoked).toEqual({ sessions: 1, shareLinks: 1, mcpTokens: 1, deviceCredentials: 1 });
      expect(applied.shareTokenSaltRotated).toBe(true);
      expect(applied.auditId).toBeTruthy();

      // 控制文件与数据库镜像均为新 epoch 且校验一致
      const control = readInstanceControl(setup.dataDir);
      expect(control).toMatchObject({ instanceId: setup.instanceId, epoch: 5, updatedAt: recoveryAt });
      const restoredDb = createDatabase(setup.databaseUrl);
      try {
        const mirror = await readInstanceMirror(restoredDb);
        expect(mirror).toMatchObject({
          instance_id: setup.instanceId,
          epoch: 5,
          checksum: computeInstanceChecksum(setup.instanceId, 5),
        });
        await expect(ensureInstanceIdentity(restoredDb, setup.dataDir)).resolves.toMatchObject({ epoch: 5 });

        const plan = await restoredDb.query<{ name: string }>("SELECT name FROM plans WHERE id = 'p1'");
        expect(plan.rows[0]?.name).toBe('Original Plan');

        const sessions = await restoredDb.query<{ total: number }>('SELECT COUNT(*) AS total FROM sessions');
        expect(Number(sessions.rows[0]?.total)).toBe(0);

        const shares = await restoredDb.query<{ revoked: number; revoked_at: string | null }>(
          "SELECT revoked, revoked_at FROM share_links WHERE id = 'sh1'",
        );
        expect(Number(shares.rows[0]?.revoked)).toBe(1);
        expect(shares.rows[0]?.revoked_at).toBe(recoveryAt);

        const mcp = await restoredDb.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM user_mcp_tokens WHERE id = 'tok1'",
        );
        expect(mcp.rows[0]?.revoked_at).toBe(recoveryAt);

        const device = await restoredDb.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM device_credentials WHERE id = 'dc1'",
        );
        expect(device.rows[0]?.revoked_at).toBe(recoveryAt);

        const audit = await restoredDb.query<{
          actor_user_id: string;
          action: string;
          result: string;
          reason: string;
          after_snapshot: string;
          before_snapshot: string;
        }>('SELECT actor_user_id, action, result, reason, after_snapshot, before_snapshot FROM audit_log WHERE id = ?', [
          applied.auditId,
        ]);
        expect(audit.rows[0]).toMatchObject({
          actor_user_id: 'system:recovery',
          action: RECOVERY_AUDIT_ACTION,
          result: 'success',
          reason: '演练恢复',
        });
        expect(JSON.parse(audit.rows[0]?.after_snapshot ?? '{}')).toMatchObject({
          instanceId: setup.instanceId,
          epoch: 5,
          shareSaltRotated: true,
          revokedSessions: 1,
        });
        expect(JSON.parse(audit.rows[0]?.before_snapshot ?? '{}')).toMatchObject({
          controlEpoch: 2,
          databaseEpoch: 4,
          backupEpoch: 1,
        });
      } finally {
        await restoredDb.close();
      }

      // 附件与密钥恢复为备份内容；恢复后产生的额外文件被清理
      expect(readFileSync(join(setup.dataDir, 'uploads', 'receipt1.png'), 'utf8')).toBe('original-receipt-bytes');
      expect(readFileSync(join(setup.dataDir, 'uploads', 'nested', 'blob.bin')).length).toBe(4);
      expect(existsSync(join(setup.dataDir, 'uploads', 'extra.txt'))).toBe(false);
      expect(readFileSync(join(setup.dataDir, 'secrets', 'jwt_secret'), 'utf8').trim()).toBe('j'.repeat(40));

      // 分享令牌盐已轮换（新盐长度 64 且不同于旧盐）
      const newSalt = readFileSync(join(setup.dataDir, 'secrets', 'share_token_salt'), 'utf8').trim();
      expect(newSalt).not.toBe(oldSalt);
      expect(newSalt.length).toBe(64);
      expect(rotateShareTokenSalt(setup.dataDir).length).toBe(64);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('回滚演练：同步写入后仅允许受控恢复，备份前的计划与库状态还原且 epoch 提升', async () => {
    const root = makeTempDir('tripatlas-rollback-drill-');
    try {
      const setup = await setupRecoverableInstance(root);
      const backup = await createServerBackup({
        databaseUrl: setup.databaseUrl,
        dataDir: setup.dataDir,
        backupDir: setup.backupDir,
        now: new Date('2026-01-02T03:04:05.000Z'),
      });
      const liveDb = createDatabase(setup.databaseUrl);
      try {
        await liveDb.exec("UPDATE plans SET name = 'SYNCED' WHERE id = 'p1'");
        await liveDb.exec(
          `INSERT INTO plan_libraries
             (id, account_user_id, epoch, library_seq, purge_watermark, protocol_version, merge_rules_version, created_at, updated_at)
           VALUES ('lib-drill', 'u1', 1, 5, 0, 1, 1, '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')`,
        );
      } finally {
        await liveDb.close();
      }

      const dryRun = await recoverInstance({
        backupDir: backup.backupDir,
        dataDir: setup.dataDir,
        databaseUrl: setup.databaseUrl,
        apply: false,
      });
      expect(dryRun.nextEpoch).toBe(2);
      const dryDb = createDatabase(setup.databaseUrl);
      try {
        const plan = await dryDb.query<{ name: string }>("SELECT name FROM plans WHERE id = 'p1'");
        expect(plan.rows[0]?.name).toBe('SYNCED');
        const library = await dryDb.query<{ total: number }>(
          "SELECT COUNT(*) AS total FROM plan_libraries WHERE id = 'lib-drill'",
        );
        expect(Number(library.rows[0]?.total)).toBe(1);
      } finally {
        await dryDb.close();
      }

      const applied = await recoverInstance({
        backupDir: backup.backupDir,
        dataDir: setup.dataDir,
        databaseUrl: setup.databaseUrl,
        apply: true,
        reason: '回滚演练',
      });
      expect(applied.nextEpoch).toBe(2);
      expect(applied.revoked.deviceCredentials).toBe(1);
      const restoredDb = createDatabase(setup.databaseUrl);
      try {
        const plan = await restoredDb.query<{ name: string }>("SELECT name FROM plans WHERE id = 'p1'");
        expect(plan.rows[0]?.name).toBe('Original Plan');
        const library = await restoredDb.query<{ total: number }>(
          "SELECT COUNT(*) AS total FROM plan_libraries WHERE id = 'lib-drill'",
        );
        expect(Number(library.rows[0]?.total)).toBe(0);
        const device = await restoredDb.query<{ revoked_at: string | null }>(
          "SELECT revoked_at FROM device_credentials WHERE id = 'dc1'",
        );
        expect(device.rows[0]?.revoked_at).toBeTruthy();
        const audit = await restoredDb.query<{ action: string; reason: string }>(
          'SELECT action, reason FROM audit_log WHERE id = ?',
          [applied.auditId],
        );
        expect(audit.rows[0]).toMatchObject({ action: RECOVERY_AUDIT_ACTION, reason: '回滚演练' });
      } finally {
        await restoredDb.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('恢复期间服务端持锁时拒绝恢复；全新数据目录可从备份恢复且 epoch = 备份值 + 1', async () => {
    const root = makeTempDir('tripatlas-recover-fresh-');
    try {
      const setup = await setupRecoverableInstance(root);
      const backup = await createServerBackup({
        databaseUrl: setup.databaseUrl,
        dataDir: setup.dataDir,
        backupDir: setup.backupDir,
        now: new Date('2026-01-02T03:04:05.000Z'),
      });

      // 全新数据目录；先模拟服务端仍在运行（持有同一数据目录的实例锁）
      const freshRoot = join(root, 'fresh');
      mkdirSync(freshRoot, { recursive: true });
      const freshDataDir = join(freshRoot, 'data');
      mkdirSync(freshDataDir, { recursive: true });
      const freshDatabaseUrl = `file:${join(freshDataDir, 'trip.db')}`;
      const blocker = await acquireInstanceLock({ databaseUrl: freshDatabaseUrl, dataDir: freshDataDir });
      await expect(
        recoverInstance({
          backupDir: backup.backupDir,
          dataDir: freshDataDir,
          databaseUrl: freshDatabaseUrl,
          apply: true,
        }),
      ).rejects.toMatchObject({ code: 'LOCK_UNAVAILABLE' });
      await blocker.release();

      const recovered = await recoverInstance({
        backupDir: backup.backupDir,
        dataDir: freshDataDir,
        databaseUrl: freshDatabaseUrl,
        apply: true,
        now: () => '2026-03-04T05:06:07.000Z',
      });
      expect(recovered.applied).toBe(true);
      expect(recovered.nextEpoch).toBe(2);
      expect(recovered.nextInstanceId).toBe(setup.instanceId);
      expect(recovered.previous).toMatchObject({ controlEpoch: null, databaseEpoch: null, backupEpoch: 1 });
      expect(readInstanceControl(freshDataDir)).toMatchObject({ instanceId: setup.instanceId, epoch: 2 });

      const restoredDb = createDatabase(freshDatabaseUrl);
      try {
        const account = await restoredDb.query<{ total: number }>(
          "SELECT COUNT(*) AS total FROM users WHERE id = 'u1'",
        );
        expect(Number(account.rows[0]?.total)).toBe(1);
      } finally {
        await restoredDb.close();
      }
      expect(readFileSync(join(freshDataDir, 'uploads', 'receipt1.png'), 'utf8')).toBe('original-receipt-bytes');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
