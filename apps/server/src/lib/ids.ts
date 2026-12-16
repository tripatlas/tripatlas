/**
 * 标识符生成。
 *
 * Repository 层的方言禁令 规定：**自增主键一律用应用层生成的 UUID 文本主键**，
 * 不依赖 `AUTOINCREMENT` / `SERIAL` —— 这是消除方言差异的关键一招。
 */
import { randomUUID } from 'node:crypto';

/** 生成 UUID v4（不带前缀）。 */
export function newUuid(): string {
  return randomUUID();
}

/** 生成带业务前缀的 UUID（如 `plan_3f2a…`），便于日志与排障时肉眼识别实体类型。 */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

/** 当前时间的 ISO 8601 UTC 字符串（与 服务端数据表设计 的时间约定一致）。 */
export function nowIso(): string {
  return new Date().toISOString();
}

/** 在 ISO 时间上增加天数。 */
export function addDaysIso(iso: string, days: number): string {
  const base = new Date(iso);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString();
}
