import type { AiReasoningCapabilityInput } from './aiReasoning.js';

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
  ['gpt-5.5', 'medium'], ['gpt-5.6-sol', 'medium'], ['gpt-5.6-terra', 'medium'],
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

/** 站点明确声明优先；第三方代理可能改写参数，原厂说明只作参考。 */
export function aiReasoningDefaultLabel(input: AiReasoningCapabilityInput, siteDefault?: string): string {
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
  const id = model.replace(/^(?:auto|default|a6api)\//, '')
    .replace(/^(?:openai\/(?=gpt-)|(?:google|models)\/(?=gemini-)|anthropic\/(?=claude-))/, '');
  const endpoint = url.origin + url.pathname.replace(/\/+$/, '');
  const native = (protocol: string, api: string) => input.protocol === protocol && endpoint === api &&
    (id === model || (protocol === 'gemini_generate' && model === `models/${id}`));
  const gpt = openai.get(id);
  const gemini = google.get(id);
  const description = gpt ? labels.get(gpt) : gemini ? labels.get(gemini) : anthropic.get(id);
  if (!description) return unknown;
  const official = gpt ? native('openai_chat', 'https://api.openai.com/v1')
    : gemini ? native('gemini_generate', 'https://generativelanguage.googleapis.com/v1beta')
      : native('anthropic_messages', 'https://api.anthropic.com/v1');
  return `默认（${official ? '' : '原厂参考：'}${description}）`;
}
