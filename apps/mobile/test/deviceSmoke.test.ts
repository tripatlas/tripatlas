import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateWorkspaceBackupTables } from '@tripatlas/core';

import {
  buildBulkPlanBackup,
  buildDuplicatePlanBackup,
  ensureGlobalShellThenTab,
  isEmulatorDevice,
  mutateDbForUpgradeFailure,
  parseArgs,
  parseDfAvailableKb,
  readUserVersion,
  resolveApkPath,
} from '../scripts/device-smoke.mjs';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const REQUIRED_TABLES = [
  'meta',
  'plans',
  'plan_members',
  'plan_member_accounts',
  'itinerary_versions',
  'expenses',
  'drafts',
  'templates',
  'ai_configs',
  'ai_jobs',
  'attachments',
];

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
      allowRealDevice: false,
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
        '--allow-real-device',
      ]),
    ).toMatchObject({
      serial: 'emulator-7400',
      port: 9333,
      install: true,
      write: true,
      lifecycle: true,
      faults: true,
      lowStorage: true,
      allowRealDevice: true,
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

  it('重复主键备份 JSON 使用当前格式、含全部必需表与两条相同 ID 的计划', () => {
    const parsed = JSON.parse(buildDuplicatePlanBackup('测试计划'));
    expect(parsed.format).toBe('tripatlas-local-backup');
    expect(parsed.formatVersion).toBe(2);
    expect(Object.keys(parsed.tables)).toEqual(REQUIRED_TABLES);
    expect(parsed.tables.plans).toHaveLength(2);
    expect(parsed.tables.plans[0].id).toBe(parsed.tables.plans[1].id);
    expect(parsed.files).toEqual({});
    expect(() => validateWorkspaceBackupTables(parsed.tables)).not.toThrow();
  });

  it('低存储批量备份以真实导出备份为模板并保留完整表结构，生成唯一 ID 的大量计划', () => {
    const template = { id: 'p1', title: '模板计划', owner_user_id: 'u1', created_at: 't', updated_at: 't' };
    const meta = [{ key: 'workspace', value: '{"id":"local"}' }];
    const base = {
      format: 'tripatlas-local-backup',
      formatVersion: 2,
      exportedAt: 't',
      workspace: { id: 'local', name: '我的旅行空间', createdAt: 't', mode: 'local' },
      tables: {
        meta,
        plans: [template],
        plan_members: [],
        plan_member_accounts: [],
        itinerary_versions: [],
        expenses: [],
        drafts: [],
        templates: [],
        ai_configs: [],
        ai_jobs: [],
        attachments: [],
      },
      files: {},
      missingFiles: [],
    };
    const parsed = JSON.parse(buildBulkPlanBackup(base, 3));
    expect(parsed.formatVersion).toBe(2);
    expect(Object.keys(parsed.tables)).toEqual(REQUIRED_TABLES);
    expect(parsed.tables.meta).toEqual(meta);
    expect(parsed.tables.plans).toHaveLength(3);
    expect(new Set(parsed.tables.plans.map((plan: { id: string }) => plan.id)).size).toBe(3);
    expect(parsed.tables.plans[0].title).toBe('低存储恢复计划 1');
    expect(parsed.files).toEqual({});
    expect(parsed.missingFiles).toEqual([]);
    expect(() => validateWorkspaceBackupTables(parsed.tables)).not.toThrow();
    expect(() => buildBulkPlanBackup({ tables: { plans: [] } })).toThrow('计划模板行');
    const member = { plan_id: 'p1', member_id: 'm1', role: 'owner' };
    const account = { plan_id: 'p1', member_id: 'm1', user_id: null };
    const bulk = JSON.parse(buildBulkPlanBackup({
      ...base, tables: { ...base.tables, plan_members: [member], plan_member_accounts: [account] },
    }, 2, { preserveExisting: true, runId: 'retry' }));
    expect(bulk.tables.plans).toHaveLength(3);
    for (const [index, plan] of bulk.tables.plans.entries()) {
      expect(bulk.tables.plan_members[index]).toEqual({ ...member, plan_id: plan.id });
      expect(bulk.tables.plan_member_accounts[index]).toEqual({ ...account, plan_id: plan.id });
    }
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
    expect(parseDfAvailableKb('/dev/block/dm-6 6082144 1285712 4654220 22% /data/user/0', NaN)).toBe(4654220);
    expect(parseDfAvailableKb('/dev/block/dm-6 6082144 6082144 0 100% /data/user/0', NaN)).toBe(0);
    expect(parseDfAvailableKb(output.replace('/data', '/metadata'), NaN)).toBeNaN();
    expect(parseDfAvailableKb('')).toBe(0);
  });
});

describe('设备冒烟全局壳导航辅助', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  function makeEvaluate(): (expression: string) => Promise<unknown> {
    return async (expression) => new Function(`return (${expression})`)() as unknown;
  }

  it('从工作区经 workspace-back 回到全局壳后再从 current-user 进入设置', async () => {
    document.body.innerHTML = '<div data-testid="plan-workspace"><button data-testid="workspace-back">返回</button></div>';
    const clicks: string[] = [];
    document.querySelector('[data-testid="workspace-back"]')?.addEventListener('click', () => {
      clicks.push('workspace-back');
      document.body.innerHTML = `
        <nav class="ta-tabbar">
          <a id="tab-plans" href="#/plans">我的计划</a>
          <a id="tab-templates" href="#/templates">生成行程</a>
        </nav>
        <a data-testid="current-user" id="current-user" href="#/settings" aria-label="设置">设置</a>
      `;
      document.querySelector('[data-testid="current-user"]')?.addEventListener('click', () => clicks.push('current-user'));
    });

    await expect(ensureGlobalShellThenTab(makeEvaluate(), '设置')).resolves.toBe(true);
    expect(clicks).toEqual(['workspace-back', 'current-user']);
  });

  it('从资料页经 profile-back 回到全局壳后按底栏标签切到我的计划', async () => {
    document.body.innerHTML = '<div class="ta-focus-shell"><button data-testid="profile-back">返回</button></div>';
    const clicks: string[] = [];
    document.querySelector('[data-testid="profile-back"]')?.addEventListener('click', () => {
      clicks.push('profile-back');
      document.body.innerHTML = `
        <nav class="ta-tabbar">
          <a id="tab-plans" href="#/plans">我的计划</a>
          <a id="tab-templates" href="#/templates">生成行程</a>
        </nav>
        <a data-testid="current-user" id="current-user" href="#/settings" aria-label="设置">设置</a>
      `;
      document.querySelector('#tab-plans')?.addEventListener('click', () => clicks.push('tab-plans'));
      document.querySelector('[data-testid="current-user"]')?.addEventListener('click', () => clicks.push('current-user'));
    });

    await expect(ensureGlobalShellThenTab(makeEvaluate(), '我的计划')).resolves.toBe(true);
    expect(clicks).toEqual(['profile-back', 'tab-plans']);
  });
});
