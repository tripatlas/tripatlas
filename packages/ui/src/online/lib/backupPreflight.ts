/**
 * 本地备份恢复预检（纯函数，不触碰任何现有数据）。
 * ---------------------------------------------------------------
 * 在用户确认恢复前检查备份 JSON 的格式、版本、数据表结构并汇总记录数，
 * 避免选择错误文件后直接触发替换；真正的写入与回滚仍由本地数据层完成。
 */

/** 备份/恢复涉及的业务表白名单（与本地数据层一致，不含同步元数据）。 */
export const BACKUP_TABLE_NAMES = [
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

export interface BackupPreflightSummary {
  exportedAt: string | null;
  workspaceName: string | null;
  tableCount: number;
  totalRows: number;
  plans: number;
  expenses: number;
  versions: number;
  attachments: number;
  embeddedFiles: number;
  missingFiles: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function tableLength(tables: Record<string, unknown>, name: string): number {
  const rows = tables[name];
  return Array.isArray(rows) ? rows.length : 0;
}

/** 预检备份 JSON：不合法时抛出可直接展示给用户的错误，合法时返回记录数摘要。 */
export function preflightBackupJson(json: string): BackupPreflightSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('备份文件不是有效的 JSON');
  }
  if (!isRecord(parsed)) throw new Error('备份文件格式不正确');
  if (parsed['format'] !== 'tripatlas-local-backup') {
    throw new Error('这不是 TripAtlas 本地备份文件');
  }
  if (parsed['formatVersion'] !== 2) {
    throw new Error(`不支持的备份版本：${String(parsed['formatVersion'])}`);
  }
  const rawTables = parsed['tables'];
  if (!isRecord(rawTables)) throw new Error('备份文件缺少数据表内容');

  const allowed = new Set<string>(BACKUP_TABLE_NAMES);
  let totalRows = 0;
  for (const [name, rows] of Object.entries(rawTables)) {
    if (!allowed.has(name)) throw new Error(`备份包含未知数据表：${name}`);
    if (!Array.isArray(rows)) throw new Error(`备份数据表 ${name} 格式不正确`);
    for (const row of rows) {
      if (!isRecord(row)) throw new Error(`备份数据表 ${name} 含无效行`);
    }
    totalRows += rows.length;
  }

  const files = parsed['files'];
  if (files !== undefined) {
    if (!isRecord(files)) throw new Error('备份中附件内容格式不正确');
    for (const value of Object.values(files)) {
      if (typeof value !== 'string') throw new Error('备份中附件内容格式不正确');
    }
  }
  const missingFiles = parsed['missingFiles'];
  if (missingFiles !== undefined) {
    if (!Array.isArray(missingFiles) || missingFiles.some((id) => typeof id !== 'string')) {
      throw new Error('备份中未下载附件列表格式不正确');
    }
  }

  const workspace = parsed['workspace'];
  const workspaceName =
    isRecord(workspace) && typeof workspace['name'] === 'string' && workspace['name'].trim()
      ? workspace['name'].trim()
      : null;
  const exportedAt =
    typeof parsed['exportedAt'] === 'string' && parsed['exportedAt'].trim()
      ? parsed['exportedAt']
      : null;

  return {
    exportedAt,
    workspaceName,
    tableCount: Object.keys(rawTables).length,
    totalRows,
    plans: tableLength(rawTables, 'plans'),
    expenses: tableLength(rawTables, 'expenses'),
    versions: tableLength(rawTables, 'itinerary_versions'),
    attachments: tableLength(rawTables, 'attachments'),
    embeddedFiles: isRecord(files) ? Object.keys(files).length : 0,
    missingFiles: Array.isArray(missingFiles) ? missingFiles.length : 0,
  };
}
