/**
 * 同步回填维护窗口：全局停写开关与运维 CLI 共用。
 *
 * 窗口激活期间，HTTP 非安全方法统一返回 `503 MAINTENANCE_WINDOW`；GET/HEAD/OPTIONS
 * 与健康检查不受影响。回填 CLI 只允许在窗口激活时执行，避免与在线写入并发。
 */
import type { Row } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { SqlExecutor } from './repository.js';

export interface MaintenanceWindowState {
  active: boolean;
  reason: string | null;
  owner: string | null;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string | null;
}

interface MaintenanceRow extends Row {
  active?: number | string;
  reason?: string | null;
  owner?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  updated_at?: string | null;
}

function toState(row: MaintenanceRow | undefined): MaintenanceWindowState {
  return {
    active: Number(row?.active ?? 0) === 1,
    reason: typeof row?.reason === 'string' ? row.reason : null,
    owner: typeof row?.owner === 'string' ? row.owner : null,
    startedAt: typeof row?.started_at === 'string' ? row.started_at : null,
    endedAt: typeof row?.ended_at === 'string' ? row.ended_at : null,
    updatedAt: typeof row?.updated_at === 'string' ? row.updated_at : null,
  };
}

/** 读取当前维护窗口状态。 */
export async function getMaintenanceWindow(executor: SqlExecutor): Promise<MaintenanceWindowState> {
  const result = await executor.query<MaintenanceRow>(
    'SELECT active, reason, owner, started_at, ended_at, updated_at FROM sync_maintenance_window WHERE id = 1',
  );
  return toState(result.rows[0]);
}

/** 激活维护窗口（幂等：重复调用刷新原因与时间）。 */
export async function beginMaintenanceWindow(
  executor: SqlExecutor,
  input: { reason: string; owner: string; now?: string },
): Promise<MaintenanceWindowState> {
  const now = input.now ?? nowIso();
  await executor.exec(
    `INSERT INTO sync_maintenance_window (id, active, reason, owner, started_at, ended_at, updated_at)
     VALUES (1, 1, ?, ?, ?, NULL, ?)
     ON CONFLICT (id) DO UPDATE SET
       active = 1, reason = excluded.reason, owner = excluded.owner,
       started_at = excluded.started_at, ended_at = NULL, updated_at = excluded.updated_at`,
    [input.reason, input.owner, now, now],
  );
  return getMaintenanceWindow(executor);
}

/** 结束维护窗口并记录结束时间；未激活时保持幂等。 */
export async function endMaintenanceWindow(
  executor: SqlExecutor,
  now = nowIso(),
): Promise<MaintenanceWindowState> {
  await executor.exec(
    `INSERT INTO sync_maintenance_window (id, active, reason, owner, started_at, ended_at, updated_at)
     VALUES (1, 0, NULL, NULL, NULL, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       active = 0, ended_at = excluded.ended_at, updated_at = excluded.updated_at`,
    [now, now],
  );
  return getMaintenanceWindow(executor);
}

/** 维护窗口未激活时拒绝回填，确保停写前置条件成立。 */
export async function assertMaintenanceWindowActive(
  executor: SqlExecutor,
  action = '回填',
): Promise<MaintenanceWindowState> {
  const state = await getMaintenanceWindow(executor);
  if (!state.active) {
    throw new AppError(
      409,
      'MAINTENANCE_WINDOW_REQUIRED',
      { reason: 'maintenance_window_inactive', action },
      `${action}必须在维护窗口停写期间执行`,
    );
  }
  return state;
}
