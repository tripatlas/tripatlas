/**
 * 在线写路由统一幂等回执。
 *
 * 草稿、账单、行程版本、分享链接等在线写入共用 `online_write_receipts`：
 * - `idempotency_key` 全局主键（对应客户端 `client_mutation_id`）；
 * - `owner_id` 记录归属账号（分享链接沿用创建者成员 id）；
 * - `plan_id` + `operation` 识别同一个键被挪用到其他计划或操作；创建计划时 `plan_id` 取新计划 ID；
 * - `result_id` 指向首次执行产生的业务对象。
 *
 * 【方言中立】只使用 SELECT / INSERT；业务写入与回执写入放在同一事务内，
 * 唯一主键兜底并发重复请求，冲突时回读既有回执并校验归属与用途。
 */
import type { Database, Row, Tx } from '../db/driver/types.js';
import { AppError } from './errors.js';
import { nowIso } from './ids.js';

/** 可执行查询与写入的句柄（连接或事务）。 */
export type ReceiptExecutor = Database | Tx;

/** 在线写操作标识。 */
export const WRITE_RECEIPT_OPERATIONS = {
  draftCreate: 'draft.create',
  expenseCreate: 'expense.create',
  itineraryCreateVersion: 'itinerary.create_version',
  planCreateFromRoute: 'plan.create_from_route',
  shareLinkCreate: 'share_link.create',
} as const;

/** 在线写幂等回执行。 */
export interface WriteReceiptRow extends Row {
  idempotency_key: string;
  owner_id: string;
  plan_id: string;
  operation: string;
  result_id: string;
  created_at: string;
}

/** 一次在线写请求的幂等范围。 */
export interface WriteReceiptScope {
  idempotencyKey: string;
  ownerId: string;
  /** 创建计划时尚无计划 ID；成功后用 resultId 作为回执的计划 ID。 */
  planId: string | null;
  operation: string;
}

/** 按幂等键读取回执。 */
export async function findWriteReceipt(
  db: ReceiptExecutor,
  idempotencyKey: string,
): Promise<WriteReceiptRow | null> {
  const { rows } = await db.query<WriteReceiptRow>(
    `SELECT idempotency_key, owner_id, plan_id, operation, result_id, created_at
       FROM online_write_receipts
      WHERE idempotency_key = ?`,
    [idempotencyKey],
  );
  return rows[0] ?? null;
}

/** 校验既有回执归属、用途与完整性，返回首次执行的结果 id。 */
function resolveExistingReceipt(receipt: WriteReceiptRow, scope: WriteReceiptScope): string {
  if (receipt.owner_id !== scope.ownerId) {
    throw AppError.conflict({ reason: 'idempotency_key_owned_by_another_user' }, '幂等键已被其他账号占用');
  }
  if (scope.planId === null && receipt.operation !== scope.operation) {
    throw AppError.conflict({ reason: 'idempotency_key_reused' }, '幂等键已用于其他请求');
  }
  if (scope.planId !== null && (receipt.plan_id !== scope.planId || receipt.operation !== scope.operation)) {
    throw AppError.conflict(
      {
        reason: 'idempotency_key_reused',
        plan_id: receipt.plan_id,
        operation: receipt.operation.startsWith(`${WRITE_RECEIPT_OPERATIONS.planCreateFromRoute}:`)
          ? WRITE_RECEIPT_OPERATIONS.planCreateFromRoute
          : receipt.operation,
      },
      '幂等键已用于其他操作',
    );
  }
  if (!receipt.result_id) {
    throw AppError.conflict({ reason: 'idempotency_in_progress' }, '相同请求正在处理中');
  }
  return receipt.result_id;
}

/** 回执指向的业务对象已不存在（视为幂等键被复用或对象已清除）。 */
export function writeReceiptResultMissingError(): AppError {
  return AppError.conflict({ reason: 'idempotency_key_reused' }, '幂等键已用于其他操作');
}

/** 写入在线写幂等回执（应与业务写入处于同一事务）。 */
export async function recordWriteReceipt(
  db: ReceiptExecutor,
  scope: WriteReceiptScope,
  resultId: string,
): Promise<void> {
  await db.exec(
    `INSERT INTO online_write_receipts
       (idempotency_key, owner_id, plan_id, operation, result_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [scope.idempotencyKey, scope.ownerId, scope.planId ?? resultId, scope.operation, resultId, nowIso()],
  );
}

/**
 * 执行一次带幂等回执的在线写入。
 *
 * - 先查既有回执：命中则校验归属/计划/操作后返回 `replay: true`；
 * - 未命中则在单事务内再次确认回执、执行业务写入并登记回执；
 * - 并发重复请求由回执主键兜底：事务失败后回读既有回执并返回重放结果。
 *
 * @param db 数据库句柄。
 * @param scope 幂等范围。
 * @param write 业务写入回调，返回结果对象 id。
 * @param options.lock 可选的事务内前置加锁（如计划行锁），在第二次回执检查前执行。
 */
export async function runIdempotentWrite(
  db: Database,
  scope: WriteReceiptScope,
  write: (tx: Tx) => Promise<string>,
  options: { lock?: (tx: Tx) => Promise<void> } = {},
): Promise<{ resultId: string; replay: boolean }> {
  const existing = await findWriteReceipt(db, scope.idempotencyKey);
  if (existing) {
    return { resultId: resolveExistingReceipt(existing, scope), replay: true };
  }

  try {
    return await db.transaction(async (tx) => {
      if (options.lock) await options.lock(tx);
      const inside = await findWriteReceipt(tx, scope.idempotencyKey);
      if (inside) {
        return { resultId: resolveExistingReceipt(inside, scope), replay: true };
      }
      const resultId = await write(tx);
      await recordWriteReceipt(tx, scope, resultId);
      return { resultId, replay: false };
    });
  } catch (error) {
    const raced = await findWriteReceipt(db, scope.idempotencyKey);
    if (raced) {
      return { resultId: resolveExistingReceipt(raced, scope), replay: true };
    }
    throw error;
  }
}
