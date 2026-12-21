/**
 * 外部 AI 返回的完整行程 JSON 解析工具。
 *
 * - 允许 ```json 围栏与 {trip:{...}} 包装；
 * - 只做 JSON 提取与 `isTripV1` 结构判断，语义校验交给 `prepareStoredTrip`；
 * - 导入页与「和 AI 改」的整份 JSON 兜底模式共用。
 */
import { extractJsonObject, isTripV1, type Trip } from '@tripatlas/core';

export type ParsedTripV1Json = { ok: true; trip: Trip } | { ok: false; message: string };

export interface ParseTripV1JsonOptions {
  /** 外部 AI 输出的完整 JSON：剥离全部模型坐标，交由地理编码管线重解析。 */
  stripCoords?: boolean;
}

function sanitizePlacesCoords(trip: Trip, stripCoords: boolean): Trip {
  const nextPlaces: Record<string, Trip['places'][string]> = {};
  for (const [id, place] of Object.entries(trip.places)) {
    if (!place || typeof place !== 'object') {
      nextPlaces[id] = place;
      continue;
    }
    const record = { ...(place as unknown as Record<string, unknown>) };
    if (stripCoords) {
      delete record['coords'];
      delete record['lat'];
      delete record['lng'];
      delete record['crs'];
      delete record['precision'];
      delete record['source'];
    } else if (record['coords'] && typeof record['coords'] === 'object' && !Array.isArray(record['coords'])) {
      // 显式导入的坐标一律标记为 import，禁止文本自报 manual 冒充用户锁定坐标。
      record['coords'] = { ...(record['coords'] as Record<string, unknown>), source: 'import' };
    }
    nextPlaces[id] = record as unknown as Trip['places'][string];
  }
  return { ...trip, places: nextPlaces };
}

/** 解析行程 JSON 文本（允许说明文字、```json 围栏与 {trip:{...}} 包装）。 */
export function parseTripV1Json(raw: string, options: ParseTripV1JsonOptions = {}): ParsedTripV1Json {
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
  return { ok: true, trip: sanitizePlacesCoords(value, options.stripCoords === true) };
}
