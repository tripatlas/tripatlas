// @vitest-environment jsdom
/**
 * 备份恢复预检纯函数：格式、版本、表结构与记录数摘要。
 */
import { describe, expect, it } from 'vitest';
import { preflightBackupJson } from '../src/online/lib/backupPreflight.js';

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

function backup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 'tripatlas-local-backup',
    formatVersion: 2,
    exportedAt: '2026-01-02T03:04:05.000Z',
    workspace: { id: 'ws_1', name: ' 我的空间 ', createdAt: '2026-01-01T00:00:00.000Z', mode: 'local' },
    tables: completeTables({
      plans: [{ id: 'p1' }],
      expenses: [{ id: 'e1' }, { id: 'e2' }],
      itinerary_versions: [{ id: 'v1' }],
      attachments: [{ id: 'a1' }],
    }),
    files: { a1: 'QQ==' },
    missingFiles: ['a2'],
    ...overrides,
  };
}

describe('preflightBackupJson', () => {
  it('合法备份返回空间、导出时间与各表记录数摘要', () => {
    expect(preflightBackupJson(JSON.stringify(backup()))).toEqual({
      exportedAt: '2026-01-02T03:04:05.000Z',
      workspaceName: '我的空间',
      tableCount: 11,
      totalRows: 5,
      plans: 1,
      expenses: 2,
      versions: 1,
      attachments: 1,
      embeddedFiles: 1,
      missingFiles: 1,
    });
  });

  it('完整空表且缺少可选字段时仍可预检，摘要回退为空值或零', () => {
    const minimal = preflightBackupJson(
      JSON.stringify({ format: 'tripatlas-local-backup', formatVersion: 2, tables: completeTables() }),
    );
    expect(minimal).toEqual({
      exportedAt: null,
      workspaceName: null,
      tableCount: 11,
      totalRows: 0,
      plans: 0,
      expenses: 0,
      versions: 0,
      attachments: 0,
      embeddedFiles: 0,
      missingFiles: 0,
    });
  });

  it('缺少全部或任一必需数据表时拒绝', () => {
    const missingOne = completeTables();
    delete missingOne['plan_members'];
    expect(() => preflightBackupJson(JSON.stringify(backup({ tables: missingOne })))).toThrow(
      '备份文件缺少必需数据表：plan_members',
    );
    expect(() => preflightBackupJson(JSON.stringify(backup({ tables: {} })))).toThrow(
      '备份文件缺少必需数据表：meta',
    );
  });

  it.each([
    ['无效 JSON', '{', '不是有效的 JSON'],
    ['非对象', '[]', '格式不正确'],
    ['格式不匹配', JSON.stringify(backup({ format: 'other' })), '不是 TripAtlas 本地备份文件'],
    ['版本不支持', JSON.stringify(backup({ formatVersion: 1 })), '不支持的备份版本：1'],
    ['缺少数据表', JSON.stringify(backup({ tables: null })), '缺少数据表内容'],
    ['数据表为数组', JSON.stringify(backup({ tables: [] })), '缺少数据表内容'],
    ['未知数据表', JSON.stringify(backup({ tables: completeTables({ unknown: [] }) })), '未知数据表：unknown'],
    ['表内容非数组', JSON.stringify(backup({ tables: completeTables({ plans: {} }) })), '数据表 plans 格式不正确'],
    ['无效行', JSON.stringify(backup({ tables: completeTables({ plans: [null] }) })), '数据表 plans 含无效行'],
    ['附件内容格式错误', JSON.stringify(backup({ files: [] })), '附件内容格式不正确'],
    ['附件内容非字符串', JSON.stringify(backup({ files: { a1: 1 } })), '附件内容格式不正确'],
    ['缺失附件列表格式错误', JSON.stringify(backup({ missingFiles: [1] })), '未下载附件列表格式不正确'],
  ])('非法备份：%s', (_label, json, message) => {
    expect(() => preflightBackupJson(json)).toThrow(message);
  });
});
