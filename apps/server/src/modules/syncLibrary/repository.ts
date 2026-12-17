/**
 * 账号计划库仓储：库、绑定、合并状态、操作日志、冲突、命令回执与配额。
 *
 * 只使用驱动抽象层与方言中立 SQL（`?` 占位符、ISO 文本、0/1 布尔）以便 SQLite 与 PostgreSQL 共用。
 */
import type { Database, Row, SqlParam, Tx } from '../../db/driver/types.js';

/** 可用的事务内/外 SQL 执行器。 */
export type SqlExecutor = Pick<Database, 'query' | 'exec'>;

/** 账号计划库行。 */
export interface LibraryRow extends Row {
  id: string;
  account_user_id: string;
  epoch: number;
  library_seq: number;
  purge_watermark: number;
  protocol_version: number;
  merge_rules_version: number;
  created_at: string;
  updated_at: string;
}

/** 计划绑定行。 */
export interface BindingRow extends Row {
  plan_id: string;
  library_id: string;
  owner_user_id: string;
  binding_session_id: string | null;
  bound_by_device_id: string | null;
  baseline_seq: number;
  backfill_status: 'none' | 'pending' | 'complete';
  backfilled_at: string | null;
  bound_at: string;
  created_at: string;
  updated_at: string;
}

/** 命令回执行。 */
export interface CommandReceiptRow extends Row {
  library_id: string;
  idempotency_key: string;
  plan_id: string;
  op_type: string;
  status: string;
  code: string | null;
  op_id: string | null;
  library_seq: number | null;
  response_json: string | null;
  created_at: string;
}

/** 持久化状态行。 */
export interface StateRow extends Row {
  library_id: string;
  epoch: number;
  library_seq: number;
  state_json: string;
  updated_at: string;
}

/** 账号计划库仓储。 */
export class SyncLibraryRepository {
  constructor(private readonly db: SqlExecutor) {}

  /** 按计划查绑定。 */
  async findBindingByPlan(planId: string): Promise<BindingRow | undefined> {
    const result = await this.db.query<BindingRow>('SELECT * FROM plan_library_bindings WHERE plan_id = ?', [
      planId,
    ]);
    return result.rows[0];
  }

  /** 按库 id 查绑定列表（可过滤 owner）。 */
  async listBindingsByLibrary(libraryId: string): Promise<BindingRow[]> {
    const result = await this.db.query<BindingRow>(
      'SELECT * FROM plan_library_bindings WHERE library_id = ? ORDER BY plan_id ASC',
      [libraryId],
    );
    return result.rows;
  }

  /** 按账号查库。 */
  async findLibraryByAccount(userId: string): Promise<LibraryRow | undefined> {
    const result = await this.db.query<LibraryRow>('SELECT * FROM plan_libraries WHERE account_user_id = ?', [
      userId,
    ]);
    return result.rows[0];
  }

  /** 按 id 查库。 */
  async findLibraryById(libraryId: string): Promise<LibraryRow | undefined> {
    const result = await this.db.query<LibraryRow>('SELECT * FROM plan_libraries WHERE id = ?', [libraryId]);
    return result.rows[0];
  }

  /**
   * 查找或创建账号的计划库（幂等：`ON CONFLICT DO NOTHING` 后重读）。
   */
  async ensureLibrary(userId: string, newLibraryId: () => string, now: string): Promise<LibraryRow> {
    const existing = await this.findLibraryByAccount(userId);
    if (existing) return existing;
    await this.db.exec(
      `INSERT INTO plan_libraries
         (id, account_user_id, epoch, library_seq, purge_watermark, protocol_version, merge_rules_version, created_at, updated_at)
       VALUES (?, ?, 1, 0, 0, 1, 1, ?, ?)
       ON CONFLICT (account_user_id) DO NOTHING`,
      [newLibraryId(), userId, now, now],
    );
    const created = await this.findLibraryByAccount(userId);
    if (!created) throw new Error('计划库创建后读取失败');
    return created;
  }

  /**
   * 对库行加锁并读取最新值（`UPDATE` 同值以在 PostgreSQL 事务内持有行锁；SQLite 由事务串行化）。
   */
  async lockLibrary(libraryId: string): Promise<LibraryRow | undefined> {
    await this.db.exec('UPDATE plan_libraries SET updated_at = updated_at WHERE id = ?', [libraryId]);
    return this.findLibraryById(libraryId);
  }

  /** 分配下一个 library_seq（必须在事务内且已持有库行锁）。 */
  async allocateLibrarySeq(libraryId: string, now: string): Promise<{ librarySeq: number; epoch: number }> {
    await this.db.exec('UPDATE plan_libraries SET library_seq = library_seq + 1, updated_at = ? WHERE id = ?', [
      now,
      libraryId,
    ]);
    const row = await this.findLibraryById(libraryId);
    if (!row) throw new Error('计划库不存在');
    return { librarySeq: Number(row.library_seq), epoch: Number(row.epoch) };
  }

  /** 读取合并状态持久化行。 */
  async findState(libraryId: string): Promise<StateRow | undefined> {
    const result = await this.db.query<StateRow>('SELECT * FROM sync_library_states WHERE library_id = ?', [
      libraryId,
    ]);
    return result.rows[0];
  }

  /** 覆盖写入合并状态。 */
  async upsertState(input: {
    libraryId: string;
    epoch: number;
    librarySeq: number;
    stateJson: string;
    now: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO sync_library_states (library_id, epoch, library_seq, state_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (library_id) DO UPDATE SET
         epoch = excluded.epoch,
         library_seq = excluded.library_seq,
         state_json = excluded.state_json,
         updated_at = excluded.updated_at`,
      [input.libraryId, input.epoch, input.librarySeq, input.stateJson, input.now],
    );
  }

  /** 某库某副本已使用的最大 replica_seq。 */
  async maxReplicaSeq(libraryId: string, replicaId: string): Promise<number> {
    const result = await this.db.query<{ max_seq: number | string | null }>(
      'SELECT COALESCE(MAX(replica_seq), 0) AS max_seq FROM sync_ops WHERE library_id = ? AND replica_id = ?',
      [libraryId, replicaId],
    );
    return Number(result.rows[0]?.max_seq ?? 0);
  }

  /** 写入一条操作日志。 */
  async insertOp(input: {
    libraryId: string;
    librarySeq: number;
    opId: string;
    planId: string;
    replicaId: string;
    replicaSeq: number;
    lamport: number;
    actorMemberId: string;
    actorUserId: string;
    deviceId: string | null;
    opType: string;
    payloadHash: string;
    payloadJson: string;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO sync_ops
         (library_id, library_seq, op_id, plan_id, replica_id, replica_seq, lamport, actor_member_id,
          actor_user_id, device_id, op_type, payload_hash, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.libraryId,
        input.librarySeq,
        input.opId,
        input.planId,
        input.replicaId,
        input.replicaSeq,
        input.lamport,
        input.actorMemberId,
        input.actorUserId,
        input.deviceId,
        input.opType,
        input.payloadHash,
        input.payloadJson,
        input.createdAt,
      ],
    );
  }

  /** 读取操作日志行（按库序列或 op 集合）。 */
  async listOpsForPlan(libraryId: string, planId: string): Promise<Array<{ op_id: string; payload_json: string }>> {
    const result = await this.db.query<{ op_id: string; payload_json: string }>(
      'SELECT op_id, payload_json FROM sync_ops WHERE library_id = ? AND plan_id = ? ORDER BY library_seq ASC',
      [libraryId, planId],
    );
    return result.rows;
  }

  /** 按幂等键查命令回执。 */
  async findCommandReceipt(libraryId: string, idempotencyKey: string): Promise<CommandReceiptRow | undefined> {
    const result = await this.db.query<CommandReceiptRow>(
      'SELECT * FROM sync_command_receipts WHERE library_id = ? AND idempotency_key = ?',
      [libraryId, idempotencyKey],
    );
    return result.rows[0];
  }

  /** 写入命令幂等回执。 */
  async insertCommandReceipt(input: {
    libraryId: string;
    idempotencyKey: string;
    planId: string;
    opType: string;
    status: string;
    code: string | null;
    opId: string | null;
    librarySeq: number | null;
    responseJson: string;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO sync_command_receipts
         (library_id, idempotency_key, plan_id, op_type, status, code, op_id, library_seq, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.libraryId,
        input.idempotencyKey,
        input.planId,
        input.opType,
        input.status,
        input.code,
        input.opId,
        input.librarySeq,
        input.responseJson,
        input.createdAt,
      ],
    );
  }

  /** 查询某库内所有未解决冲突（可按计划过滤）。 */
  async listOpenConflicts(libraryId: string, planId?: string): Promise<Array<{
    plan_id: string;
    register: string;
    conflict_id: string;
    candidates_json: string;
    status: string;
    created_at: string;
    updated_at: string;
  }>> {
    const sql = planId
      ? "SELECT plan_id, register, conflict_id, candidates_json, status, created_at, updated_at FROM sync_conflicts WHERE library_id = ? AND plan_id = ? AND status = 'open' ORDER BY plan_id ASC, register ASC"
      : "SELECT plan_id, register, conflict_id, candidates_json, status, created_at, updated_at FROM sync_conflicts WHERE library_id = ? AND status = 'open' ORDER BY plan_id ASC, register ASC";
    const params: SqlParam[] = planId ? [libraryId, planId] : [libraryId];
    const result = await this.db.query<{
      plan_id: string;
      register: string;
      conflict_id: string;
      candidates_json: string;
      status: string;
      created_at: string;
      updated_at: string;
    }>(sql, params);
    return result.rows;
  }

  /** 用最新冲突集合替换某计划的冲突记录（当前版本只保留活跃冲突）。 */
  async replaceConflicts(
    libraryId: string,
    planId: string,
    conflicts: ReadonlyArray<{ conflictId: string; register: string; candidates: unknown }>,
    now: string,
  ): Promise<void> {
    await this.db.exec('DELETE FROM sync_conflicts WHERE library_id = ? AND plan_id = ?', [libraryId, planId]);
    for (const conflict of conflicts) {
      await this.db.exec(
        `INSERT INTO sync_conflicts
           (library_id, plan_id, register, conflict_id, candidates_json, status, resolution_op_id, created_at, updated_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, 'open', NULL, ?, ?, NULL)`,
        [libraryId, planId, conflict.register, conflict.conflictId, JSON.stringify(conflict.candidates), now, now],
      );
    }
  }

  /** 累加某库的操作计数与载荷字节数。 */
  async bumpQuotaUsage(libraryId: string, payloadBytes: number, now: string): Promise<void> {
    const existing = await this.db.query<{ op_count: number | string }>(
      'SELECT op_count FROM sync_quota_usage WHERE library_id = ?',
      [libraryId],
    );
    if (existing.rows.length === 0) {
      await this.db.exec(
        `INSERT INTO sync_quota_usage (library_id, storage_bytes, op_count, snapshot_bytes, blob_count, updated_at)
         VALUES (?, ?, 1, 0, 0, ?)`,
        [libraryId, payloadBytes, now],
      );
    } else {
      await this.db.exec(
        `UPDATE sync_quota_usage
            SET storage_bytes = storage_bytes + ?, op_count = op_count + 1, updated_at = ?
          WHERE library_id = ?`,
        [payloadBytes, now, libraryId],
      );
    }
  }
}

/** 仅用于类型推断的辅助（确保 Tx 可赋给 SqlExecutor）。 */
export type SyncLibraryTx = Tx;
