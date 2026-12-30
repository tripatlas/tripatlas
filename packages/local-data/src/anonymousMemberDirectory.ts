import type { MetaRepository } from '@tripatlas/core';

const keyPrefix = 'localMemberDirectory.anonymous:';

export function isAnonymousMemberDirectoryKey(key: unknown): boolean {
  return typeof key === 'string' && key.startsWith(keyPrefix);
}

/** 缺少账号链接不是匿名证据。仅保存明确匿名的计划内成员 ID，不保存账号链接。 */
export async function readConfirmedAnonymousMembers(meta: MetaRepository, planId: string): Promise<Set<string>> {
  const raw = await meta.get(`${keyPrefix}${planId}`);
  if (raw === null) return new Set();
  try {
    const ids: unknown = JSON.parse(raw);
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

/** 调用方在事务内合并证据；目录未返回的成员可能是尚未上传的本地新增，不覆盖。 */
export async function recordAnonymousMemberDirectory(
  meta: MetaRepository,
  planId: string,
  entries: ReadonlyMap<string, boolean>,
): Promise<Set<string>> {
  const ids = await readConfirmedAnonymousMembers(meta, planId);
  let changed = false;
  for (const [id, anonymous] of entries) {
    if (anonymous && !ids.has(id)) {
      ids.add(id);
      changed = true;
    } else if (!anonymous && ids.delete(id)) {
      changed = true;
    }
  }
  if (changed) await meta.set(`${keyPrefix}${planId}`, JSON.stringify([...ids].sort()));
  return ids;
}
