/**
 * models.dev 原始数据 → 紧凑快照 → 运行时模型目录载荷的纯数据转换。
 *
 * 生成脚本（离线重建仓库快照）与服务端（在线刷新数据目录）共用同一份转换逻辑，
 * 保证两条路径产出的目录结构、能力签名与地址别名完全一致。本文件不依赖 Node 或
 * 浏览器 API，只做数据裁剪与归一化。
 */
import type {
  AiCatalogModelTuple,
  AiCatalogPayload,
  AiCatalogProvider,
} from '../contracts/ai.js';
// 注意：本文件会被 scripts/gen-ai-catalog.mjs 直接用 Node 导入并执行（原生类型擦除），
// 因此只允许可擦除的 TS 语法，且运行期不依赖任何 Node / 浏览器 API。

/** models.dev 目录源地址。 */
export const AI_CATALOG_SOURCE_URL = 'https://models.dev/api.json';

const EFFORT_TOKEN = /^[a-z][a-z0-9_-]{0,31}$/;
const KNOWN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** models.dev 未声明 api 的常见供应商：使用公开的 OpenAI 兼容入口。 */
const FALLBACK_APIS: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  mistral: 'https://api.mistral.ai/v1',
  xai: 'https://api.x.ai/v1',
  groq: 'https://api.groq.com/openai/v1',
};

/**
 * 应用内置预设与 models.dev 条目的 API 地址别名。
 * 仅用于把预设的 OpenAI 兼容入口对应到同一供应商的目录，不涉及模型规则。
 */
const PROVIDER_API_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'minimax-cn': ['https://api.minimaxi.com/v1'],
  minimax: ['https://api.minimax.io/v1'],
};

/** 裁剪后的快照模型条目。 */
export interface AiCatalogSnapshotModel {
  sig: string;
  out?: number;
  canon?: string;
}

/** 裁剪后的快照供应商条目。 */
export interface AiCatalogSnapshotProvider {
  id: string;
  name: string;
  api: string;
  aliases?: string[];
  models: Record<string, AiCatalogSnapshotModel>;
}

/** 提交在仓库中的 models.dev 裁剪快照。 */
export interface AiCatalogSnapshot {
  meta: { source: string; fetchedAt: string };
  providers: AiCatalogSnapshotProvider[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 只接受静态 https 地址；模板化地址（如 `${...}`）不参与目录匹配。 */
function isStaticHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text || text.includes('${') || text.includes('{') || text.includes('}')) return false;
  try {
    return new URL(text).protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeCatalogUrl(value: string): string {
  const url = new URL(value.trim());
  return `${url.origin}${url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '')}`;
}

function compareEfforts(a: string, b: string): number {
  const ai = KNOWN_EFFORTS.indexOf(a);
  const bi = KNOWN_EFFORTS.indexOf(b);
  if (ai >= 0 || bi >= 0) {
    if (ai < 0) return 1;
    if (bi < 0) return -1;
    return ai - bi;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 归一化档位值：小写、去重、过滤字面量 default 与非法 token，并按强度排序。 */
function normalizeEffortValues(values: readonly unknown[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const token = value.trim().toLowerCase();
    if (!token || token === 'default' || !EFFORT_TOKEN.test(token)) continue;
    unique.add(token);
  }
  return [...unique].sort(compareEfforts);
}

/** 把 models.dev 的 reasoning_options 压缩成稳定的能力签名。 */
function signatureOf(model: Record<string, unknown>): string {
  if (model.reasoning !== true) return 'off';
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : [];
  let toggle = false;
  let budget = false;
  const effortValues: unknown[] = [];
  for (const option of options) {
    if (!isRecord(option)) continue;
    if (option.type === 'toggle') toggle = true;
    if (option.type === 'budget_tokens') budget = true;
    if (option.type === 'effort' && Array.isArray(option.values)) {
      effortValues.push(...option.values);
    }
  }
  const efforts = normalizeEffortValues(effortValues);
  const parts: string[] = [];
  if (toggle) parts.push('toggle');
  if (efforts.length > 0) parts.push(`effort:${efforts.join(',')}`);
  if (budget) parts.push('budget');
  return parts.length > 0 ? parts.join('+') : 'fixed';
}

function resolveProviderApi(providerId: string, provider: Record<string, unknown>): string | null {
  if (isStaticHttpsUrl(provider.api)) return normalizeCatalogUrl(provider.api);
  const fallback = FALLBACK_APIS[providerId];
  if (fallback) return fallback;
  const surfaces = new Set<string>();
  const models = isRecord(provider.models) ? Object.values(provider.models) : [];
  for (const model of models) {
    const providerRecord = isRecord(model) && isRecord(model.provider) ? model.provider : null;
    const api = providerRecord?.api;
    if (isStaticHttpsUrl(api)) surfaces.add(normalizeCatalogUrl(api));
  }
  return surfaces.size === 1 ? [...surfaces][0]! : null;
}

/** 裁剪 models.dev 原始数据为可复现的紧凑快照。 */
export function buildAiCatalogSnapshot(
  apiJson: unknown,
  meta: { source: string; fetchedAt: string },
): AiCatalogSnapshot {
  if (!isRecord(apiJson)) {
    throw new Error('models.dev 数据格式异常：顶层应为供应商字典。');
  }
  const providers: AiCatalogSnapshotProvider[] = [];
  for (const providerId of Object.keys(apiJson).sort()) {
    const provider = apiJson[providerId];
    if (!isRecord(provider) || !isRecord(provider.models)) continue;
    const api = resolveProviderApi(providerId, provider);
    if (!api) continue;

    const rawModels = provider.models;
    const models: Record<string, AiCatalogSnapshotModel> = {};
    for (const rawKey of Object.keys(rawModels).sort()) {
      const model = rawModels[rawKey];
      if (!isRecord(model)) continue;
      if (typeof model.type === 'string' && model.type !== '' && model.type !== 'chat') continue;
      const rawId = model.id ?? rawKey;
      const id = String(rawId).trim().toLowerCase();
      if (!id) continue;
      const entry: AiCatalogSnapshotModel = { sig: signatureOf(model) };
      const limit = isRecord(model.limit) ? model.limit : null;
      const output = limit?.output;
      if (typeof output === 'number' && Number.isInteger(output) && output > 0) entry.out = output;
      const canonical =
        typeof model.canonical_model_id === 'string'
          ? model.canonical_model_id.trim().toLowerCase()
          : '';
      if (canonical) entry.canon = canonical;
      models[id] = entry;
    }
    if (Object.keys(models).length === 0) continue;

    const record: AiCatalogSnapshotProvider = {
      id: providerId,
      name: typeof provider.name === 'string' ? provider.name : providerId,
      api,
      models,
    };
    const aliases = PROVIDER_API_ALIASES[providerId];
    if (aliases && aliases.length > 0) {
      record.aliases = [...new Set(aliases.map(normalizeCatalogUrl))].sort();
    }
    providers.push(record);
  }
  return {
    meta: { source: meta.source, fetchedAt: meta.fetchedAt },
    providers,
  };
}

/** 把快照编码成运行时紧凑结构：签名表 + 供应商模型元组 `[sigIndex, out, canon?]`。 */
export function buildAiCatalogPayload(snapshot: AiCatalogSnapshot): AiCatalogPayload {
  const signatureSet = new Set<string>();
  for (const provider of snapshot.providers) {
    for (const model of Object.values(provider.models)) signatureSet.add(model.sig);
  }
  const signatures = [...signatureSet].sort();
  const signatureIndexBySig = new Map(signatures.map((signature, index) => [signature, index]));

  const providers: AiCatalogProvider[] = [...snapshot.providers]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((provider) => {
      const models: Record<string, AiCatalogModelTuple> = {};
      for (const id of Object.keys(provider.models).sort()) {
        const entry = provider.models[id]!;
        const signatureIndex = signatureIndexBySig.get(entry.sig) ?? 0;
        models[id] = entry.canon
          ? [signatureIndex, entry.out ?? 0, entry.canon]
          : [signatureIndex, entry.out ?? 0];
      }
      return Array.isArray(provider.aliases) && provider.aliases.length > 0
        ? {
            id: provider.id,
            api: provider.api,
            aliases: [...provider.aliases].sort(),
            models,
          }
        : { id: provider.id, api: provider.api, models };
    });

  return {
    v: 1,
    source: snapshot.meta.source,
    fetchedAt: snapshot.meta.fetchedAt,
    signatures,
    providers,
  };
}
