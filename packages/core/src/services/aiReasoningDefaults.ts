import type { AiReasoningCapabilityInput } from './aiReasoning.js';
import { reasoningModelIdentity, type AiCatalog } from './aiCatalog.js';
import type { AiPublishedDefault, AiReasoningDefaults } from '../contracts/ai.js';
import { defaultLabels as labels, getBundledReasoningDefaults, parseReasoningDefaults } from './aiDefaultData.js';

// 先按同变体跨版本比对。只有一个样本时，要求同一大版本下该变体有记录且各版本一致。
function consensus(models: Record<string, AiPublishedDefault>, id: string): string | undefined {
  const records = Object.entries(models).filter(([, value]) => !value.mode)
    .map(([key, value]) => [key, value.level] as const);
  const version = /-\d+(?:\.\d+)*(?=-|$)/;
  const family = id.replace(version, '-#');
  const samples = records.filter(([name]) => name.replace(version, '-#') === family);
  const first = samples[0]?.[1];
  if (!first || samples.some(([, value]) => value !== first)) return undefined;
  if (samples.length >= 2) return first;
  const major = id.match(/^(.+?-\d+)(?:\.|-|$)/)?.[1];
  if (!major || !samples[0]?.[0].startsWith(`${major}.`)) return undefined;
  const peers = records.filter(([name]) => name.startsWith(`${major}.`) || name.startsWith(`${major}-`));
  return new Set(peers.map(([name]) => name.match(version)?.[0])).size >= 2 &&
    peers.every(([, value]) => value === first) ? first : undefined;
}

type Source = AiReasoningDefaults['providers'][number];
const loaded = new WeakMap<AiCatalog, AiReasoningDefaults>();

function knowledge(catalog?: AiCatalog): AiReasoningDefaults {
  if (!catalog || catalog.payload.reasoningDefaults === undefined) return getBundledReasoningDefaults();
  const cached = loaded.get(catalog);
  if (cached) return cached;
  let data: AiReasoningDefaults;
  try {
    data = parseReasoningDefaults(catalog.payload.reasoningDefaults);
  } catch {
    // 知识文件损坏不能使在线能力目录失效。
    data = getBundledReasoningDefaults();
  }
  loaded.set(catalog, data);
  return data;
}

function matches(rule: NonNullable<Source['rule']>, id: string): boolean {
  if (!id.startsWith(rule.prefix)) return false;
  const suffix = id.slice(rule.prefix.length);
  if (rule.minMinor === undefined) return rule.prefix.endsWith('-') || /^[.-]/.test(suffix);
  const minor = /^(\d+)(?:-|$)/.exec(suffix);
  return !!minor && Number(minor[1]) >= rule.minMinor;
}

function format(value: AiPublishedDefault): string {
  const prefix = value.mode === 'off' ? '关闭，投入' : value.mode === 'adaptive' ? '自适应，投入'
    : value.mode === 'effort' ? '投入' : '';
  return prefix + labels.get(value.level);
}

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
  const { providers } = knowledge(catalog);
  const native = (source: Source) => endpoint === source.endpoint && input.protocol === source.protocol;
  // 目录不再收录的历史型号只在原厂端点沿用明示值，不能借此推测家族。
  if (!match) {
    const models = providers.find(native)?.models;
    return models && Object.hasOwn(models, key) ? `默认（${format(models[key]!)}）` : unknown;
  }
  if (!match.identity || !match.spec.reasoning) return unknown;
  const [owner, raw, extra] = match.identity.split('/');
  const source = providers.find((item) => item.owners.includes(owner ?? ''));
  if (!source || !raw || extra !== undefined) return unknown;
  const id = raw.replace(/-\d{8}$/, '');
  const efforts = match.spec.efforts ?? [];
  const describe = (description: string) => `默认（${native(source) && key === raw ? '' : '原厂参考：'}${description}）`;
  const known = Object.hasOwn(source.models, id) ? source.models[id] : undefined;
  if (known) {
    if (efforts.length && !efforts.includes(known.level) && !(known.level === 'none' && match.spec.toggle)) return unknown;
    return describe(format(known));
  }
  const rule = source.rule;
  if (rule && matches(rule, id) && efforts.includes(rule.level)) {
    return describe(format(rule));
  }
  const estimate = consensus(source.models, id);
  if (estimate && efforts.includes(estimate)) return `默认（推测：${labels.get(estimate)}）`;
  return unknown;
}
