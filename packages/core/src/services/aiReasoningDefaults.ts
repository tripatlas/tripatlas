import type { AiReasoningCapabilityInput } from './aiReasoning.js';
import { reasoningModelIdentity, type AiCatalog } from './aiCatalog.js';

// 仅用于展示省略参数的含义，不参与能力、保存校验、预算或请求构造。
const labels = new Map([
  ['none', '关闭'], ['minimal', '极低'], ['low', '低'], ['medium', '中'],
  ['high', '高'], ['xhigh', '较高'], ['max', '最高'],
]);

// 只列原厂明确标注默认值的型号，不按版本范围或可选档位猜测。
// https://developers.openai.com/api/docs/models/gpt-5.2 等型号页及 guides/reasoning
const openai = new Map([
  ['gpt-5', 'medium'], ['gpt-5.1', 'none'], ['gpt-5.2', 'none'],
  ['gpt-5.4', 'none'], ['gpt-5.4-mini', 'none'], ['gpt-5.4-nano', 'none'],
  ['gpt-5.5', 'medium'], ['gpt-5.6', 'medium'], ['gpt-5.6-sol', 'medium'], ['gpt-5.6-terra', 'medium'],
  ['gpt-5.6-luna', 'medium'], ['gpt-6-sol', 'medium'], ['gpt-6-luna', 'medium'],
  ['gpt-6.1-sol', 'medium'], ['gpt-6.1-terra', 'medium'], ['gpt-6.3-astra', 'medium'],
]);

// https://aistudio.google.com/docs/thinking#thinking-levels
const google = new Map([
  ['gemini-2.5-flash-lite', 'none'], ['gemini-3-flash-preview', 'high'],
  ['gemini-3-pro-preview', 'high'], ['gemini-3.1-pro-preview', 'high'],
  ['gemini-3.1-flash-lite', 'minimal'], ['gemini-3.5-flash-lite', 'minimal'],
  ['gemini-3.6-flash', 'medium'], ['gemini-3.8-flash', 'medium'],
  ['gemini-4-carbon', 'medium'], ['gemini-4-neon', 'high'],
  ['gemini-4-hydrogen', 'high'], ['gemini-helium', 'high'],
]);

// https://platform.claude.com/docs/en/build-with-claude/effort
// https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
// effort 也作用于普通输出；仅凭 high 不能断言开启了扩展思考。
const anthropic = new Map([
  ['claude-opus-4-5', '关闭，投入高'], ['claude-opus-4-6', '关闭，投入高'],
  ['claude-opus-4-7', '关闭，投入高'], ['claude-opus-4-8', '关闭，投入高'],
  ['claude-sonnet-4-6', '关闭，投入高'], ['claude-haiku-4-5', '关闭'],
  ['claude-opus-5', '自适应，投入高'], ['claude-sonnet-5', '自适应，投入高'],
  ['claude-sonnet-5-5', '自适应，投入高'], ['claude-opus-5-5', '自适应，投入中'],
  ['claude-opus-5-6', '自适应，投入中'], ['claude-sonnet-5-6', '自适应，投入中'],
  ['claude-haiku-5-5', '自适应，投入中'],
]);

// 先按同变体跨版本比对。只有一个样本时，要求同一大版本下该变体有记录且各版本一致。
function consensus(records: Map<string, string>, id: string): string | undefined {
  const version = /-\d+(?:\.\d+)*(?=-|$)/;
  const family = id.replace(version, '-#');
  const samples = [...records].filter(([name]) => name.replace(version, '-#') === family);
  const first = samples[0]?.[1];
  if (!first || samples.some(([, value]) => value !== first)) return undefined;
  if (samples.length >= 2) return first;
  const major = id.match(/^(.+?-\d+)(?:\.|-|$)/)?.[1];
  if (!major || !samples[0]?.[0].startsWith(`${major}.`)) return undefined;
  const peers = [...records].filter(([name]) => name.startsWith(`${major}.`) || name.startsWith(`${major}-`));
  return new Set(peers.map(([name]) => name.match(version)?.[0])).size >= 2 &&
    peers.every(([, value]) => value === first) ? first : undefined;
}

// 原厂说明只提供事实数据，不参与目录匹配、档位生成或请求映射。
interface PublishedDefaults {
  protocol: string;
  endpoint: string;
  levels?: Map<string, string>;
  details?: Map<string, string>;
  general?: { applies: RegExp; level: string; effortOnly?: boolean };
}

// https://docs.z.ai/api-reference/llm/chat-completion
const zhipu: PublishedDefaults = {
  protocol: 'openai_chat', endpoint: 'https://api.z.ai/api/paas/v4',
  general: { applies: /^glm-5\.(?:[2-9]|\d{2,})(?:-|$)/, level: 'max', effortOnly: true },
};
const published = new Map<string, PublishedDefaults>([
  ['openai', { protocol: 'openai_chat', endpoint: 'https://api.openai.com/v1', levels: openai }],
  ['google', { protocol: 'gemini_generate', endpoint: 'https://generativelanguage.googleapis.com/v1beta', levels: google }],
  ['anthropic', {
    protocol: 'anthropic_messages', endpoint: 'https://api.anthropic.com/v1', details: anthropic,
    general: { applies: /^claude-/, level: 'high', effortOnly: true },
  }],
  // https://api-docs.deepseek.com/guides/thinking_mode
  ['deepseek', {
    protocol: 'openai_chat', endpoint: 'https://api.deepseek.com',
    general: { applies: /^deepseek-v4(?:\.|-)/, level: 'high' },
  }],
  ['zhipuai', zhipu], ['zai', zhipu],
]);

/** 站点明确声明优先；第三方代理可能改写参数，原厂说明只作参考。 */
export function aiReasoningDefaultLabel(input: AiReasoningCapabilityInput, siteDefault?: string, catalog?: AiCatalog): string {
  const model = input.model?.trim().toLowerCase();
  if (!model || !input.baseUrl?.trim()) return '默认';
  const unknown = '默认（由服务商决定）';
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    return unknown;
  }
  if (!['https:', 'http:'].includes(url.protocol)) return unknown;
  const declared = labels.get(siteDefault?.trim().toLowerCase() ?? '');
  if (declared) {
    const prefix = input.protocol === 'anthropic_messages' && siteDefault?.trim().toLowerCase() !== 'none' ? '投入' : '';
    return `默认（${prefix}${declared}）`;
  }
  const key = input.protocol === 'gemini_generate' ? model.replace(/^models\//, '') : model;
  const match = reasoningModelIdentity(url, key, catalog);
  const endpoint = url.origin + url.pathname.replace(/\/+$/, '');
  const native = (source: PublishedDefaults) => endpoint === source.endpoint && input.protocol === source.protocol;
  // 目录不再收录的历史型号只在原厂端点沿用明示值，不能借此推测家族。
  if (!match) {
    const source = [...published.values()].find(native);
    const historical = source?.levels?.get(key);
    const text = historical ? labels.get(historical) : source?.details?.get(key);
    return text ? `默认（${text}）` : unknown;
  }
  if (!match.identity || !match.spec.reasoning) return unknown;
  const [owner, raw, extra] = match.identity.split('/');
  const source = published.get(owner ?? '');
  if (!source || !raw || extra !== undefined) return unknown;
  const id = raw.replace(/-\d{8}$/, '');
  const efforts = match.spec.efforts ?? [];
  const describe = (description: string) => `默认（${native(source) && key === raw ? '' : '原厂参考：'}${description}）`;
  const detail = source.details?.get(id);
  if (detail) return describe(detail);
  const known = source.levels?.get(id);
  if (known) {
    if (efforts.length && !efforts.includes(known) && !(known === 'none' && match.spec.toggle)) return unknown;
    return describe(labels.get(known)!);
  }
  const rule = source.general;
  if (rule?.applies.test(id) && efforts.includes(rule.level)) {
    return describe(`${rule.effortOnly ? '投入' : ''}${labels.get(rule.level)}`);
  }
  const estimate = source.levels && consensus(source.levels, id);
  if (estimate && efforts.includes(estimate)) return `默认（推测：${labels.get(estimate)}）`;
  return unknown;
}
