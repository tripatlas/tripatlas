/**
 * 通道检测。
 * ---------------------------------------------------------------
 * | 顺序 | 判定 | 结论 |
 * |---|---|---|
 * | 1 | `JSON.parse` 成功，且结果含 `trip` 键，或含 `title` + `days` 键 | ** 纯 JSON** |
 * | 2 | 文本含 `<` 且含 `<html` / `<script` / `<div` / `<body` 任一 | **HTML 页面** |
 * | 3 | `JSON.parse` 成功但结构不认识 | L3：无法识别 |
 * | 4 | 其他（纯文本、二进制、损坏） | L3 |
 */

import { extractDataRegion, repairJson } from '../contract/markers.js';

/** 导入通道。 */
export type ImportChannel = 'P1' | 'P2' | 'P3';

/** 通道检测结果。 */
export interface ChannelDetection {
  /** 通道。 */
  channel: ImportChannel;
  /** 是否可识别。 */
  recognizable: boolean;
  /** 判定理由（中文）。 */
  reason: string;
  /** 是否找到数据区。 */
  hasDataRegion: boolean;
  /** 数据区原文（若找到）。 */
  dataRegionRaw: string | null;
}

/** 判断是否为 TripData 形状的对象。 */
export function looksLikeTripData(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if ('trip' in record) {
    const trip = record['trip'];
    return Boolean(trip) && typeof trip === 'object';
  }
  return 'title' in record && Array.isArray(record['days']);
}

/**
 * 检测导入通道。
 */
export function detectChannel(text: string): ChannelDetection {
  const trimmed = text.trim();

  // ① 纯 JSON
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(repairJson(trimmed)) as unknown;
      if (looksLikeTripData(parsed)) {
        return {
          channel: 'P3',
          recognizable: true,
          reason: '输入是纯 JSON，且结构符合行程契约',
          hasDataRegion: false,
          dataRegionRaw: null,
        };
      }
      return {
        channel: 'P3',
        recognizable: false,
        reason: '输入是合法 JSON，但结构不是行程契约（缺少 trip / title+days）',
        hasDataRegion: false,
        dataRegionRaw: null,
      };
    } catch {
      /* 不是合法 JSON，继续按 HTML 判定 */
    }
  }

  // ② HTML
  const looksLikeHtml =
    trimmed.includes('<') &&
    (trimmed.includes('<html') ||
      trimmed.includes('<script') ||
      trimmed.includes('<div') ||
      trimmed.includes('<body'));
  if (looksLikeHtml) {
    const region = extractDataRegion(text);
    if (region.found) {
      return {
        channel: 'P1',
        recognizable: true,
        reason: '检测到标准数据区标记，按 P1 通道结构化导入',
        hasDataRegion: true,
        dataRegionRaw: region.raw,
      };
    }
    return {
      channel: 'P2',
      recognizable: true,
      reason: '未检测到数据区标记，按 P2 通道尽力解析',
      hasDataRegion: false,
      dataRegionRaw: null,
    };
  }

  // ③ 无法识别
  return {
    channel: 'P2',
    recognizable: false,
    reason: '输入既不是可识别的 JSON，也不是可识别的 HTML',
    hasDataRegion: false,
    dataRegionRaw: null,
  };
}
