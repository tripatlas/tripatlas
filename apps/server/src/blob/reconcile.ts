/**
 * 旧票据对账与 blob 迁移（TODO 4.5）。
 *
 * 对账范围：
 * - `receipts` 活跃行与文件：缺失 / 哈希不符 / 大小不符 / 缺少 SHA-256；
 * - 旧绝对 `storage_path`（例如 `DATA_DIR/uploads/...`）：复制到内容寻址 blob 并原子更新元数据，不原地覆盖旧文件；
 * - `expenses.receipts_json` 投影：补齐活跃票据 ID、剔除悬空 / 墓碑 / 不属于该账单的 ID；
 * - `receipt.expense_id` 指向不存在或无权限账单时的异常记录。
 *
 * 默认 dry-run 只输出报告；`apply: true` 时逐项修复可修复问题（文件缺失 / 损坏保持未解决并上报）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { Database, Row } from '../db/driver/types.js';
import {
  blobPath,
  blobRootForDataDir,
  isPathInsideBlobStore,
  sha256HexOfBytes,
  tryNormalizeSha256,
  writeBlobBytes,
} from './store.js';

export type ReceiptReconcileIssueCode =
  | 'FILE_MISSING'
  | 'HASH_MISMATCH'
  | 'HASH_MISSING'
  | 'SIZE_MISMATCH'
  | 'LEGACY_PATH'
  | 'PROJECTION_MISSING_ID'
  | 'PROJECTION_DANGLING_ID'
  | 'RECEIPT_EXPENSE_MISSING';

export interface ReceiptReconcileIssue {
  code: ReceiptReconcileIssueCode;
  plan_id: string | null;
  receipt_id: string | null;
  expense_id: string | null;
  message: string;
  fixable: boolean;
  fixed: boolean;
  details?: Record<string, unknown>;
}

export interface ReceiptReconcileSummary {
  receiptsChecked: number;
  activeReceipts: number;
  deletedReceipts: number;
  expensesChecked: number;
  issues: number;
  fixable: number;
  fixed: number;
  unresolved: number;
  missingFiles: number;
  corruptedFiles: number;
  projectionsRepaired: number;
}

export interface ReceiptReconcileReport {
  format: 'tripatlas-receipt-reconcile';
  formatVersion: 1;
  generatedAt: string;
  applied: boolean;
  dryRun: boolean;
  summary: ReceiptReconcileSummary;
  issues: ReceiptReconcileIssue[];
}

interface ReceiptRow extends Row {
  id: string;
  plan_id: string;
  expense_id: string | null;
  storage_path: string;
  file_name: string | null;
  size_bytes: number | null;
  sha256: string | null;
  created_at: string;
  deleted_at: string | null;
}

interface ExpenseRow extends Row {
  id: string;
  plan_id: string;
  receipts_json: string | null;
  deleted_at: string | null;
}

function parseReceiptIds(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * 对账并可选修复票据与投影。
 */
export async function reconcileReceipts(
  db: Database,
  options: { dataDir: string; apply?: boolean; now?: () => string },
): Promise<ReceiptReconcileReport> {
  const apply = options.apply === true;
  const nowIso = options.now ?? (() => new Date().toISOString());
  const generatedAt = nowIso();
  const blobRoot = blobRootForDataDir(options.dataDir);

  const receiptResult = await db.query<ReceiptRow>(
    'SELECT * FROM receipts ORDER BY plan_id ASC, id ASC',
  );
  const expenseResult = await db.query<ExpenseRow>(
    'SELECT id, plan_id, receipts_json, deleted_at FROM expenses ORDER BY plan_id ASC, id ASC',
  );
  const receipts = receiptResult.rows;
  const expenses = expenseResult.rows;
  const expensesById = new Map(expenses.map((row) => [row.id, row]));
  const activeReceipts = receipts.filter((row) => !row.deleted_at);
  const receiptsById = new Map(activeReceipts.map((row) => [row.id, row]));
  const activeByExpense = new Map<string, ReceiptRow[]>();
  for (const receipt of activeReceipts) {
    if (!receipt.expense_id) continue;
    const list = activeByExpense.get(receipt.expense_id) ?? [];
    list.push(receipt);
    activeByExpense.set(receipt.expense_id, list);
  }

  const issues: ReceiptReconcileIssue[] = [];
  let fixed = 0;
  let unresolved = 0;
  let missingFiles = 0;
  let corruptedFiles = 0;
  let projectionsRepaired = 0;

  const push = (issue: Omit<ReceiptReconcileIssue, 'fixed'>): void => {
    issues.push({ ...issue, fixed: false });
  };

  // 1) 逐张票据校验文件、哈希与旧路径。
  for (const receipt of receipts) {
    if (receipt.deleted_at) continue;
    const planId = receipt.plan_id;
    const expenseId = receipt.expense_id ?? null;
    if (receipt.expense_id) {
      const expense = expensesById.get(receipt.expense_id);
      if (!expense || expense.plan_id !== receipt.plan_id) {
        push({
          code: 'RECEIPT_EXPENSE_MISSING',
          plan_id: planId,
          receipt_id: receipt.id,
          expense_id: expenseId,
          message: '票据关联的账单不存在或不属于同一计划',
          fixable: false,
        });
        unresolved += 1;
      }
    }

    const dbHash = tryNormalizeSha256(receipt.sha256);
    let effectivePath = receipt.storage_path;
    let exists = effectivePath ? existsSync(effectivePath) : false;
    if (!exists && dbHash) {
      const candidate = blobPath(blobRoot, dbHash);
      if (existsSync(candidate)) {
        effectivePath = candidate;
        exists = true;
      }
    }
    if (!exists) {
      push({
        code: 'FILE_MISSING',
        plan_id: planId,
        receipt_id: receipt.id,
        expense_id: expenseId,
        message: '票据文件缺失',
        fixable: false,
        details: { storage_path: receipt.storage_path },
      });
      missingFiles += 1;
      unresolved += 1;
      continue;
    }

    let bytes: Buffer;
    try {
      bytes = readFileSync(effectivePath);
    } catch (error) {
      push({
        code: 'FILE_MISSING',
        plan_id: planId,
        receipt_id: receipt.id,
        expense_id: expenseId,
        message: '票据文件不可读',
        fixable: false,
        details: {
          storage_path: receipt.storage_path,
          cause: error instanceof Error ? error.message : String(error),
        },
      });
      missingFiles += 1;
      unresolved += 1;
      continue;
    }
    const actualHash = sha256HexOfBytes(new Uint8Array(bytes));
    const actualSize = bytes.byteLength;

    let corrupted = false;
    let receiptFixableIssues = 0;
    if (receipt.sha256 !== null && receipt.sha256 !== undefined && receipt.sha256 !== '') {
      if (dbHash === null || dbHash !== actualHash) {
        push({
          code: 'HASH_MISMATCH',
          plan_id: planId,
          receipt_id: receipt.id,
          expense_id: expenseId,
          message: '票据文件哈希与数据库记录不一致',
          fixable: false,
          details: { recorded: receipt.sha256, actual: actualHash },
        });
        corrupted = true;
        receiptFixableIssues = 0;
      }
    } else {
      push({
        code: 'HASH_MISSING',
        plan_id: planId,
        receipt_id: receipt.id,
        expense_id: expenseId,
        message: '票据缺少 SHA-256，需回填',
        fixable: true,
        details: { actual: actualHash },
      });
      receiptFixableIssues += 1;
    }
    if (receipt.size_bytes === null || receipt.size_bytes === undefined || Number(receipt.size_bytes) !== actualSize) {
      push({
        code: 'SIZE_MISMATCH',
        plan_id: planId,
        receipt_id: receipt.id,
        expense_id: expenseId,
        message: '票据文件大小与数据库记录不一致',
        fixable: !corrupted,
        details: { recorded: receipt.size_bytes, actual: actualSize },
      });
      if (!corrupted) receiptFixableIssues += 1;
    }
    if (corrupted) {
      corruptedFiles += 1;
      unresolved += 1;
      continue;
    }

    const canonical = blobPath(blobRoot, actualHash);
    const pathIsCanonical = samePath(effectivePath, canonical) && samePath(receipt.storage_path, canonical)
      && isPathInsideBlobStore(blobRoot, receipt.storage_path);
    if (!pathIsCanonical) {
      push({
        code: 'LEGACY_PATH',
        plan_id: planId,
        receipt_id: receipt.id,
        expense_id: expenseId,
        message: '票据仍使用旧路径或非内容寻址路径，需迁移到 blob 存储',
        fixable: true,
        details: { from: receipt.storage_path, to: canonical },
      });
      receiptFixableIssues += 1;
    }

    if (receiptFixableIssues > 0) {
      if (apply) {
        writeBlobBytes(blobRoot, new Uint8Array(bytes), {
          expectedSha256: actualHash,
          expectedSize: actualSize,
        });
        await db.transaction(async (tx) => {
          await tx.exec(
            'UPDATE receipts SET storage_path = ?, sha256 = ?, size_bytes = ? WHERE id = ?',
            [canonical, actualHash, actualSize, receipt.id],
          );
        });
        fixed += receiptFixableIssues;
        for (const issue of issues) {
          if (issue.receipt_id === receipt.id && issue.fixable) issue.fixed = true;
        }
      } else {
        unresolved += receiptFixableIssues;
      }
    }
  }

  // 2) 账单 receipts_json 投影：以活跃 receipts 行为准，保留原顺序并补齐缺失 ID。
  for (const expense of expenses) {
    const currentIds = parseReceiptIds(expense.receipts_json);
    const currentSet = new Set(currentIds);
    const activeForExpense = (activeByExpense.get(expense.id) ?? [])
      .filter((row) => row.plan_id === expense.plan_id)
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const activeForExpenseSet = new Set(activeForExpense.map((row) => row.id));

    const danglingIds: string[] = [];
    for (const id of currentIds) {
      const receipt = receiptsById.get(id);
      if (!receipt || receipt.plan_id !== expense.plan_id || receipt.expense_id !== expense.id) {
        danglingIds.push(id);
      }
    }
    const missingIds = activeForExpense.filter((row) => !currentSet.has(row.id)).map((row) => row.id);

    if (danglingIds.length > 0) {
      push({
        code: 'PROJECTION_DANGLING_ID',
        plan_id: expense.plan_id,
        receipt_id: null,
        expense_id: expense.id,
        message: '账单 receipts_json 含悬空、墓碑或不归属该账单的票据 ID',
        fixable: true,
        details: { ids: danglingIds },
      });
    }
    if (missingIds.length > 0) {
      push({
        code: 'PROJECTION_MISSING_ID',
        plan_id: expense.plan_id,
        receipt_id: null,
        expense_id: expense.id,
        message: '账单 receipts_json 缺少活跃票据 ID',
        fixable: true,
        details: { ids: missingIds },
      });
    }
    const projectionIssueCount = (danglingIds.length > 0 ? 1 : 0) + (missingIds.length > 0 ? 1 : 0);
    if (projectionIssueCount === 0) continue;

    const desired: string[] = [];
    for (const id of currentIds) {
      if (activeForExpenseSet.has(id) && !desired.includes(id)) desired.push(id);
    }
    for (const receipt of activeForExpense) {
      if (!desired.includes(receipt.id)) desired.push(receipt.id);
    }
    if (apply) {
      await db.transaction(async (tx) => {
        await tx.exec(
          'UPDATE expenses SET receipts_json = ?, updated_at = ?, revision = revision + 1 WHERE plan_id = ? AND id = ?',
          [JSON.stringify(desired), nowIso(), expense.plan_id, expense.id],
        );
      });
      fixed += projectionIssueCount;
      projectionsRepaired += 1;
      for (const issue of issues) {
        if (issue.expense_id === expense.id && issue.receipt_id === null && issue.fixable) issue.fixed = true;
      }
    } else {
      unresolved += projectionIssueCount;
    }
  }

  const fixableCount = issues.filter((issue) => issue.fixable).length;
  return {
    format: 'tripatlas-receipt-reconcile',
    formatVersion: 1,
    generatedAt,
    applied: apply,
    dryRun: !apply,
    summary: {
      receiptsChecked: receipts.length,
      activeReceipts: activeReceipts.length,
      deletedReceipts: receipts.length - activeReceipts.length,
      expensesChecked: expenses.length,
      issues: issues.length,
      fixable: fixableCount,
      fixed,
      unresolved,
      missingFiles,
      corruptedFiles,
      projectionsRepaired,
    },
    issues,
  };
}
