/**
 * 票据域服务。
 *
 * 分享 DTO 永不包含票据字段，下载沿用账单明细的可见范围。
 * 票据与 `expenses.receipts_json` 在同一事务中写入，并同步递增账单 revision，
 * 让在线编辑与离线同步都能看到票据列表变化。
 */
import { existsSync, unlinkSync } from 'node:fs';

import {
  blobPath,
  blobRootForDataDir,
  countBlobReferences,
  hasBlobReferences,
  removeBlobFile,
  tryNormalizeSha256,
} from '../../blob/store.js';
import type { Database } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import { canReadExpenseDetails } from '../expenses/service.js';
import type { MemberRepository } from '../members/repository.js';
import type { ReceiptRepository, ReceiptRow } from './repository.js';

/** 票据服务依赖。 */
export interface ReceiptServiceDeps {
  /** 数据库句柄。 */
  db: Database;
  /** 票据仓储。 */
  receipts: ReceiptRepository;
  /** 成员仓储（校验下载权限）。 */
  members: MemberRepository;
  /** 数据目录（票据落盘位置）。 */
  dataDir: string;
  /** 单笔账单允许的票据数量上限。 */
  maxReceiptsPerExpense?: number;
  /** 日志器。 */
  logger: Logger;
}

/** 票据视图。 */
export interface ReceiptView {
  id: string;
  plan_id: string;
  expense_id: string | null;
  file_name: string;
  mime: string | null;
  size_bytes: number | null;
  sha256: string | null;
  created_at: string;
  /** 下载路径（仅登录用户可见；分享面永不暴露）。 */
  url: string;
}

/** 待保存的上传文件。 */
export interface UploadedReceiptFile {
  originalname: string;
  mimetype: string;
  size: number;
  path: string;
  /** 文件内容的 SHA-256（十六进制）；由路由在文件落盘前计算，不进入写事务。 */
  sha256?: string;
}

/**
 * 清理本次上传生成的文件：内容寻址 blob 可能被同内容的其他票据或同步附件共享，
 * 确认票据与同步引用表都没有引用后才删除，避免误删共享 blob。
 */
export async function cleanupUploadedReceiptFiles(
  deps: ReceiptServiceDeps,
  files: readonly { path: string; sha256?: string | null }[],
): Promise<void> {
  for (const file of files) {
    if (!file?.path) continue;
    try {
      if (!existsSync(file.path)) continue;
      const hash = tryNormalizeSha256(file.sha256 ?? null);
      if (hash) {
        const refs = await countBlobReferences(deps.db, hash, { receiptStoragePath: file.path });
        if (hasBlobReferences(refs, true)) continue;
      } else {
        const refs = await deps.db.query<{ total: number }>(
          'SELECT COUNT(*) AS total FROM receipts WHERE storage_path = ?',
          [file.path],
        );
        if (Number(refs.rows[0]?.total ?? 0) > 0) continue;
      }
      try {
        unlinkSync(file.path);
      } catch {
        // 文件可能已被移动或删除，清理失败不影响错误返回。
      }
    } catch {
      // 查询引用失败时保守保留文件（避免误删共享 blob），孤儿由 GC 清理。
    }
  }
}

/** 解析票据的实际文件路径：优先 storage_path，缺失时按 sha256 回退到内容寻址 blob。 */
export function resolveReceiptFilePath(deps: ReceiptServiceDeps, receipt: ReceiptRow): string {
  if (receipt.storage_path && existsSync(receipt.storage_path)) return receipt.storage_path;
  const hash = tryNormalizeSha256(receipt.sha256);
  if (hash) {
    const candidate = blobPath(blobRootForDataDir(deps.dataDir), hash);
    if (existsSync(candidate)) return candidate;
  }
  return receipt.storage_path;
}

function parseReceiptIds(text: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(text ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 批量保存票据。上传目录按需创建；任一步失败都会回滚事务并删除已落盘文件。
 */
export async function saveReceipts(
  deps: ReceiptServiceDeps,
  planId: string,
  memberId: string,
  files: readonly UploadedReceiptFile[],
  expenseId: string | null,
  role?: 'owner' | 'admin' | 'participant',
): Promise<ReceiptView[]> {
  if (files.length === 0) {
    throw AppError.validation({ files: '至少上传一个文件' }, '至少上传一个票据文件');
  }
  if (role === 'participant' && !expenseId) {
    throw AppError.forbidden(
      { capability: 'expense:create', reason: 'not_own_expense' },
      '参与者只能为自己付款的账单上传票据',
    );
  }

  const limit = deps.maxReceiptsPerExpense ?? 3;
  const baseMs = Date.now();
  const createdAt = new Date(baseMs).toISOString();
  const prepared = files.map((file, index) => ({
    id: newId('rcpt'),
    file,
    createdAt: new Date(baseMs + index).toISOString(),
  }));

  try {
    await deps.db.transaction(async (tx) => {
      let nextRevision: number | null = null;
      let expectedRevision: number | null = null;
      let orderedProjection: string[] = [];
      if (expenseId) {
        const found = await tx.query<{ receipts_json: string | null; revision: number }>(
          'SELECT receipts_json, revision FROM expenses WHERE plan_id = ? AND id = ? AND deleted_at IS NULL',
          [planId, expenseId],
        );
        const expense = found.rows[0];
        if (!expense) throw AppError.notFound('关联的账单不存在');
        if (role === 'participant') {
          const payerRows = await tx.query<{ payer_id: string }>(
            'SELECT payer_id FROM expenses WHERE plan_id = ? AND id = ? AND deleted_at IS NULL',
            [planId, expenseId],
          );
          if (payerRows.rows[0]?.payer_id !== memberId) {
            throw AppError.forbidden(
              { capability: 'expense:create', reason: 'not_own_expense', expense_id: expenseId },
              '参与者只能为自己付款的账单上传票据',
            );
          }
        }
        const existing = parseReceiptIds(expense.receipts_json);
        const existingRows = await tx.query<{ id: string }>(
          `SELECT id FROM receipts
            WHERE plan_id = ? AND expense_id = ? AND deleted_at IS NULL
            ORDER BY created_at ASC, id ASC`,
          [planId, expenseId],
        );
        const activeIds = existingRows.rows.map((row) => row.id);
        const currentCount = Math.max(existing.length, activeIds.length);
        if (currentCount + files.length > limit) {
          throw AppError.conflict(
            { reason: 'max_receipts_per_expense', limit, existing: currentCount },
            `每笔账单最多 ${limit} 张票据`,
          );
        }
        orderedProjection = [...existing, ...prepared.map((item) => item.id)];
        expectedRevision = Number(expense.revision ?? 0);
        nextRevision = expectedRevision + 1;
      }

      // 仓储绑定根 db，但在事务上下文内由驱动路由到当前事务句柄（不需要另行重建仓储）。
      for (const item of prepared) {
        await deps.receipts.create({
          id: item.id,
          planId,
          expenseId,
          storagePath: item.file.path,
          fileName: item.file.originalname || item.id,
          mime: item.file.mimetype,
          sizeBytes: item.file.size,
          sha256: item.file.sha256 ?? null,
          createdAt: item.createdAt,
        });
      }

      if (expenseId && nextRevision !== null && expectedRevision !== null) {
        // receipts_json 是由 receipts 表派生的投影：按实际存在的未墓碑票据重建，
        // 保留原有顺序并追加本次新增，避免历史脏 ID 永久残留。
        const activeAfter = await tx.query<{ id: string }>(
          `SELECT id FROM receipts
            WHERE plan_id = ? AND expense_id = ? AND deleted_at IS NULL
            ORDER BY created_at ASC, id ASC`,
          [planId, expenseId],
        );
        const activeAfterIds = activeAfter.rows.map((row) => row.id);
        const activeAfterSet = new Set(activeAfterIds);
        const projection: string[] = [];
        for (const id of orderedProjection) {
          if (activeAfterSet.has(id) && !projection.includes(id)) projection.push(id);
        }
        for (const id of activeAfterIds) {
          if (!projection.includes(id)) projection.push(id);
        }
        // 条件更新以读取时的 revision 为准：并发修改过账单则整个事务回滚（票据行一并回滚）。
        const changed = await tx.exec(
          'UPDATE expenses SET receipts_json = ?, updated_at = ?, revision = ? WHERE plan_id = ? AND id = ? AND deleted_at IS NULL AND revision = ?',
          [JSON.stringify(projection), createdAt, nextRevision, planId, expenseId, expectedRevision],
        );
        if (changed === 0) {
          throw AppError.conflict(
            { reason: 'revision_mismatch', expected_revision: expectedRevision },
            '账单已被他人修改，请刷新后再试',
          );
        }
      }
    });
  } catch (error) {
    await cleanupUploadedReceiptFiles(deps, files);
    throw error;
  }

  return prepared.map((item) => ({
    id: item.id,
    plan_id: planId,
    expense_id: expenseId,
    file_name: item.file.originalname || item.id,
    mime: item.file.mimetype,
    size_bytes: item.file.size,
    sha256: item.file.sha256 ?? null,
    created_at: item.createdAt,
    url: `/api/receipts/${item.id}`,
  }));
}

/** 票据墓碑后若没有其他活跃票据或同步附件引用，回收其磁盘 blob。 */
async function releaseDeletedReceiptBlob(deps: ReceiptServiceDeps, receipt: ReceiptRow): Promise<void> {
  try {
    const hash = tryNormalizeSha256(receipt.sha256);
    if (!hash) {
      if (!receipt.storage_path || receipt.storage_path.startsWith('blob:')) return;
      const refs = await deps.db.query<{ total: number }>(
        'SELECT COUNT(*) AS total FROM receipts WHERE deleted_at IS NULL AND storage_path = ?',
        [receipt.storage_path],
      );
      if (Number(refs.rows[0]?.total ?? 0) > 0) return;
      if (existsSync(receipt.storage_path)) unlinkSync(receipt.storage_path);
      return;
    }
    const refs = await countBlobReferences(deps.db, hash, {
      receiptStoragePath: receipt.storage_path,
      activeReceiptsOnly: true,
    });
    if (hasBlobReferences(refs, true)) return;
    const blobRoot = blobRootForDataDir(deps.dataDir);
    await removeBlobFile(blobRoot, hash);
    if (
      receipt.storage_path &&
      !receipt.storage_path.startsWith('blob:') &&
      receipt.storage_path !== blobPath(blobRoot, hash) &&
      existsSync(receipt.storage_path)
    ) {
      try {
        unlinkSync(receipt.storage_path);
      } catch {
        // 已删除或无法删除时不影响墓碑结果。
      }
    }
  } catch {
    // 引用查询失败时保守保留文件，由后续 GC 处理。
  }
}

/**
 * 墓碑删除票据并重建账单的 `receipts_json` 投影。
 * participant 只能删除自己付款账单下的票据；未关联账单的票据仅 owner/admin 可删。
 */
export async function deleteReceipt(
  deps: ReceiptServiceDeps,
  planId: string,
  role: 'owner' | 'admin' | 'participant',
  memberId: string,
  receiptId: string,
): Promise<void> {
  const deletedAt = new Date().toISOString();
  let deletedReceipt: ReceiptRow | undefined;
  await deps.db.transaction(async (tx) => {
    const found = await tx.query<ReceiptRow>(
      'SELECT * FROM receipts WHERE id = ? AND plan_id = ? AND deleted_at IS NULL',
      [receiptId, planId],
    );
    const receipt = found.rows[0];
    if (!receipt) throw AppError.notFound('票据不存在');
    deletedReceipt = receipt;
    if (!receipt.expense_id) {
      if (role === 'participant') {
        throw AppError.forbidden({ capability: 'expense:update' }, '当前角色不可删除该票据');
      }
      await tx.exec('UPDATE receipts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [deletedAt, receiptId]);
      return;
    }
    const expenseRows = await tx.query<{ id: string; payer_id: string; revision: number | string }>(
      'SELECT id, payer_id, revision FROM expenses WHERE id = ? AND plan_id = ?',
      [receipt.expense_id, planId],
    );
    const expense = expenseRows.rows[0];
    if (role === 'participant' && (!expense || expense.payer_id !== memberId)) {
      throw AppError.forbidden({ capability: 'expense:update', reason: 'not_own_expense' }, '只能删除自己付款账单的票据');
    }
    await tx.exec('UPDATE receipts SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [deletedAt, receiptId]);
    if (expense) {
      const active = await tx.query<{ id: string }>(
        `SELECT id FROM receipts
          WHERE plan_id = ? AND expense_id = ? AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC`,
        [planId, receipt.expense_id],
      );
      await tx.exec(
        'UPDATE expenses SET receipts_json = ?, updated_at = ?, revision = ? WHERE plan_id = ? AND id = ?',
        [JSON.stringify(active.rows.map((row) => row.id)), deletedAt, Number(expense.revision ?? 0) + 1, planId, receipt.expense_id],
      );
    }
  });
  if (deletedReceipt) await releaseDeletedReceiptBlob(deps, deletedReceipt);
}

/**
 * 读取票据：仅允许查看账单明细的成员；未关联票据仅可由有完整明细权限的成员读取。
 */
export async function readReceipt(
  deps: ReceiptServiceDeps,
  receiptId: string,
  userId: string,
): Promise<ReceiptRow> {
  const receipt = await deps.receipts.findById(receiptId);
  if (!receipt) throw AppError.notFound('票据不存在');
  const member = await deps.members.findByPlanAndUser(receipt.plan_id, userId);
  if (!member) throw AppError.forbidden({ capability: 'receipt:read' }, '你不是该旅行的成员');
  if (canReadExpenseDetails(member.role, member.member_id, null)) return receipt;
  const expense = receipt.expense_id
    ? (await deps.db.query<{ payer_id: string }>(
        'SELECT payer_id FROM expenses WHERE plan_id = ? AND id = ? AND deleted_at IS NULL AND sync_conflict = 0',
        [receipt.plan_id, receipt.expense_id],
      )).rows[0]
    : undefined;
  if (!canReadExpenseDetails(member.role, member.member_id, expense?.payer_id ?? null)) {
    throw AppError.forbidden({ capability: 'receipt:read' }, '当前角色不可查看该票据');
  }
  return receipt;
}
