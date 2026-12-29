export type AppErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'UNAVAILABLE'
  | 'WORKSPACE_COMMITTED_PENDING'
  | 'INTERNAL';

/** 跨端统一的业务错误：适配器只负责把传输/存储错误映射成它，UI 只按 code 展示。 */
export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: AppErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}

export function workspaceCommittedPending(operation: 'restore' | 'clear'): AppError {
  return new AppError(
    'WORKSPACE_COMMITTED_PENDING',
    operation === 'restore'
      ? '数据已替换，但附件恢复或同步凭证清理尚未完成。请重新打开应用继续收尾，无需再次导入。'
      : '数据已清空，但附件或同步凭证清理未完成。请重新打开应用继续收尾，无需再次清空。',
  );
}
