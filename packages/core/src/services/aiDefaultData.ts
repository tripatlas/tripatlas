import { AI_PROTOCOLS } from '../ai/index.js';
import type { AiReasoningDefaults } from '../contracts/ai.js';
import bundled from './ai-reasoning-defaults.json' with { type: 'json' };

export const defaultLabels = new Map([
  ['none', '关闭'], ['minimal', '极低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '较高'], ['max', '最高'],
]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,159}$/.test(value);
}

function publicUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 1024) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search;
  } catch {
    return false;
  }
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function validValue(value: unknown, rule = false): boolean {
  return record(value) && onlyKeys(value, rule ? ['level', 'mode', 'prefix', 'minMinor'] : ['level', 'mode']) &&
    typeof value.level === 'string' && defaultLabels.has(value.level) &&
    (value.mode === undefined || (value.level !== 'none' &&
      (value.mode === 'off' || value.mode === 'adaptive' || value.mode === 'effort')));
}

/** 只接受有来源、无冲突的完整快照，不执行数据提供的正则或显示任意文案。 */
export function parseReasoningDefaults(data: unknown): AiReasoningDefaults {
  if (!record(data) || !onlyKeys(data, ['v', 'providers']) || data.v !== 1 || !Array.isArray(data.providers) || !data.providers.length) {
    throw new Error('默认思考强度数据格式无效。');
  }
  const owners = new Set<string>();
  const endpoints = new Set<string>();
  for (const p of data.providers) {
    if (!record(p) || !onlyKeys(p, ['owners', 'protocol', 'endpoint', 'sources', 'models', 'rule']) ||
        !Array.isArray(p.owners) || !p.owners.length ||
        !AI_PROTOCOLS.some((protocol) => protocol === p.protocol) || !publicUrl(p.endpoint) ||
        p.endpoint.includes('#') || p.endpoint.endsWith('/') || endpoints.has(p.endpoint) ||
        !Array.isArray(p.sources) || !p.sources.length || !p.sources.every(publicUrl) || !record(p.models)) {
      throw new Error('默认思考强度来源无效。');
    }
    endpoints.add(p.endpoint);
    for (const owner of p.owners) {
      if (!identifier(owner) || owners.has(owner)) throw new Error('默认思考强度归属无效或重复。');
      owners.add(owner);
    }
    const rule = p.rule;
    if (rule !== undefined && (!record(rule) || !validValue(rule, true) || !identifier(rule.prefix) ||
        (rule.minMinor !== undefined && (!rule.prefix.endsWith('.') || typeof rule.minMinor !== 'number' ||
          !Number.isSafeInteger(rule.minMinor) || rule.minMinor < 0)))) {
      throw new Error('默认思考强度规则无效。');
    }
    const models = Object.entries(p.models);
    if ((!rule && !models.length) || models.some(([id, value]) => !identifier(id) || !validValue(value))) {
      throw new Error('默认思考强度型号或档位无效。');
    }
  }
  return data as unknown as AiReasoningDefaults;
}

let fallback: AiReasoningDefaults | undefined;
export function getBundledReasoningDefaults(): AiReasoningDefaults {
  return fallback ??= parseReasoningDefaults(bundled);
}
