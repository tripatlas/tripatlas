import type { AttachmentContent, AttachmentInput, AttachmentMeta, ExpenseRecord, Plan } from '../domain/types.js';
import { sha256Bytes } from '../contract/sha256.js';
import { AppError } from '../errors.js';
import { hasCapability } from '../permissions/index.js';
import { MAX_ATTACHMENT_BYTES, withAttachmentFileLock, type AttachmentFileStore } from '../ports/attachments.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import {
  planOperatorCan,
  planOperatorCanActOnExpense,
  resolvePlanOperator,
  type OperatorBindingProvider,
  type PlanOperatorAccess,
  type PlanOperatorAction,
} from './operatorContext.js';

export interface AttachmentService {
  checkLocalFiles(planId: string): Promise<Array<{ name: string; readable: boolean }>>;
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

export function createAttachmentService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  files: AttachmentFileStore;
  operatorBinding?: OperatorBindingProvider;
}): AttachmentService {
  const { store, clock, ids, files } = deps;

  async function requireMeta(attachmentId: string): Promise<AttachmentMeta> {
    const meta = await store.attachments.findById(attachmentId);
    if (!meta) throw new AppError('NOT_FOUND', '附件不存在');
    return meta;
  }

  async function requireAccess(
    planId: string,
    action?: PlanOperatorAction,
    source: WorkspaceStore = store,
  ): Promise<{ plan: Plan; access: PlanOperatorAccess }> {
    const plan = await source.plans.findById(planId);
    if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
    const members = await source.members.listByPlan(planId);
    const access = await resolvePlanOperator(planId, members, source.operatorBinding ?? deps.operatorBinding);
    if (!access.canRead) {
      throw new AppError('FORBIDDEN', '当前账号没有访问该计划的权限', {
        reason: 'plan_not_visible',
        bindingState: access.bindingState,
      });
    }
    if (action && !planOperatorCan(access, action)) {
      throw new AppError('FORBIDDEN', '当前角色或只读状态不能执行该操作', {
        reason: 'operator_action_denied',
        action,
        role: access.role,
        bindingState: access.bindingState,
        readOnly: access.readOnly,
      });
    }
    return { plan, access };
  }

  return {
    async checkLocalFiles(planId) {
      const { access } = await requireAccess(planId);
      const allDetails = access.role && hasCapability(access.role, 'expense:others_detail');
      const results = [];
      // 先核对票据归属，再逐个读文件；名单及缺件数量也不能暴露他人的票据。
      for (const file of await store.attachments.listByPlan(planId)) {
        if (file.expenseId) {
          const bill = await store.expenses.findById(planId, file.expenseId);
          if (!bill || bill.deletedAt || (!allDetails && bill.payer_id !== access.memberId)) continue;
        }
        const bytes = await files.get(file.id).catch(() => null);
        const readable = !!bytes && bytes.length > 0 && bytes.length === file.byteSize &&
          (!file.sha256 || sha256Bytes(bytes) === file.sha256);
        results.push({ name: file.fileName, readable });
      }
      const { access: latest } = await requireAccess(planId);
      if (latest.memberId !== access.memberId || latest.role !== access.role) {
        throw new AppError('FORBIDDEN', '检查期间成员身份已变化，请重新检查');
      }
      return results;
    },

    async listByPlan(planId: string): Promise<AttachmentMeta[]> {
      await requireAccess(planId);
      return store.attachments.listByPlan(planId);
    },

    async listByExpense(planId: string, expenseId: string): Promise<AttachmentMeta[]> {
      await requireAccess(planId);
      return store.attachments.listByExpense(planId, expenseId);
    },

    async add(input: AttachmentInput): Promise<AttachmentMeta> {
      const { plan } = await requireAccess(input.planId, 'attachment:add');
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
      // 先以临时文件 + 原子重命名落盘，再插入数据库：数据库提交是唯一切换点。
      // 数据库写入前不可见；写入失败则回收刚写出的文件，进程崩溃遗留由启动对账清理。
      // 与附件 GC 按文件存储实例互斥，防止元数据落库前被对账当成孤儿文件删除。
      return withAttachmentFileLock(files, async () => {
        try {
          await files.put(id, input.bytes);
        } catch (error) {
          throw new AppError('UNAVAILABLE', `附件保存失败：${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          await store.attachments.insert(meta);
        } catch (error) {
          await files.delete(id).catch(() => undefined);
          throw error;
        }
        return meta;
      });
    },

    async read(attachmentId: string): Promise<AttachmentContent> {
      const attachment = await requireMeta(attachmentId);
      await requireAccess(attachment.planId);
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
      const meta = await requireMeta(attachmentId);
      const { access } = await requireAccess(meta.planId, 'attachment:remove');
      let payerId: string | null = null;
      if (meta.expenseId) {
        const expense = await store.expenses.findById(meta.planId, meta.expenseId);
        if (!expense) throw new AppError('NOT_FOUND', '账单不存在');
        payerId = expense.payer_id;
      }
      if (!planOperatorCanActOnExpense(access, 'attachment:remove', payerId)) {
        throw new AppError('FORBIDDEN', '只能移除自己付款账单的附件', {
          reason: 'not_own_expense',
          action: 'attachment:remove',
          capability: 'expense:update',
          role: access.role,
          memberId: access.memberId,
          bindingState: access.bindingState,
          readOnly: access.readOnly,
        });
      }
      await store.attachments.deleteById(attachmentId);
      await files.delete(attachmentId).catch(() => undefined);
    },
  };
}
