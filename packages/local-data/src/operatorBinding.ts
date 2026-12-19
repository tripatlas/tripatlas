import type { OperatorBindingProvider, WorkspaceOperatorBinding } from '@tripatlas/core';

import type { SqliteDriver, SqliteExecutor } from './driver.js';

interface BindingRow {
  state?: unknown;
  account_id?: unknown;
  read_only?: unknown;
  [key: string]: unknown;
}

interface MemberLinkRow {
  plan_id?: unknown;
  member_id?: unknown;
  [key: string]: unknown;
}

/**
 * 本地 SQLite 空间操作者绑定提供器。
 *
 * 从同步元数据读取当前空间绑定状态、只读标志与「计划 → 账号成员」映射；
 * 未绑定（或表尚未写入绑定行）时返回未绑定快照，由 core 解析为本地 owner 成员。
 * 同步表永不进入备份，恢复/清空后绑定自然回到未绑定状态。
 */
export function createSqliteOperatorBindingForExecutor(
  executor: Pick<SqliteExecutor, 'query'>,
): OperatorBindingProvider {
  return async (): Promise<WorkspaceOperatorBinding> => {
    let maintenanceActive = false;
    try {
      const maintenanceRows = await executor.query<{ active?: unknown }>(
        'SELECT active FROM sync_maintenance WHERE id = 1',
      );
      maintenanceActive = Number(maintenanceRows[0]?.active ?? 0) === 1;
    } catch {
      // 旧库尚未迁移出维护表时视为未处于维护状态。
    }
    const bindingRows = await executor.query<BindingRow>(
      'SELECT state, account_id, read_only FROM sync_binding WHERE id = 1',
    );
    const binding = bindingRows[0];
    if (!binding || binding.state !== 'bound') {
      return { state: 'unbound', accountId: null, readOnly: maintenanceActive };
    }
    const readOnly = maintenanceActive || Number(binding.read_only ?? 0) === 1;
    const accountId =
      typeof binding.account_id === 'string' && binding.account_id.length > 0
        ? binding.account_id
        : null;
    if (!accountId) {
      return { state: 'bound', accountId: null, readOnly };
    }
    const linkRows = await executor.query<MemberLinkRow>(
      'SELECT plan_id, member_id FROM sync_member_links WHERE account_id = ?',
      [accountId],
    );
    const memberIdByPlan: Record<string, string | null> = {};
    for (const link of linkRows) {
      if (typeof link.plan_id === 'string' && link.plan_id.length > 0) {
        memberIdByPlan[link.plan_id] =
          typeof link.member_id === 'string' && link.member_id.length > 0 ? link.member_id : null;
      }
    }
    return { state: 'bound', accountId, readOnly, memberIdByPlan };
  };
}

/**
 * 本地 SQLite 空间操作者绑定提供器。
 * 从同步元数据读取当前空间绑定状态、只读标志与「计划 → 账号成员」映射；
 * 未绑定（或表尚未写入绑定行）时返回未绑定快照，由 core 解析为本地 owner 成员。
 * 同步表永不进入备份，恢复/清空后绑定自然回到未绑定状态。
 */
export function createSqliteOperatorBindingProvider(driver: SqliteDriver): OperatorBindingProvider {
  return createSqliteOperatorBindingForExecutor(driver);
}
