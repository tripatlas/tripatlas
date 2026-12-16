/**
 * 票据域仓储。
 */
import type { Database, Row } from '../../db/driver/types.js';

/** 票据行。 */
export interface ReceiptRow extends Row {
  id: string;
  plan_id: string;
  expense_id: string | null;
  storage_path: string;
  mime: string | null;
  size_bytes: number | null;
  created_at: string;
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
    mime: string | null;
    sizeBytes: number | null;
    createdAt: string;
  }): Promise<void> {
    await this.db.exec(
      'INSERT INTO receipts (id, plan_id, expense_id, storage_path, mime, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [input.id, input.planId, input.expenseId, input.storagePath, input.mime, input.sizeBytes, input.createdAt],
    );
  }

  /** 按 id 查票据。 */
  async findById(receiptId: string): Promise<ReceiptRow | undefined> {
    const { rows } = await this.db.query<ReceiptRow>('SELECT * FROM receipts WHERE id = ?', [receiptId]);
    return rows[0];
  }

  /** 列出计划的票据。 */
  async listByPlan(planId: string): Promise<ReceiptRow[]> {
    const { rows } = await this.db.query<ReceiptRow>(
      'SELECT * FROM receipts WHERE plan_id = ? ORDER BY created_at DESC, id ASC',
      [planId],
    );
    return rows;
  }
}
