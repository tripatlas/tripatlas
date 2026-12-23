/**
 * 注册与访问治理域的公共类型。
 */

/** 管理操作者上下文（用于审计）。 */
export interface AccessActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}
