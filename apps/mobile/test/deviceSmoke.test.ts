import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  buildBulkPlanBackup,
  buildDuplicatePlanBackup,
  isEmulatorDevice,
  mutateDbForUpgradeFailure,
  parseArgs,
  parseDfAvailableKb,
  readUserVersion,
  resolveApkPath,
} from '../scripts/device-smoke.mjs';
import { SMOKE_SELECTORS } from '../scripts/smokeSelectors.mjs';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

describe('设备冒烟脚本参数', () => {
  it('默认参数指向 debug APK 与 9222 端口', () => {
    expect(parseArgs([])).toEqual({
      serial: '',
      port: 9222,
      apk: 'apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk',
      install: false,
      write: false,
      lifecycle: false,
      faults: false,
      lowStorage: false,
    });
  });

  it('支持指定设备、端口、写检查、生命周期与故障注入，并拒绝非法端口', () => {
    expect(
      parseArgs([
        '--serial',
        'emulator-7400',
        '--port',
        '9333',
        '--install',
        '--write',
        '--lifecycle',
        '--faults',
        '--low-storage',
      ]),
    ).toMatchObject({
      serial: 'emulator-7400',
      port: 9333,
      install: true,
      write: true,
      lifecycle: true,
      faults: true,
      lowStorage: true,
    });
    expect(() => parseArgs(['--port', '0'])).toThrow('--port');
  });

  it('--low-storage 必须与 --faults 同时启用', () => {
    expect(() => parseArgs(['--low-storage'])).toThrow('--faults');
    expect(() => parseArgs(['--faults', '--low-storage'])).not.toThrow();
  });

  it('APK 相对路径从仓库根目录解析，绝对路径保持原样', () => {
    expect(resolveApkPath('apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk')).toMatch(
      /[\\/]apps[\\/]mobile[\\/]android[\\/]app[\\/]build[\\/]outputs[\\/]apk[\\/]debug[\\/]app-debug\.apk$/,
    );
    const absoluteApk = join(tmpdir(), 'tripatlas-app-debug.apk');
    expect(resolveApkPath(absoluteApk)).toBe(absoluteApk);
  });
});

describe('设备冒烟故障注入辅助', () => {
  it('仅允许模拟器执行故障注入', () => {
    expect(isEmulatorDevice('emulator-7400', {})).toBe(true);
    expect(isEmulatorDevice('abc', { 'ro.kernel.qemu': '1' })).toBe(true);
    expect(isEmulatorDevice('abc', { 'ro.product.model': 'sdk_gphone64_x86_64' })).toBe(true);
    expect(isEmulatorDevice('R5CT123', { 'ro.product.model': 'SM-S918B', 'ro.hardware': 'qcom' })).toBe(false);
  });

  it('重复主键备份 JSON 通过基础字段结构并含两条相同 ID 的计划', () => {
    const parsed = JSON.parse(buildDuplicatePlanBackup('测试计划'));
    expect(parsed.format).toBe('tripatlas-local-backup');
    expect(parsed.formatVersion).toBe(1);
    expect(parsed.tables.plans).toHaveLength(2);
    expect(parsed.tables.plans[0].id).toBe(parsed.tables.plans[1].id);
    expect(parsed.files).toEqual({});
  });

  it('低存储批量备份以真实导出备份为模板并生成唯一 ID 的大量计划', () => {
    const template = { id: 'p1', title: '模板计划', owner_user_id: 'u1', created_at: 't', updated_at: 't' };
    const base = {
      format: 'tripatlas-local-backup',
      formatVersion: 2,
      exportedAt: 't',
      workspace: { id: 'local', name: '我的旅行空间', createdAt: 't', mode: 'local' },
      tables: { meta: [], plans: [template] },
      files: {},
      missingFiles: [],
    };
    const parsed = JSON.parse(buildBulkPlanBackup(base, 3));
    expect(parsed.formatVersion).toBe(2);
    expect(parsed.tables.plans).toHaveLength(3);
    expect(new Set(parsed.tables.plans.map((plan: { id: string }) => plan.id)).size).toBe(3);
    expect(parsed.tables.plans[0].title).toBe('低存储恢复计划 1');
    expect(parsed.files).toEqual({});
    expect(() => buildBulkPlanBackup({ tables: { plans: [] } })).toThrow('计划模板行');
  });

  it('升级失败注入把 user_version 置 0 并制造会导致初始迁移建索引失败的表结构', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tripatlas-upgrade-mutation-'));
    try {
      const dbPath = join(dir, 'workspace.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`CREATE TABLE attachments (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL,
        expense_id TEXT,
        created_at TEXT NOT NULL
      )`);
      db.exec('PRAGMA user_version = 1');
      db.close();

      mutateDbForUpgradeFailure(dbPath);
      expect(readUserVersion(dbPath)).toBe(0);

      const check = new DatabaseSync(dbPath);
      try {
        expect(() =>
          check.exec('CREATE INDEX idx_local_attachments_expense ON attachments (plan_id, expense_id, created_at ASC)'),
        ).toThrow(/no such column/);
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('解析 df -k /data 的可用空间', () => {
    const output =
      'Filesystem     1K-blocks     Used Available Use% Mounted on\n' +
      '/dev/block/dm-1   5898240  1234567   4663673  21% /data\n';
    expect(parseDfAvailableKb(output)).toBe(4663673);
    expect(parseDfAvailableKb('')).toBe(0);
  });
});

describe('设备冒烟选择器与场景约束', () => {
  it('关键选择器与共享 UI 的类名和 data-testid 一致', () => {
    expect(SMOKE_SELECTORS.planTitle).toBe('.ta-plancard__title');
    expect(SMOKE_SELECTORS.backupExport).toBe('[data-testid="backup-export"]');
    expect(SMOKE_SELECTORS.restoreInput).toBe('[data-testid="backup-restore-input"]');
    expect(SMOKE_SELECTORS.syncConnectionSummary).toBe('[data-testid="sync-connection-summary"]');
    expect(SMOKE_SELECTORS.syncBindBegin).toBe('[data-testid="sync-bind-begin"]');
    expect(SMOKE_SELECTORS.syncConflictsPage).toBe('[data-testid="sync-conflicts-page"]');
    expect(SMOKE_SELECTORS.syncConflictsEmpty).toBe('[data-testid="sync-conflicts-empty"]');
  });

  it('单机与双端冒烟脚本共用选择器，且双端脚本覆盖离线收敛与回前台刷新场景', () => {
    const deviceSmoke = readFileSync(resolve(process.cwd(), 'scripts', 'device-smoke.mjs'), 'utf8');
    const syncSmoke = readFileSync(resolve(process.cwd(), 'scripts', 'sync-https-smoke.mjs'), 'utf8');
    expect(deviceSmoke).toContain('SMOKE_SELECTORS');
    expect(deviceSmoke).toContain('SMOKE_SELECTORS.backupExport');
    expect(deviceSmoke).toContain('SMOKE_SELECTORS.restoreInput');
    expect(deviceSmoke).not.toContain('备份内容预览');
    expect(deviceSmoke).not.toContain('恢复备份内容');
    expect(syncSmoke).toContain('SMOKE_SELECTORS');
    expect(syncSmoke).toContain('SEL.planTitle');
    expect(syncSmoke).toContain('foregroundRefresh');
    expect(syncSmoke).toContain('waitConflictsEmptyOnCurrentPage');
    expect(syncSmoke).not.toContain('sync_maintenance_window');
    expect(syncSmoke).not.toContain('textarea[aria-label="恢复备份内容"]');
  });
});
