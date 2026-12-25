/**
 * 计划访问错误分类（在线 HTTP 与本地/离线核心共用）。
 * ---------------------------------------------------------------
 * 403/401 或业务码 FORBIDDEN → forbidden；404 或 NOT_FOUND → notFound；
 * 其他网络/服务错误保持 transient，由页面显示可重试错误态。
 */
export type PlanAccessErrorKind = 'forbidden' | 'notFound' | 'transient';

export function classifyPlanAccessError(error: unknown): PlanAccessErrorKind {
  if (!error || typeof error !== 'object') return 'transient';
  const record = error as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof record.response?.status === 'number'
        ? record.response.status
        : null;
  const code = typeof record.code === 'string' ? record.code : '';
  if (status === 404 || code === 'NOT_FOUND') return 'notFound';
  if (status === 401 || status === 403 || code === 'FORBIDDEN') return 'forbidden';
  if (record.cause) return classifyPlanAccessError(record.cause);
  return 'transient';
}
