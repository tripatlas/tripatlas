/**
 * AI 服务配置的跨端共享校验规则。
 *
 * 协议、模型名与 API Key 的格式口径由本地核心与在线服务端共同使用；
 * 服务地址的 SSRF / 出网策略由各端在调用前自行补充。
 */
import { AI_PROTOCOLS, type AiProtocol } from '@tripatlas/shared/ai';

import { AppError } from '../errors.js';

/** 协议字符串收窄。 */
export function isAiProtocol(value: string): value is AiProtocol {
  return (AI_PROTOCOLS as readonly string[]).includes(value);
}

/** 校验并返回协议。 */
export function parseProtocol(value: string): AiProtocol {
  const trimmed = value.trim();
  if (!isAiProtocol(trimmed)) {
    throw new AppError('VALIDATION', '不支持的 AI 协议', {
      protocol: `可选值：${AI_PROTOCOLS.join(' / ')}`,
    });
  }
  return trimmed;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** 校验模型名。 */
export function parseModel(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new AppError('VALIDATION', '模型名称不合法', { model: '长度 1–200' });
  }
  if (/\s/.test(trimmed) || hasControlChar(trimmed)) {
    throw new AppError('VALIDATION', '模型名称不合法', { model: '不能包含空白或控制字符' });
  }
  return trimmed;
}

/** 规整可选 Key；空白视为未填写。 */
export function cleanApiKey(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 4096 || hasControlChar(trimmed)) {
    throw new AppError('VALIDATION', 'API Key 格式不合法', { api_key: '格式不合法' });
  }
  return trimmed;
}

/** Key 末四位提示（短 Key 不暴露任何字符）。 */
export function keyHintOf(key: string): string {
  return key.length >= 8 ? `••••${key.slice(-4)}` : '••••';
}
