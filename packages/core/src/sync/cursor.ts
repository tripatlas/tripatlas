/**
 * 同步拉取游标。
 *
 * 游标指向「上一批最后一条变更」的复合位置 `(updated_at, id, entity)`，
 * 下一页从该位置之后继续。任何无法识别的游标都视为空游标，从头完整拉取，
 * 避免客户端把旧版本或其他服务端的游标误当成有效位置而跳过变更。
 */

export const SYNC_CURSOR_VERSION = 2;
const PREFIX = `v${SYNC_CURSOR_VERSION}.`;

export type SyncEntity = 'plan' | 'expense';

export interface SyncCursor {
  updated_at: string;
  id: string;
  entity: SyncEntity;
}

/** 编码游标。 */
export function encodeSyncCursor(cursor: SyncCursor): string {
  return `${PREFIX}${encodeURIComponent(JSON.stringify({ t: cursor.updated_at, i: cursor.id, e: cursor.entity }))}`;
}

/** 解码游标；格式、版本或字段不合法时返回 null。 */
export function decodeSyncCursor(raw: string | null | undefined): SyncCursor | null {
  if (!raw || !raw.startsWith(PREFIX)) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw.slice(PREFIX.length))) as Record<string, unknown>;
    const updatedAt = parsed['t'];
    const id = parsed['i'];
    const entity = parsed['e'];
    if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return null;
    if (typeof id !== 'string' || id.length === 0) return null;
    if (entity !== 'plan' && entity !== 'expense') return null;
    return { updated_at: updatedAt, id, entity };
  } catch {
    return null;
  }
}
