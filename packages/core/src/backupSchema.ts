/** 本地备份格式 v2 的必需表，按外键依赖顺序排列。 */
export const WORKSPACE_BACKUP_TABLE_NAMES = [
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

type WorkspaceBackupTableName = (typeof WORKSPACE_BACKUP_TABLE_NAMES)[number];
type WorkspaceBackupTables = Record<WorkspaceBackupTableName, Array<Record<string, unknown>>>;
const allowedTableNames: ReadonlySet<string> = new Set(WORKSPACE_BACKUP_TABLE_NAMES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 在预览或替换本地数据前验证表集合；空表必须以空数组表示。 */
export function validateWorkspaceBackupTables(value: unknown): WorkspaceBackupTables {
  if (!isRecord(value)) throw new Error('备份文件缺少数据表内容');

  for (const name of Object.keys(value)) {
    if (!allowedTableNames.has(name)) throw new Error(`备份包含未知数据表：${name}`);
  }

  for (const name of WORKSPACE_BACKUP_TABLE_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) {
      throw new Error(`备份文件缺少必需数据表：${name}`);
    }
    const rows = value[name];
    if (!Array.isArray(rows)) throw new Error(`备份数据表 ${name} 格式不正确`);
    for (const row of rows) {
      if (!isRecord(row)) throw new Error(`备份数据表 ${name} 含无效行`);
    }
  }

  return value as WorkspaceBackupTables;
}
