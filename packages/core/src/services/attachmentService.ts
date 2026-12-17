import type { AttachmentContent, AttachmentInput, AttachmentMeta, ExpenseRecord, Plan } from '../domain/types.js';
import { sha256Bytes } from '../contract/sha256.js';
import { AppError } from '../errors.js';
import { MAX_ATTACHMENT_BYTES, type AttachmentFileStore } from '../ports/attachments.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';

export interface AttachmentService {
  listByPlan(planId: string): Promise<AttachmentMeta[]>;
  listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]>;
  add(input: AttachmentInput): Promise<AttachmentMeta>;
  read(attachmentId: string): Promise<AttachmentContent>;
  remove(attachmentId: string): Promise<void>;
}

function cleanFileName(value: string): string {
  const cleaned = String(value ?? '')
    .replace(/[\\/]/g, '_')
    .split('')
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 32 && code !== 127;
    })
    .join('')
    .trim()
    .slice(0, 200);
  if (!cleaned) throw new AppError('VALIDATION', '附件文件名不能为空');
  return cleaned;
}

function cleanMimeType(value: string | undefined): string {
  const cleaned = String(value ?? '').trim().slice(0, 120);
  if (!cleaned || !/^[\w.+-]+\/[\w.+-]+$/.test(cleaned)) return 'application/octet-stream';
  return cleaned;
}

/** 清空给定的附件文件（应在清空数据库元数据之前调用）。 */
export async function clearAttachmentFiles(ids: readonly string[], files: AttachmentFileStore): Promise<void> {
  await Promise.all(ids.map((id) => files.delete(id).catch(() => undefined)));
}

export function createAttachmentService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  files: AttachmentFileStore;
}): AttachmentService {
  const { store, clock, ids, files } = deps;

  async function requireMeta(attachmentId: string): Promise<AttachmentMeta> {
    const meta = await store.attachments.findById(attachmentId);
    if (!meta) throw new AppError('NOT_FOUND', '附件不存在');
    return meta;
  }

  return {
    async listByPlan(planId: string): Promise<AttachmentMeta[]> {
      return store.attachments.listByPlan(planId);
    },

    async listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]> {
      return store.attachments.listByExpense(planId, expenseId);
    },

    async add(input: AttachmentInput): Promise<AttachmentMeta> {
      const plan: Plan | undefined = await store.plans.findById(input.planId);
      if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能添加附件，请先恢复');
      if (input.expenseId) {
        const expense: ExpenseRecord | undefined = await store.expenses.findById(input.planId, input.expenseId);
        if (!expense) throw new AppError('NOT_FOUND', '账单不存在');
        if (expense.deletedAt) throw new AppError('CONFLICT', '已删除的账单不能添加附件，请先恢复');
      }
      if (!(input.bytes instanceof Uint8Array)) throw new AppError('VALIDATION', '附件内容格式不正确');
      if (input.bytes.byteLength === 0) throw new AppError('VALIDATION', '附件内容为空');
      if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new AppError('VALIDATION', '附件不能超过 5 MB');
      }
      const id = ids.newId();
      const meta: AttachmentMeta = {
        id,
        planId: input.planId,
        ...(input.expenseId ? { expenseId: input.expenseId } : {}),
        fileName: cleanFileName(input.fileName),
        mimeType: cleanMimeType(input.mimeType),
        byteSize: input.bytes.byteLength,
        sha256: sha256Bytes(input.bytes),
        createdAt: clock.nowIso(),
      };
      await store.attachments.insert(meta);
      try {
        await files.put(id, input.bytes);
      } catch (error) {
        await store.attachments.deleteById(id).catch(() => undefined);
        throw new AppError('UNAVAILABLE', `附件保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return meta;
    },

    async read(attachmentId: string): Promise<AttachmentContent> {
      const attachment = await requireMeta(attachmentId);
      let bytes: Uint8Array | null;
      try {
        bytes = await files.get(attachmentId);
      } catch (error) {
        throw new AppError('UNAVAILABLE', `附件读取失败：${error instanceof Error ? error.message : String(error)}`);
      }
      if (!bytes) throw new AppError('NOT_FOUND', '附件文件缺失，可能已在应用数据清理中被移除');
      return { attachment, bytes };
    },

    async remove(attachmentId: string): Promise<void> {
      await requireMeta(attachmentId);
      await store.attachments.deleteById(attachmentId);
      await files.delete(attachmentId).catch(() => undefined);
    },
  };
}
