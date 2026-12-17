/**
 * 票据域服务。
 *
 * 分享 DTO 永不包含票据字段，下载接口要求登录且是计划成员。
 * 票据与 `expenses.receipts_json` 在同一事务中写入，并同步递增账单 revision，
 * 让在线编辑与离线同步都能看到票据列表变化。
 */
import { mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { Database } from '../../db/driver/types.js';
import { AppError } from '../../lib/errors.js';
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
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

function removeFileQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // 文件可能已被移动或删除，清理失败不影响错误返回。
  }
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
): Promise<ReceiptView[]> {
  void memberId;
  if (files.length === 0) {
    throw AppError.validation({ files: '至少上传一个文件' }, '至少上传一个票据文件');
  }
  mkdirSync(join(deps.dataDir, 'uploads'), { recursive: true });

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
    for (const file of files) removeFileQuietly(file.path);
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

/**
 * 保存单张票据。保留单文件入口，内部与批量上传共用同一事务与校验。
 */
export async function saveReceipt(
  deps: ReceiptServiceDeps,
  planId: string,
  memberId: string,
  file: UploadedReceiptFile,
  expenseId: string | null,
): Promise<ReceiptView> {
  const [created] = await saveReceipts(deps, planId, memberId, [file], expenseId);
  if (!created) throw new Error('票据保存失败');
  return created;
}

/**
 * 读取票据 —— 必须登录，且必须是该计划的成员。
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
  return receipt;
}
