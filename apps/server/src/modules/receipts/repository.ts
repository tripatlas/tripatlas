/**
 * 票据（统一附件模型）域仓储。
 *
 * 元数据包含文件名、MIME、大小、SHA-256 与墓碑；`expense_id` 仅作为旧在线账单
 * 附件列表的关联键，`expenses.receipts_json` 是由本表派生的投影。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 票据行。 */
export interface ReceiptRow extends Row {
  id: string;
  plan_id: string;
  expense_id: string | null;
  storage_path: string;
  file_name: string;
  mime: string | null;
  size_bytes: number | null;
  sha256: string | null;
  created_at: string;
  deleted_at: string | null;
}

/** 票据仓储。 */
export class ReceiptRepository {
  constructor(private readonly db: Database) {}

  /** 插入票据。 */
  async create(input: {
    id: string;
    planId: string;
    expenseId: string | null;
    storagePath: string;
    fileName: string;
    mime: string | null;
    sizeBytes: number | null;
    sha256: string | null;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      `INSERT INTO receipts (id, plan_id, expense_id, storage_path, file_name, mime, size_bytes, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.planId,
        input.expenseId,
        input.storagePath,
        input.fileName,
        input.mime,
        input.sizeBytes,
        input.sha256,
        input.createdAt,
      ],
    );
  }

  /** 按 id 查票据（排除墓碑）。 */
  async findById(receiptId: string): Promise<ReceiptRow | undefined> {
    const { rows } = await this.db.query<ReceiptRow>(
      'SELECT * FROM receipts WHERE id = ? AND deleted_at IS NULL',
      [receiptId],
    );
    return rows[0];
  }

  /** 列出计划的未墓碑票据。 */
  async listByPlan(planId: string): Promise<ReceiptRow[]> {
    const { rows } = await this.db.query<ReceiptRow>(
      'SELECT * FROM receipts WHERE plan_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id ASC',
      [planId],
    );
    return rows;
  }

  /** 列出账单关联的未墓碑票据（投影与迁移对账共用）。 */
  async listByExpense(planId: string, expenseId: string): Promise<ReceiptRow[]> {
    const { rows } = await this.db.query<ReceiptRow>(
      `SELECT * FROM receipts
        WHERE plan_id = ? AND expense_id = ? AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC`,
      [planId, expenseId],
    );
    return rows;
  }
}
