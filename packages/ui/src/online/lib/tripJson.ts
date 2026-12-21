/**
 * 外部 AI 返回的完整行程 JSON 解析工具。
 *
 * - 允许 ```json 围栏与 {trip:{...}} 包装；
 * - 只做 JSON 提取与 `isTripV1` 结构判断，语义校验交给 `prepareStoredTrip`；
 * - 导入页与「和 AI 改」的整份 JSON 兜底模式共用。
 */
import { extractJsonObject, isTripV1, type Trip } from '@tripatlas/core';

export type ParsedTripV1Json = { ok: true; trip: Trip } | { ok: false; message: string };

/** 解析行程 JSON 文本（允许说明文字、```json 围栏与 {trip:{...}} 包装）。 */
export function parseTripV1Json(raw: string): ParsedTripV1Json {
  const text = raw.trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const extracted = extractJsonObject(raw);
    if (!extracted) {
      return { ok: false, message: '不是合法的 JSON，请粘贴外部 AI 返回的完整行程 JSON' };
    }
    try {
      value = JSON.parse(extracted);
    } catch {
      return { ok: false, message: '不是合法的 JSON，请粘贴外部 AI 返回的完整行程 JSON' };
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record['v'] !== 1 && record['trip'] && typeof record['trip'] === 'object') value = record['trip'];
  }
  if (!isTripV1(value)) {
    return { ok: false, message: '不是有效的行程数据：请粘贴外部 AI 按提示词生成的完整行程 JSON' };
  }
  return { ok: true, trip: value };
}
