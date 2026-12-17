/**
 * 模板元数据（TemplateMeta）。
 * ---------------------------------------------------------------
 * 契约包 HTML 的元信息区（`<!--TRIP_META_START-->` …）承载本对象，
 * 它与行程数据区（TripData）**分离**：前者描述"这份文件是什么"，
 * 后者描述"这份行程是什么"。导入时两者都会被读取。
 */

import type { TripData } from '../types/index.js';
import type { StyleTokenMap } from '../styles/tokens.js';
import { extractMetaRegion } from './markers.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from './version.js';

/** 模板元数据。 */
export interface TemplateMeta {
  /** 数据契约版本。 */
  contract_version: string;
  /** 渲染器版本。 */
  renderer_version: string;
  /** CSS 变量覆盖表（**AI 唯一被允许修改的样式层**）。 */
  style_tokens: StyleTokenMap;
  /** 骨架结构指纹（导入时判定 路径）。 */
  fingerprint: string;
  /** 空模板内置的示例数据（保证"打开即见效果"）。 */
  example_data?: TripData;
}

/** 创建模板元数据。 */
export function createTemplateMeta(options: {
  fingerprint: string;
  styleTokens?: StyleTokenMap;
  exampleData?: TripData;
}): TemplateMeta {
  return {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    style_tokens: options.styleTokens ?? {},
    fingerprint: options.fingerprint,
    ...(options.exampleData ? { example_data: options.exampleData } : {}),
  };
}

/**
 * 解析模板元数据原文。
 * @returns 解析失败返回 null（调用方据此判定"非本模板产物"）。
 */
export function parseTemplateMeta(raw: string): TemplateMeta | null {
  try {
    const parsed = JSON.parse(raw) as Partial<TemplateMeta>;
    if (typeof parsed !== 'object' || parsed === null) return null;
    if (typeof parsed.fingerprint !== 'string') return null;
    return {
      contract_version:
        typeof parsed.contract_version === 'string' ? parsed.contract_version : CONTRACT_VERSION,
      renderer_version:
        typeof parsed.renderer_version === 'string' ? parsed.renderer_version : RENDERER_VERSION,
      style_tokens:
        typeof parsed.style_tokens === 'object' && parsed.style_tokens !== null
          ? (parsed.style_tokens as StyleTokenMap)
          : {},
      fingerprint: parsed.fingerprint,
      ...(parsed.example_data ? { example_data: parsed.example_data } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 从 HTML 文档中读取模板元数据。
 * @returns 未找到或解析失败返回 null。
 */
export function readTemplateMeta(html: string): TemplateMeta | null {
  const region = extractMetaRegion(html);
  if (!region.found || region.raw === null) return null;
  return parseTemplateMeta(region.raw);
}

/** 把模板元数据序列化为 JSON 文本（用于写入元信息区）。 */
export function templateMetaToJson(meta: TemplateMeta): string {
  return JSON.stringify(meta, null, 2);
}
