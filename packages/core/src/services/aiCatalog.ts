/**
 * 模型目录查询：按服务地址与模型 ID 从运行时目录载荷中解析推理能力。
 *
 * 目录既可以是随包内置的 models.dev 快照，也可以是服务端在线刷新后缓存的载荷；
 * 查询逻辑只做通用匹配，不按具体供应商 / 模型名写规则：
 * 1. 服务地址归一化后匹配目录条目的 API 地址（含数据别名）；
 * 2. 精确匹配不到时，忽略末尾版本段（如 `/v1`、`/v1beta`、`/v4`）再匹配同源条目；
 * 3. 先按真实模型 ID 查找，再按 canonical 模型 ID 的变体（去供应商前缀、去日期后缀）查找。
 * 无服务地址的参考查询单独走全目录索引，不影响地址匹配。
 */
import type {
  AiCatalogModelTuple,
  AiCatalogPayload,
  AiCatalogProvider,
  AiReasoningModelSpec,
} from '../contracts/ai.js';
import { AI_CATALOG_JSON } from './aiCatalog.generated.js';

interface CatalogRuntime {
  payload: AiCatalogPayload;
  exact: Map<string, AiCatalogProvider[]>;
  fallback: Map<string, AiCatalogProvider[]>;
  aliases: Map<string, Map<string, string>>;
}

/** 目录查询结果。 */
export type AiCatalogLookupResult =
  | { status: 'found'; providerId: string; modelId: string; spec: AiReasoningModelSpec }
  | { status: 'unknown_provider' }
  | { status: 'unknown_model'; providerId: string };

const runtimes = new WeakMap<AiCatalog, CatalogRuntime>();

function providersAt(runtime: CatalogRuntime, address: string) {
  const url = normalizeBaseUrl(address);
  return url ? runtime.exact.get(url) ?? runtime.fallback.get(versionlessKey(url)) ?? [] : [];
}

/** 已建立索引、可直接用于能力解析的模型目录。 */
export interface AiCatalog {
  readonly payload: AiCatalogPayload;
  readonly providerCount: number;
  readonly modelCount: number;
  lookup(input: { baseUrl?: string | null; model?: string | null }): AiCatalogLookupResult;
}

const hasOwn = (target: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 归一化服务地址：保留协议、小写 host、折叠重复斜杠并去掉末尾斜杠。 */
function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return `${url.protocol}//${url.host.toLowerCase()}${pathname}`;
}

/** 版本容错键：去掉末尾的 `/v1`、`/v1beta`、`/v4` 等版本段。 */
function versionlessKey(normalized: string): string {
  return normalized.replace(/\/v\d+[a-z0-9]*$/i, '');
}

/** 同一服务地址由多个供应商共享时，普通供应商优先于 coding-plan 变体。 */
function providerRank(provider: AiCatalogProvider): [number, string] {
  return [provider.id.endsWith('-coding-plan') ? 1 : 0, provider.id];
}

function compareProviders(a: AiCatalogProvider, b: AiCatalogProvider): number {
  const [aPlan, aId] = providerRank(a);
  const [bPlan, bId] = providerRank(b);
  return aPlan - bPlan || compareText(aId, bId);
}

function addToBucket(
  bucket: Map<string, AiCatalogProvider[]>,
  key: string,
  provider: AiCatalogProvider,
): void {
  const list = bucket.get(key);
  if (!list) {
    bucket.set(key, [provider]);
    return;
  }
  if (!list.includes(provider)) list.push(provider);
}

/** 签名解码：`off` / `fixed` / `budget` / `toggle` + `effort:...` + `budget` 的 `+` 组合。 */
function specFromSignature(signature: string, maxOutputTokens: number | null): AiReasoningModelSpec {
  if (signature === 'off') {
    return { reasoning: false, maxOutputTokens };
  }
  let toggle = false;
  let budgetTokens = false;
  let efforts: string[] = [];
  for (const part of signature.split('+')) {
    if (part === 'toggle') toggle = true;
    else if (part === 'budget') budgetTokens = true;
    else if (part.startsWith('effort:')) {
      efforts = part
        .slice('effort:'.length)
        .split(',')
        .filter(Boolean);
    }
  }
  const spec: AiReasoningModelSpec = { reasoning: true, maxOutputTokens };
  if (toggle) spec.toggle = true;
  if (efforts.length > 0) spec.efforts = efforts;
  if (budgetTokens) spec.budgetTokens = true;
  return spec;
}

function foundResult(
  provider: AiCatalogProvider,
  modelId: string,
  runtime: CatalogRuntime,
): AiCatalogLookupResult {
  const tuple = provider.models[modelId];
  if (!tuple) {
    return { status: 'unknown_model', providerId: provider.id };
  }
  const signature = runtime.payload.signatures[tuple[0]] ?? 'off';
  const output = tuple[1];
  const maxOutputTokens =
    typeof output === 'number' && Number.isInteger(output) && output > 0 ? output : null;
  return {
    status: 'found',
    providerId: provider.id,
    modelId,
    spec: specFromSignature(signature, maxOutputTokens),
  };
}

/** canonical ID 的查询变体：完整 canonical、去日期后缀、去供应商前缀后的形式。 */
function canonicalAliasCandidates(canonical: string): string[] {
  const variants = new Set<string>();
  const withoutDate = canonical.replace(/-\d{4,8}$/, '');
  for (const value of [canonical, withoutDate]) {
    if (!value) continue;
    variants.add(value);
    const slash = value.indexOf('/');
    if (slash >= 0) variants.add(value.slice(slash + 1));
  }
  return [...variants];
}

/** 惰性建立单个供应商的 canonical 别名表；别名与真实模型 ID 冲突或指向不同能力时忽略。 */
function getAliasMap(runtime: CatalogRuntime, provider: AiCatalogProvider): Map<string, string> {
  const cached = runtime.aliases.get(provider.id);
  if (cached) return cached;
  const candidates = new Map<string, { modelId: string; fingerprint: string; conflict: boolean }>();
  for (const modelId of Object.keys(provider.models).sort(compareText)) {
    const tuple = provider.models[modelId];
    if (!tuple) continue;
    const canonical = typeof tuple[2] === 'string' ? tuple[2] : '';
    if (!canonical) continue;
    const fingerprint = `${tuple[0]}|${tuple[1]}`;
    for (const alias of canonicalAliasCandidates(canonical)) {
      if (alias === modelId || hasOwn(provider.models, alias)) continue;
      const existing = candidates.get(alias);
      if (!existing) {
        candidates.set(alias, { modelId, fingerprint, conflict: false });
      } else if (existing.fingerprint !== fingerprint) {
        existing.conflict = true;
      }
    }
  }
  const aliases = new Map<string, string>();
  for (const [alias, entry] of candidates) {
    if (!entry.conflict) aliases.set(alias, entry.modelId);
  }
  runtime.aliases.set(provider.id, aliases);
  return aliases;
}

function validatePayload(payload: unknown): AiCatalogPayload {
  if (!isRecord(payload)) throw new Error('模型目录载荷应为对象。');
  if (payload.v !== 1) throw new Error('模型目录载荷版本不受支持。');
  if (typeof payload.source !== 'string' || !payload.source.trim()) {
    throw new Error('模型目录缺少来源地址。');
  }
  if (typeof payload.fetchedAt !== 'string' || !payload.fetchedAt.trim()) {
    throw new Error('模型目录缺少更新时间。');
  }
  if (!Array.isArray(payload.signatures) || payload.signatures.some((item) => typeof item !== 'string')) {
    throw new Error('模型目录能力签名表格式无效。');
  }
  if (!Array.isArray(payload.providers)) throw new Error('模型目录缺少供应商列表。');
  const signatureCount = payload.signatures.length;
  for (const provider of payload.providers) {
    if (!isRecord(provider)) throw new Error('模型目录供应商条目格式无效。');
    if (typeof provider.id !== 'string' || !provider.id) throw new Error('模型目录供应商缺少 ID。');
    if (typeof provider.api !== 'string' || !provider.api) {
      throw new Error('模型目录供应商缺少 API 地址。');
    }
    if (
      provider.aliases !== undefined &&
      (!Array.isArray(provider.aliases) || provider.aliases.some((alias) => typeof alias !== 'string'))
    ) {
      throw new Error('模型目录供应商别名格式无效。');
    }
    if (!isRecord(provider.models)) throw new Error('模型目录供应商缺少模型表。');
    for (const tuple of Object.values(provider.models)) {
      if (!Array.isArray(tuple) || (tuple.length !== 2 && tuple.length !== 3)) {
        throw new Error('模型目录模型元组格式无效。');
      }
      const [signatureIndex, output, canonical] = tuple as unknown[];
      if (
        typeof signatureIndex !== 'number' ||
        !Number.isInteger(signatureIndex) ||
        signatureIndex < 0 ||
        signatureIndex >= signatureCount
      ) {
        throw new Error('模型目录模型引用了无效的能力签名。');
      }
      if (typeof output !== 'number' || !Number.isInteger(output) || output < 0) {
        throw new Error('模型目录模型输出上限格式无效。');
      }
      if (canonical !== undefined && typeof canonical !== 'string') {
        throw new Error('模型目录 canonical 模型 ID 格式无效。');
      }
    }
  }
  return payload as unknown as AiCatalogPayload;
}

/**
 * 校验并索引一份运行时模型目录载荷。
 *
 * @throws 载荷结构不合法时抛出带原因的 Error（调用方保留旧目录并记录错误）
 */
export function createAiCatalog(payload: unknown): AiCatalog {
  const valid = validatePayload(payload);
  const runtime: CatalogRuntime = {
    payload: valid,
    exact: new Map(),
    fallback: new Map(),
    aliases: new Map(),
  };
  let modelCount = 0;
  for (const provider of valid.providers) {
    modelCount += Object.keys(provider.models).length;
    for (const rawUrl of [provider.api, ...(provider.aliases ?? [])]) {
      const key = normalizeBaseUrl(rawUrl);
      if (!key) continue;
      addToBucket(runtime.exact, key, provider);
      addToBucket(runtime.fallback, versionlessKey(key), provider);
    }
  }
  for (const bucket of [runtime.exact, runtime.fallback]) {
    for (const list of bucket.values()) list.sort(compareProviders);
  }
  const catalog: AiCatalog = {
    payload: valid,
    providerCount: valid.providers.length,
    modelCount,
    lookup(input) {
      const providers = providersAt(runtime, input.baseUrl ?? '');
      if (providers.length === 0) return { status: 'unknown_provider' };
      const model = (input.model ?? '').trim().toLowerCase();
      if (!model) return { status: 'unknown_model', providerId: providers[0]!.id };

      for (const provider of providers) {
        if (hasOwn(provider.models, model)) return foundResult(provider, model, runtime);
      }
      for (const provider of providers) {
        const alias = getAliasMap(runtime, provider).get(model);
        if (alias) return foundResult(provider, alias, runtime);
      }
      return { status: 'unknown_model', providerId: providers[0]!.id };
    },
  };
  runtimes.set(catalog, runtime);
  return catalog;
}

let bundledCatalog: AiCatalog | null = null;

/** 随包内置的模型目录（离线与首次启动的兜底数据）。 */
export function getBundledAiCatalog(): AiCatalog {
  if (bundledCatalog) return bundledCatalog;
  const payload: unknown = JSON.parse(AI_CATALOG_JSON);
  bundledCatalog = createAiCatalog(payload);
  return bundledCatalog;
}

/**
 * 在模型目录中查找模型能力。
 *
 * @param input 服务地址与模型 ID（缺失或非法地址返回 unknown_provider）
 * @param catalog 目标目录；缺省使用随包内置目录
 */
export function lookupAiCatalogModel(
  input: { baseUrl?: string | null; model?: string | null },
  catalog?: AiCatalog,
): AiCatalogLookupResult {
  return (catalog ?? getBundledAiCatalog()).lookup(input);
}

interface ReferenceEntry {
  providerId: string;
  providerKey: string;
  modelId: string;
  canonical: string;
  canonicalAliases: string[];
  signatureIndex: number;
}

interface ReferenceIndex {
  providers: Set<string>;
  models: Map<string, ReferenceEntry[]>;
  capabilities: string[];
}

const referenceIndexes = new WeakMap<AiCatalog, ReferenceIndex>();

function modelNamespace(id: string): string {
  const slash = id.indexOf('/');
  return slash < 0 ? '' : id.slice(0, slash);
}

function getReferenceIndex(catalog: AiCatalog): ReferenceIndex {
  const cached = referenceIndexes.get(catalog);
  if (cached) return cached;
  const index: ReferenceIndex = {
    providers: new Set(),
    models: new Map(),
    // 比较解码后的能力，不比较元组中的输出上限或签名排列方式。
    capabilities: catalog.payload.signatures.map((signature) => {
      const spec = specFromSignature(signature, null);
      return JSON.stringify({ ...spec, efforts: spec.efforts && [...new Set(spec.efforts)].sort(compareText) });
    }),
  };
  for (const provider of catalog.payload.providers) {
    const providerKey = provider.id.toLowerCase();
    index.providers.add(providerKey);
    for (const [rawId, tuple] of Object.entries(provider.models)) {
      const modelId = rawId.trim().toLowerCase();
      if (!modelId) continue;
      const canonical = tuple[2]?.trim().toLowerCase() ?? '';
      const canonicalAliases = canonicalAliasCandidates(canonical);
      const entry: ReferenceEntry = {
        providerId: provider.id, providerKey, modelId, canonical, canonicalAliases, signatureIndex: tuple[0],
      };
      const keys = new Set([modelId, modelId.slice(modelId.indexOf('/') + 1), ...canonicalAliases]);
      for (const key of keys) {
        if (!key) continue;
        const list = index.models.get(key);
        if (list) list.push(entry);
        else index.models.set(key, [entry]);
      }
    }
  }
  referenceIndexes.set(catalog, index);
  return index;
}

/** 在指定条目内，实际模型 ID 优先于 canonical 和衍生别名。 */
function referenceProviderMatches(
  index: ReferenceIndex,
  providerKey: string,
  model: string,
  { nativeOnly = false, preferQualified = true } = {},
): ReferenceEntry[] {
  const qualified = `${providerKey}/${model}`;
  const matches: ReferenceEntry[] = [];
  let best = Infinity;
  for (const entry of index.models.get(model) ?? []) {
    if (entry.providerKey !== providerKey) continue;
    const owner = modelNamespace(entry.canonical) || modelNamespace(entry.modelId);
    if (nativeOnly && owner && owner !== providerKey) continue;
    const rank = entry.modelId === qualified ? (preferQualified ? 0 : 1)
      : entry.modelId === model ? (preferQualified ? 1 : 0)
      : entry.canonical === qualified || entry.canonical === model ? 2
      : entry.canonicalAliases.includes(model) ? 3
      : Infinity;
    if (rank === Infinity || rank > best) continue;
    if (rank < best) {
      best = rank;
      matches.length = 0;
    }
    matches.push(entry);
  }
  return matches;
}

type Reference = { providerId: string | null; spec: AiReasoningModelSpec; identity: string | null };

function entryIdentity(entry: ReferenceEntry): string {
  return entry.canonical || `${entry.providerKey}/${entry.modelId}`;
}

function referenceConsensus(
  catalog: AiCatalog,
  index: ReferenceIndex,
  matches: ReferenceEntry[],
): Reference | null {
  const first = matches[0];
  if (!first) return null;
  const capability = index.capabilities[first.signatureIndex];
  let providerId: string | null = first.providerId;
  let identity: string | null = entryIdentity(first);
  for (const entry of matches) {
    if (index.capabilities[entry.signatureIndex] !== capability) return null;
    if (entry.providerId !== providerId) providerId = null;
    if (entryIdentity(entry) !== identity) identity = null;
  }
  const signature = catalog.payload.signatures[first.signatureIndex] ?? 'off';
  return { providerId, spec: specFromSignature(signature, null), identity };
}

/**
 * 无服务地址时参考目录模型的推理能力，不把参考条目的输出上限用于当前服务。
 * 明确供应商前缀优先，其次用 canonical 命名空间验证原厂；否则只接受能力一致的候选。
 */
function resolveReference(
  model: string,
  catalog: AiCatalog = getBundledAiCatalog(),
  gateway?: URL,
): Reference | null {
  const key = model.trim().toLowerCase();
  if (!key) return null;
  const index = getReferenceIndex(catalog);
  const prefix = modelNamespace(key);
  const explicitProvider = index.providers.has(prefix);
  if (explicitProvider) {
    const explicit = referenceProviderMatches(index, prefix, key.slice(prefix.length + 1));
    if (explicit.length) return referenceConsensus(catalog, index, explicit);
  }

  // 优先匹配已有的完整 ID 或 canonical 别名。
  // 已知前缀在指定供应商找不到时，仅可参考同名 canonical，不能借用网关的私有 ID。
  const candidates = index.models.get(key) ?? [];
  // 路由分组仅剥离一层。非通用分组必须与当前网关主机的独立名称段匹配。
  if (gateway && prefix && !explicitProvider && !candidates.length) {
    const names = gateway.hostname.split('.').slice(0, -1).flatMap((part) => part.split('-'));
    if (prefix === 'auto' || prefix === 'default' || (prefix.length >= 3 && names.includes(prefix))) {
      return resolveReference(key.slice(prefix.length + 1), catalog);
    }
  }
  const matches = explicitProvider
    ? candidates.filter((entry) => modelNamespace(entry.canonical) === prefix && entry.canonicalAliases.includes(key))
    : candidates;
  const owners = new Set<string>();
  const canonicalIds = new Set<string>();
  for (const entry of matches) {
    const owner = modelNamespace(entry.canonical);
    if (owner && entry.canonicalAliases.includes(key)) {
      owners.add(owner);
      canonicalIds.add(entry.canonical);
    }
  }
  const [owner] = owners;
  if (owners.size === 1 && owner && index.providers.has(owner)) {
    const native = referenceProviderMatches(index, owner, key, { nativeOnly: true, preferQualified: false });
    if (native.length) return referenceConsensus(catalog, index, native);

    // 只有确实匹配 canonical（或其别名）才可回查原厂，网关私有 ID 不能冒充原厂别名。
    const canonicalMatches: ReferenceEntry[] = [];
    for (const id of canonicalIds) {
      const entries = referenceProviderMatches(index, owner, id.slice(owner.length + 1), { nativeOnly: true });
      if (entries.length === 0) return referenceConsensus(catalog, index, matches);
      for (const entry of entries) canonicalMatches.push(entry);
    }
    if (canonicalMatches.length) return referenceConsensus(catalog, index, canonicalMatches);
  }
  return referenceConsensus(catalog, index, matches);
}

export function lookupAiCatalogReference(model: string, catalog?: AiCatalog, gateway?: URL) {
  const match = resolveReference(model, catalog, gateway);
  return match && { providerId: match.providerId, spec: match.spec };
}

/** 默认提示要求唯一模型身份；同档位的多个型号只能复用能力，不能代选默认值。 */
export function reasoningModelIdentity(url: URL, model: string, catalog = getBundledAiCatalog()): Reference | null {
  const baseUrl = url.href;
  const found = catalog.lookup({ baseUrl, model });
  if (found.status === 'unknown_provider') return resolveReference(model, catalog, url);
  if (found.status === 'unknown_model') return null;
  const index = getReferenceIndex(catalog);
  const entries = index.models.get(model) ?? [];
  const runtime = runtimes.get(catalog);
  const providers = runtime ? providersAt(runtime, baseUrl) : [];
  const matches = entries.filter((entry) =>
    (entry.providerId === found.providerId || providers.some((p) => p.id === entry.providerId)) &&
    (found.modelId === model ? entry.modelId === model : entry.canonicalAliases.includes(model)));
  const result = referenceConsensus(catalog, index, matches);
  // 有条目但身份或能力冲突时，不允许再按历史裸名回退。
  return result ?? { providerId: found.providerId, spec: found.spec, identity: null };
}

/** 解析模型元组（导出给需要直接读取目录条目的调用方，例如展示模型输出上限）。 */
export type { AiCatalogModelTuple };
