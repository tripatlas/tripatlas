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
interface SharedCopyLinkRow {
  [key: string]: unknown;
  plan_id?: unknown;
  member_id?: unknown;
  account_id?: unknown;
}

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
    const sharedMemberIdByPlan: Record<string, string | null> = {};
    let sharedAccountId: string | null = null;
    try {
      const sharedRows = await executor.query<SharedCopyLinkRow>(
        'SELECT plan_id, member_id, account_id FROM sync_shared_copies ORDER BY plan_id ASC',
      );
      for (const row of sharedRows) {
        if (typeof row.plan_id !== 'string' || row.plan_id.length === 0) continue;
        sharedMemberIdByPlan[row.plan_id] =
          typeof row.member_id === 'string' && row.member_id.length > 0 ? row.member_id : null;
        if (
          sharedAccountId === null &&
          typeof row.account_id === 'string' &&
          row.account_id.length > 0
        ) {
          sharedAccountId = row.account_id;
        }
      }
    } catch {
      // 共享副本表尚未迁移时视为无共享副本。
    }
    const hasShared = Object.keys(sharedMemberIdByPlan).length > 0;
    const bindingRows = await executor.query<BindingRow>(
      'SELECT state, account_id, read_only FROM sync_binding WHERE id = 1',
    );
    const binding = bindingRows[0];
    if (!binding || binding.state !== 'bound') {
      return {
        state: 'unbound',
        accountId: sharedAccountId,
        readOnly: maintenanceActive,
        ...(hasShared ? { sharedMemberIdByPlan } : {}),
      };
    }
    const readOnly = maintenanceActive || Number(binding.read_only ?? 0) === 1;
    const accountId =
      typeof binding.account_id === 'string' && binding.account_id.length > 0
        ? binding.account_id
        : sharedAccountId;
    if (!accountId) {
      return {
        state: 'bound',
        accountId: null,
        readOnly,
        ...(hasShared ? { sharedMemberIdByPlan } : {}),
      };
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
    for (const [planId, memberId] of Object.entries(sharedMemberIdByPlan)) {
      memberIdByPlan[planId] = memberId;
    }
    return {
      state: 'bound',
      accountId,
      readOnly,
      memberIdByPlan,
      ...(hasShared ? { sharedMemberIdByPlan } : {}),
    };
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
