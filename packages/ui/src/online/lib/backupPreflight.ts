import { validateWorkspaceBackupTables } from '@tripatlas/core';

/**
 * 本地备份恢复预检（纯函数，不触碰任何现有数据）。
 * ---------------------------------------------------------------
 * 在用户确认恢复前检查备份 JSON 的格式、版本、数据表结构并汇总记录数，
 * 避免选择错误文件后直接触发替换；真正的写入与回滚仍由本地数据层完成。
 */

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
  const tables = validateWorkspaceBackupTables(parsed['tables']);
  let totalRows = 0;
  for (const rows of Object.values(tables)) {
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
    tableCount: Object.keys(tables).length,
    totalRows,
    plans: tables['plans'].length,
    expenses: tables['expenses'].length,
    versions: tables['itinerary_versions'].length,
    attachments: tables['attachments'].length,
    embeddedFiles: isRecord(files) ? Object.keys(files).length : 0,
    missingFiles: Array.isArray(missingFiles) ? missingFiles.length : 0,
  };
}
