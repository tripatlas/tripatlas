/**
 * 行程版本内容指纹（跨端共用）。
 * ---------------------------------------------------------------
 * 指纹只由数据内容决定：对象键按字典序规范化后计算 UTF-8 SHA-256，
 * 前端、本地核心与服务端对同一份行程数据得到逐字节一致的结果。
 */

import { canonicalJson } from './canonical-json.js';
import { sha256Hex } from './sha256.js';

/** 计算行程数据指纹，格式固定为 `sha256:<64 位十六进制>`。 */
export function fingerprintTripData(data: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(data))}`;
}
