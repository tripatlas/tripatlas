/**
 * 审计日志 —— **强制写审计的唯一入口**（审计日志强制写入 / 审计只增不改）。
 *
 * 【唯一入口】任何其它位置的 SQL 写 `audit_log` 都视为代码违规 ——
 * ESLint 规则 `no-restricted-syntax` 已把 `UPDATE audit_log` / `DELETE FROM audit_log`
 * 的 SQL 字面量挡在 `src/lib/audit.ts` 之外；**并且本模块不提供任何 UPDATE / DELETE 方法**。
 *
 * 【只增不改】审计表只有 INSERT，没有改与删的 API；任何角色（含超管）都没有删除审计的接口。
 *
 * 【失败也写】被拒绝的操作（403）同样写审计，`action` 带 `_denied` 后缀。
 *
 * 【与业务写入同事务】`writeAudit` 接受 `Database | Tx` —— 调用方把事务句柄传进来，
 * 即可让「业务写入」与「审计写入」落在同一事务里（PG）/ 同一串行批次（SQLite）。
 *
 * 【只存摘要】`before_snapshot` / `after_snapshot` 只保留**摘要**
 * （标量值 + 键名 + 数组长度），不存完整敏感载荷（完整备注、联系方式、令牌）。
 */
import type { Database, Tx } from '../db/driver/types.js';
import { newId, nowIso } from './ids.js';

/** 审计结果。 */
export type AuditResult = 'success' | 'denied' | 'failed';

/** 审计对象类型。 */
export type AuditTargetType =
  | 'user'
  | 'plan'
  | 'expense'
  | 'share_link'
  | 'report'
  | 'audit_log'
  | 'system'
  | 'invitation'
  | 'member'
  | 'session'
  | 'itinerary_version'
  | 'draft'
  | 'ai_config'
  | 'ai_generation'
  | 'device_credential'
  | 'plan_library'
  | 'attachment'
  | 'invite_link';

/** 审计条目。 */
export interface AuditEntry {
  /** 操作者（超管 / 普通成员 / 系统任务）。 */
  actorUserId: string;
  /** 操作发生时的角色快照（不引用，避免角色变更后语义漂移）。 */
  actorRole: string;
  /** 动作，命名规范 `<域>.<动作>`，如 `admin.plan.view`。 */
  action: string;
  /** 对象类型。 */
  targetType: AuditTargetType;
  /** 对象 id。 */
  targetId?: string | null;
  /** 结果。 */
  result: AuditResult;
  /** 变更前摘要。 */
  beforeSnapshot?: unknown;
  /** 变更后摘要。 */
  afterSnapshot?: unknown;
  /** 操作理由（授予/回收超管、封禁等必须填写）。 */
  reason?: string | null;
  /** 来源 IP。 */
  ip: string;
  /** User-Agent。 */
  userAgent?: string | null;
  /** 与结构化日志串联的请求 id。 */
  requestId?: string | null;
}

/** 敏感键名（摘要里一律打码）。 */
const SENSITIVE_KEY = /pass(word)?|secret|token|credential|contact|phone|email|note|cookie|authorization/i;

/** 摘要里保留的标量字符串最大长度。 */
const MAX_SUMMARY_STRING = 200;

/**
 * 把任意值压成**摘要**形态。
 *
 * 规则：
 * - 标量原样保留（字符串超长截断）；
 * - 敏感键 → `[redacted]`；
 * - 纯标量数组 → 保留前 20 项；
 * - 含对象的数组 → 只记长度；
 * - 嵌套对象 → 递归摘要。
 */
export function summarizeSnapshot(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    return value.length > MAX_SUMMARY_STRING ? `${value.slice(0, MAX_SUMMARY_STRING)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const allScalar = value.every(
      (item) => item === null || ['string', 'number', 'boolean'].includes(typeof item),
    );
    if (allScalar) return value.slice(0, 20).map((item) => summarizeSnapshot(item, depth + 1));
    return { __type: 'array', length: value.length };
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : summarizeSnapshot(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** 把摘要再压成一行文本（`payload_summary` 列）。 */
export function buildPayloadSummary(entry: AuditEntry): string {
  const parts: string[] = [entry.action, `result=${entry.result}`];
  const after = summarizeSnapshot(entry.afterSnapshot);
  if (after && typeof after === 'object' && !Array.isArray(after)) {
    const keys = Object.keys(after as Record<string, unknown>);
    if (keys.length > 0) parts.push(`fields=[${keys.join(',')}]`);
  }
  return parts.join(' ');
}

/**
 * 写入一条审计记录。
 *
 * @param db 数据库句柄或事务句柄（传事务句柄即可实现「审计与业务同事务」）。
 * @param entry 审计条目。
 * @returns 新建审计记录的 id。
 */
export async function writeAudit(db: Database | Tx, entry: AuditEntry): Promise<string> {
  const id = newId('audit');
  const createdAt = nowIso();
  const before = entry.beforeSnapshot === undefined ? null : JSON.stringify(summarizeSnapshot(entry.beforeSnapshot));
  const after = entry.afterSnapshot === undefined ? null : JSON.stringify(summarizeSnapshot(entry.afterSnapshot));

  await db.exec(
    `INSERT INTO audit_log (id, actor_user_id, actor_role, action, target_type, target_id, result,
                            before_snapshot, after_snapshot, reason, ip, user_agent, request_id,
                            created_at, payload_summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      entry.actorUserId,
      entry.actorRole,
      entry.action,
      entry.targetType,
      entry.targetId ?? null,
      entry.result,
      before,
      after,
      entry.reason ?? null,
      entry.ip,
      entry.userAgent ?? null,
      entry.requestId ?? null,
      createdAt,
      buildPayloadSummary(entry),
    ],
  );
  return id;
}

/**
 * 写一条「被拒绝」的审计（`action` 带 `_denied` 后缀）。
 *
 * @param db 数据库句柄或事务句柄。
 * @param entry 审计条目（`result` 会被强制为 `denied`）。
 */
export async function writeDeniedAudit(db: Database | Tx, entry: Omit<AuditEntry, 'result'>): Promise<string> {
  return writeAudit(db, { ...entry, result: 'denied', action: entry.action.endsWith('_denied') ? entry.action : `${entry.action}_denied` });
}
