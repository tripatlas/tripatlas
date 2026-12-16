/**
 * 规范化 JSON 序列化（确定性）。
 *
 * 共享包内部的 `canonicalJson` **不是公开导出**（`@tripatlas/shared` 的 `exports`
 * 只暴露子路径入口），因此服务端提供一份等价实现用于行程指纹计算：
 * - 对象的键按字典序排序；
 * - 数组保持原序；
 * - `undefined` 成员被剔除。
 *
 * 同样的输入永远得到同样的字符串 → 指纹可复现。
 */

/** 规范化 JSON。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

/** 递归规范化。 */
function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item === undefined) continue;
      out[key] = normalize(item);
    }
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}
