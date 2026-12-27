import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_BACKUP_TABLE_NAMES,
  validateWorkspaceBackupTables,
} from '../src/index.js';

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
] as const;

function completeTables(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    meta: [],
    plans: [],
    plan_members: [],
    plan_member_accounts: [],
    itinerary_versions: [],
    expenses: [],
    drafts: [],
    templates: [],
    ai_configs: [],
    ai_jobs: [],
    attachments: [],
    ...overrides,
  };
}

describe('validateWorkspaceBackupTables', () => {
  it('必需表清单固定为 11 张本地业务表', () => {
    expect(WORKSPACE_BACKUP_TABLE_NAMES).toEqual(REQUIRED_TABLES);
  });

  it('接受包含全部必需表的空工作区备份', () => {
    expect(validateWorkspaceBackupTables(completeTables())).toEqual(completeTables());
  });

  it('接受各表记录并保持原始表对象', () => {
    const tables = completeTables({
      plans: [{ id: 'p1', title: '计划' }],
      expenses: [{ id: 'e1', amount: 100 }],
      attachments: [{ id: 'a1', sha256: null }],
    });
    expect(validateWorkspaceBackupTables(tables)).toEqual(tables);
    expect(validateWorkspaceBackupTables(tables)).toBe(tables);
  });

  it.each(REQUIRED_TABLES)('缺少必需数据表 %s 时拒绝', (table) => {
    const tables = completeTables();
    delete tables[table];
    expect(() => validateWorkspaceBackupTables(tables)).toThrow(`备份文件缺少必需数据表：${table}`);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['数组', []],
    ['字符串', 'tables'],
  ])('数据表内容为 %s 时拒绝', (_label, value) => {
    expect(() => validateWorkspaceBackupTables(value)).toThrow('备份文件缺少数据表内容');
  });

  it('拒绝未知数据表', () => {
    expect(() => validateWorkspaceBackupTables(completeTables({ sync_binding: [] }))).toThrow(
      '备份包含未知数据表：sync_binding',
    );
  });

  it.each(REQUIRED_TABLES)('数据表 %s 的内容不是数组时拒绝', (table) => {
    expect(() => validateWorkspaceBackupTables(completeTables({ [table]: {} }))).toThrow(
      `备份数据表 ${table} 格式不正确`,
    );
  });

  it.each([null, [], 'row', 1])('数据表行不是对象（%j）时拒绝', (row) => {
    expect(() => validateWorkspaceBackupTables(completeTables({ plans: [row] }))).toThrow(
      '备份数据表 plans 含无效行',
    );
  });
});
