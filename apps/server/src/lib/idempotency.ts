/**
 * 幂等键工具。
 *
 * 服务端接口清单 标注「幂等键」的写接口必须接受 `client_mutation_id`，
 * 重复调用直接返回首次结果 —— 统一落在 `sync_mutations` 表（唯一主键）。
 *
 * 【方言中立】不使用 `ON CONFLICT` / `INSERT OR IGNORE` 等方言专属语法 ——
 * 统一采用「先查后写」的 SELECT + INSERT 组合（唯一索引仍然兜底数据完整性）。
 */
import type { Database, Tx } from '../db/driver/types.js';
import { nowIso } from './ids.js';

/** 可执行写入的句柄（数据库或事务）。 */
export type Writable = Database | Tx;

/**
 * 查询某个幂等键是否已有执行结果。
 *
 * @param db 数据库句柄（事务句柄亦可）。
 * @param clientMutationId 客户端提供的幂等键。
 * @returns 首次执行产生的结果 id；从未执行过则返回 `null`。
 */
export async function findIdempotentResult(db: Writable, clientMutationId: string): Promise<string | null> {
  const { rows } = await db.query<{ result_id: string | null }>(
    'SELECT result_id FROM sync_mutations WHERE client_mutation_id = ?',
    [clientMutationId],
  );
  return rows[0]?.result_id ?? null;
}

/** 查询幂等键的归属与首次结果（用于区分重复请求与跨账号撞键）。 */
export async function findIdempotentEntry(
  db: Writable,
  clientMutationId: string,
): Promise<{ userId: string; resultId: string | null } | null> {
  const { rows } = await db.query<{ user_id: string; result_id: string | null }>(
    'SELECT user_id, result_id FROM sync_mutations WHERE client_mutation_id = ?',
    [clientMutationId],
  );
  const row = rows[0];
  return row ? { userId: String(row.user_id), resultId: row.result_id ?? null } : null;
}

/**
 * 记录一次幂等执行及其结果。
 *
 * @param db 数据库句柄（**应当**是事务句柄，使「业务写入」与「幂等记录」同事务）。
 * @param clientMutationId 幂等键。
 * @param userId 操作者。
 * @param planId 关联计划（可空）。
 * @param resultId 本次执行产生的结果 id。
 */
export async function recordIdempotentResult(
  db: Writable,
  clientMutationId: string,
  userId: string,
  planId: string | null,
  resultId: string,
): Promise<void> {
  await db.exec(
    'INSERT INTO sync_mutations (client_mutation_id, user_id, plan_id, applied_at, result_id) VALUES (?, ?, ?, ?, ?)',
    [clientMutationId, userId, planId, nowIso(), resultId],
  );
}
