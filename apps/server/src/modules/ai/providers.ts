/**
 * 主流 AI 协议适配器。
 *
 * 只使用标准 HTTPS JSON 请求，不引入供应商 SDK：OpenAI 兼容 Chat Completions、
 * Anthropic Messages、Google Gemini generateContent 三条路径覆盖主流供应商。
 * Key 只放进请求头，绝不进 URL；上游错误正文不回传、不记录。
 */
import {
  buildAiGenerateRequest,
  extractAiProviderText,
  extractOpenAiSseText,
  resolveAiProviderTransportMetadata,
  type AiCatalogModelCatalogRule,
  type AiPromptInput,
  type AiProviderUsage,
  type ExtractedAiProviderText,
} from '@tripatlas/core';
import { AI_PROTOCOLS, type AiProtocol } from '@tripatlas/core/ai';
import type { AiMaxTokensMode, AiModelOption, AiReasoningEffort, AiTimeoutMode } from '@tripatlas/core/contracts/ai';

import { AppError } from '../../lib/errors.js';
import {
  buildEndpointUrl,
  requestHttpsJson,
  requestHttpsText,
  resolvePublicHttpsTarget,
  type JsonRequester,
  type SafeTarget,
  type TextRequester,
} from './safeHttp.js';

/** 运行时凭据（只在服务端内存中使用）。 */
export interface AiRuntimeConfig {
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  reasoningEffort?: AiReasoningEffort;
  maxTokensMode?: AiMaxTokensMode;
  maxTokens?: number | null;
  timeoutMode?: AiTimeoutMode;
  timeoutSeconds?: number | null;
}

/** 连通测试结果。 */
export interface AiConnectionTestResult {
  ok: boolean;
  code: string | null;
  message: string;
  latency_ms: number;
}

/**
 * 生成请求的原始响应体上限。
 * OpenAI 兼容生成走 SSE 流式返回：推理过程与逐帧 JSON 包装会让原始字节数
 * 远大于最终行程 JSON（历史 4 天行程正文约 16KB，但完成 token 近 1.8 万），
 * 2MB 会在长行程 + 长推理时提前截断；这里按最大输出预算留足余量。
 */
export const AI_GENERATE_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** 供应商客户端依赖（单测可注入目标解析与传输）。 */
export interface AiProviderClientOptions {
  /** 解析并校验 Base URL；缺省用公网 HTTPS 解析。 */
  resolveTarget?: (baseUrl: string) => Promise<SafeTarget>;
  /** 出站 JSON 请求；缺省用钉住已校验地址的 HTTPS 实现。 */
  requester?: JsonRequester;
  /** 出站文本请求（SSE 流式生成）；缺省用钉住已校验地址的 HTTPS 实现。 */
  textRequester?: TextRequester;
  /** 用于单测断言请求构造。 */
  generateTimeoutMs?: number;
  testTimeoutMs?: number;
}

/** 模型列表查询入参（不需要已选模型）。 */
export type AiModelListConfig = Pick<AiRuntimeConfig, 'protocol' | 'baseUrl' | 'apiKey'>;

/** 供应商客户端。 */
export interface AiProviderClient {
  /** 最小请求测试鉴权 / 模型 / 网络，不携带任何用户数据。 */
  testConnection(config: AiRuntimeConfig): Promise<AiConnectionTestResult>;
  /** 从供应商读取可用模型列表。 */
  listModels(config: AiModelListConfig): Promise<AiModelOption[]>;
  /** 生成一次；失败抛 AppError。支持单字符串或分层提示词（稳定 system + 追加消息）。 */
  generate(
    config: AiRuntimeConfig,
    prompt: AiPromptInput,
    options?: {
      signal?: AbortSignal;
      maxOutputChars?: number;
      maxTokens?: number;
      timeoutMs?: number;
      reasoningEffort?: AiReasoningEffort | null;
      /** 结构化输出 JSON Schema（OpenAI 兼容 response_format / Gemini responseSchema）。 */
      jsonSchema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
    },
  ): Promise<{ text: string; usage?: AiProviderUsage; truncated?: boolean }>;
}

/** 协议断言（防止绕过路由校验直接调用适配器）。 */
function assertProtocol(protocol: string): asserts protocol is AiProtocol {
  if (!(AI_PROTOCOLS as readonly string[]).includes(protocol)) {
    throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'protocol' }, '不支持的 AI 协议');
  }
}

/** 取对象（非数组）。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const MODEL_REASONING_EFFORTS: ReadonlySet<string> = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** 只采信明确的默认值声明，按字段优先级采用首个可识别的档位。 */
function modelReasoningMetadata(item: Record<string, unknown>): Pick<AiModelOption, 'default_reasoning_effort'> {
  const reasoningEffort = asRecord(asRecord(item['reasoning'])?.['effort']);
  for (const candidate of [
    item['default_reasoning_effort'],
    item['default_reasoning_level'],
    asRecord(item['think_efforts'])?.['default_effort'],
    reasoningEffort?.['default'],
  ]) {
    if (typeof candidate !== 'string') continue;
    const effort = candidate.trim().toLowerCase();
    if (MODEL_REASONING_EFFORTS.has(effort)) return { default_reasoning_effort: effort };
  }
  return {};
}

/** 模型列表端点与鉴权头。 */
function buildModelsRequest(config: AiModelListConfig): { urlPath: string; headers: Record<string, string> } {
  if (config.protocol === 'openai_chat') {
    return { urlPath: 'models', headers: { Authorization: `Bearer ${config.apiKey}` } };
  }
  if (config.protocol === 'anthropic_messages') {
    return {
      urlPath: 'models?limit=1000',
      headers: { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
    };
  }
  return { urlPath: 'models?pageSize=1000', headers: { 'x-goog-api-key': config.apiKey } };
}

interface CatalogModelSurface {
  protocol: AiProtocol;
  baseUrl?: string;
}

/** 目录元数据声明的模型目录入口，仅接受目录给出的 HTTPS 入口前缀。 */
function surfaceBaseUrl(value: unknown, prefix: string): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  const normalized = url.toString().replace(/\/+$/, '');
  if (!normalized.startsWith(prefix)) return undefined;
  return normalized;
}

function catalogSurfaceOf(item: Record<string, unknown>, catalog: AiCatalogModelCatalogRule): CatalogModelSurface | null {
  const api = asRecord(item['api']);
  if (!api) return null;
  const available = new Map<string, CatalogModelSurface>();
  for (const surface of catalog.surfaces) {
    const entry = asRecord(api[surface.apiKey]);
    if (entry) {
      const baseUrl = surfaceBaseUrl(entry['base_url'], catalog.surfaceBaseUrlPrefix);
      available.set(surface.apiKey, { protocol: surface.protocol, ...(baseUrl ? { baseUrl } : {}) });
    }
  }
  if (available.size === 0) return null;
  const recommended = typeof item['recommended_api'] === 'string' ? item['recommended_api'] : '';
  const preferred = available.get(recommended);
  if (preferred) return preferred;
  for (const surface of catalog.surfaces) {
    const matched = available.get(surface.apiKey);
    if (matched) return matched;
  }
  return null;
}

function parseCatalogModels(json: unknown, catalog: AiCatalogModelCatalogRule): AiModelOption[] {
  const data = asRecord(json)?.['data'];
  if (!Array.isArray(data)) throw new AppError(502, 'AI_BAD_RESPONSE', {}, 'AI 服务返回的模型列表无法识别');
  const options: AiModelOption[] = [];
  for (const raw of data) {
    const item = asRecord(raw);
    if (!item || item['type'] === 'decision') continue;
    const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
    if (!id) continue;
    const surface = catalogSurfaceOf(item, catalog);
    if (!surface) continue;
    const name = typeof item['name'] === 'string' && item['name'].trim() ? item['name'].trim() : undefined;
    options.push({
      id,
      ...(name ? { label: name } : {}),
      protocol: surface.protocol,
      ...(surface.baseUrl ? { base_url: surface.baseUrl } : {}),
      ...modelReasoningMetadata(item),
    });
  }
  return options;
}

function renderCatalogHeaders(template: Readonly<Record<string, string>>, apiKey: string): Record<string, string> {
  return Object.fromEntries(Object.entries(template).map(([name, value]) => [name, value.replaceAll('{apiKey}', apiKey)]));
}

function parseModels(
  protocol: AiProtocol,
  json: unknown,
  modelCatalog: AiCatalogModelCatalogRule | null,
): AiModelOption[] {
  if (modelCatalog) return parseCatalogModels(json, modelCatalog);
  const root = asRecord(json);
  if (!root) throw new AppError(502, 'AI_BAD_RESPONSE', {}, 'AI 服务返回的模型列表无法识别');
  const options: AiModelOption[] = [];
  if (protocol === 'gemini_generate') {
    const models = root['models'];
    if (!Array.isArray(models)) throw new AppError(502, 'AI_BAD_RESPONSE', {}, 'AI 服务返回的模型列表无法识别');
    for (const raw of models) {
      const item = asRecord(raw);
      if (!item || typeof item['name'] !== 'string') continue;
      const methods = item['supportedGenerationMethods'];
      if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
      const id = item['name'].replace(/^models\//, '').trim();
      if (!id) continue;
      const label = typeof item['displayName'] === 'string' && item['displayName'].trim() ? item['displayName'].trim() : undefined;
      options.push({ id, ...(label ? { label } : {}), ...modelReasoningMetadata(item) });
    }
    return options;
  }
  const data = root['data'];
  if (!Array.isArray(data)) throw new AppError(502, 'AI_BAD_RESPONSE', {}, 'AI 服务返回的模型列表无法识别');
  for (const raw of data) {
    const item = asRecord(raw);
    if (!item || typeof item['id'] !== 'string') continue;
    const id = item['id'].trim();
    if (!id) continue;
    const rawLabel = protocol === 'anthropic_messages' ? item['display_name'] : item['name'];
    const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : undefined;
    options.push({ id, ...(label ? { label } : {}), ...modelReasoningMetadata(item) });
  }
  return options;
}

/** 去重并按显示名（缺省用 id）排序。 */
function sortModelOptions(options: AiModelOption[]): AiModelOption[] {
  const seen = new Set<string>();
  return options
    .filter((item) => {
      const key = `${item.protocol ?? ''}:${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      const left = (a.label ?? a.id).toLowerCase();
      const right = (b.label ?? b.id).toLowerCase();
      return left.localeCompare(right, 'zh-CN') || a.id.localeCompare(b.id);
    });
}

/** 上游非 2xx → 用户可读且不含上游正文的错误。 */
function mapHttpError(status: number): AppError {
  if (status === 401 || status === 403) {
    return new AppError(502, 'AI_AUTH_FAILED', {}, 'AI 服务鉴权失败，请检查 API Key');
  }
  if (status === 404) {
    return new AppError(502, 'AI_MODEL_NOT_FOUND', {}, 'AI 服务或模型不存在，请检查地址与模型名称');
  }
  if (status === 402) {
    return new AppError(
      402,
      'AI_PAYMENT_REQUIRED',
      {},
      'AI 服务账户余额不足或当前模型不在订阅范围内，请检查服务商账户或更换模型',
    );
  }
  if (status === 429) {
    return new AppError(429, 'AI_RATE_LIMITED', {}, 'AI 服务限流或额度不足，请稍后重试');
  }
  if (status === 400 || status === 422) {
    return new AppError(502, 'AI_REQUEST_REJECTED', {}, 'AI 服务拒绝了请求，请检查模型名称与参数');
  }
  if (status >= 500) {
    return new AppError(502, 'AI_UPSTREAM_ERROR', {}, 'AI 服务暂时不可用，请稍后重试');
  }
  return new AppError(502, 'AI_BAD_RESPONSE', { status }, 'AI 服务返回了异常响应');
}

/**
 * 创建默认供应商客户端。
 *
 * @param options 可注入依赖（单测）。
 */
export function createAiProviderClient(options: AiProviderClientOptions = {}): AiProviderClient {
  const resolveTarget = options.resolveTarget ?? ((baseUrl: string) => resolvePublicHttpsTarget(baseUrl));
  const requester = options.requester ?? requestHttpsJson;
  const textRequester: TextRequester =
    options.textRequester ??
    (options.requester
      ? async (input) => {
          const response = await options.requester!(input);
          return {
            status: response.status,
            bodyText: JSON.stringify(response.json),
            bytes: response.bytes,
          };
        }
      : requestHttpsText);
  const testTimeoutMs = options.testTimeoutMs ?? 15_000;
  const generateTimeoutMs = options.generateTimeoutMs ?? 180_000;

  async function call(
    config: AiRuntimeConfig,
    prompt: AiPromptInput,
    callOptions: {
      maxTokens: number;
      timeoutMs: number;
      maxBytes: number;
      jsonMode: boolean;
      signal?: AbortSignal;
      reasoningEffort?: AiReasoningEffort | null;
      stream?: boolean;
      jsonSchema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
    },
  ): Promise<ExtractedAiProviderText> {
    assertProtocol(config.protocol);
    if (!config.apiKey) throw new AppError(400, 'AI_KEY_MISSING', {}, '缺少 API Key');
    if (!config.model.trim()) throw new AppError(400, 'AI_CONFIG_INVALID', { field: 'model' }, '模型名称不能为空');
    const target = await resolveTarget(config.baseUrl);
    const url = buildEndpointUrl(target.url.toString().replace(/\/+$/, ''), config.protocol, config.model);
    const requestOptions = {
      maxTokens: callOptions.maxTokens,
      jsonMode: callOptions.jsonMode,
      reasoningEffort: callOptions.reasoningEffort ?? null,
      ...(callOptions.jsonSchema ? { jsonSchema: callOptions.jsonSchema } : {}),
      ...(callOptions.stream ? { stream: true } : {}),
    };
    const requestInputOf = (request: { headers: Record<string, string>; body: string }) => ({
      url,
      method: 'POST' as const,
      headers: request.headers,
      body: request.body,
      timeoutMs: callOptions.timeoutMs,
      maxBytes: callOptions.maxBytes,
      addresses: target.addresses,
      ...(callOptions.signal ? { signal: callOptions.signal } : {}),
    });
    let request = buildAiGenerateRequest(config, prompt, requestOptions);
    let extracted: ReturnType<typeof extractAiProviderText>;
    if (callOptions.stream === true && config.protocol === 'openai_chat') {
      let response = await textRequester(requestInputOf(request));
      if (response.status === 400 || response.status === 422) {
        // 有些兼容网关不识别 stream_options；去掉该字段重试一次，流式生成仍然可用。
        request = buildAiGenerateRequest(config, prompt, {
          ...requestOptions,
          includeStreamUsage: false,
        });
        response = await textRequester(requestInputOf(request));
      }
      if (response.status < 200 || response.status >= 300) throw mapHttpError(response.status);
      const trimmed = response.bodyText.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        // 部分兼容网关会忽略 stream 参数直接返回完整 JSON。
        try {
          extracted = extractAiProviderText(config.protocol, JSON.parse(trimmed) as unknown);
        } catch {
          extracted = { text: '', malformed: true };
        }
      } else {
        extracted = extractOpenAiSseText(response.bodyText);
      }
    } else {
      const response = await requester(requestInputOf(request));
      if (response.status < 200 || response.status >= 300) throw mapHttpError(response.status);
      extracted = extractAiProviderText(config.protocol, response.json);
    }
    if (extracted.malformed) {
      throw new AppError(
        502,
        'AI_BAD_RESPONSE',
        {},
        'AI 服务返回的内容结构无法识别，请检查协议与 Base URL 是否匹配（OpenAI 兼容需支持 /chat/completions）',
      );
    }
    if (!extracted.text.trim()) {
      throw new AppError(
        502,
        'AI_BAD_RESPONSE',
        {},
        extracted.truncated
          ? '模型输出达到长度上限且未返回正文（推理模型可能耗尽输出额度）；请更换模型或提高输出额度后重试'
          : extracted.reasoningOnly
            ? '模型只返回了推理过程，没有给出最终回答；请更换非推理模型或提高输出额度后重试'
            : 'AI 服务返回了空内容',
      );
    }
    return extracted;
  }

  return {
    async listModels(config) {
      assertProtocol(config.protocol);
      if (!config.apiKey) throw new AppError(400, 'AI_KEY_MISSING', {}, '缺少 API Key');
      const target = await resolveTarget(config.baseUrl);
      const base = target.url.toString().replace(/\/+$/, '');
      const modelCatalog = resolveAiProviderTransportMetadata({ baseUrl: base })?.modelCatalog ?? null;
      const modelsRequest = buildModelsRequest(config);
      const url = modelCatalog ? new URL(modelCatalog.modelsUrl) : new URL(`${base}/${modelsRequest.urlPath}`);
      const headers = modelCatalog
        ? renderCatalogHeaders(modelCatalog.headers ?? { Authorization: 'Bearer {apiKey}' }, config.apiKey)
        : modelsRequest.headers;
      const response = await requester({
        url,
        method: 'GET',
        headers,
        timeoutMs: testTimeoutMs,
        maxBytes: 512 * 1024,
        addresses: target.addresses,
      });
      if (response.status < 200 || response.status >= 300) throw mapHttpError(response.status);
      return sortModelOptions(parseModels(config.protocol, response.json, modelCatalog));
    },

    async testConnection(config) {
      const startedAt = Date.now();
      try {
        await call(config, '请只回复 OK', {
          // 给推理型模型留出思考余量，避免 64 token 全花在推理上、正文为空被误判失败。
          maxTokens: 256,
          timeoutMs: testTimeoutMs,
          maxBytes: 128 * 1024,
          jsonMode: false,
        });
        return { ok: true, code: null, message: '连接成功', latency_ms: Date.now() - startedAt };
      } catch (error) {
        if (error instanceof AppError) {
          return { ok: false, code: error.code, message: error.message, latency_ms: Date.now() - startedAt };
        }
        return {
          ok: false,
          code: 'AI_BAD_RESPONSE',
          message: '连接测试失败，请检查地址、模型与密钥',
          latency_ms: Date.now() - startedAt,
        };
      }
    },

    async generate(config, prompt, generateOptions = {}) {
      const extracted = await call(config, prompt, {
        maxTokens: generateOptions.maxTokens ?? 8192,
        timeoutMs: generateOptions.timeoutMs ?? generateTimeoutMs,
        maxBytes: AI_GENERATE_MAX_RESPONSE_BYTES,
        jsonMode: true,
        reasoningEffort: generateOptions.reasoningEffort ?? null,
        ...(generateOptions.jsonSchema ? { jsonSchema: generateOptions.jsonSchema } : {}),
        ...(config.protocol === 'openai_chat' ? { stream: true } : {}),
        ...(generateOptions.signal ? { signal: generateOptions.signal } : {}),
      });
      const text = extracted.text;
      if (generateOptions.maxOutputChars && text.length > generateOptions.maxOutputChars) {
        throw new AppError(502, 'AI_OUTPUT_INVALID', {}, '模型返回内容过长，未生成草稿');
      }
      return {
        text,
        ...(extracted.usage ? { usage: extracted.usage } : {}),
        ...(extracted.truncated ? { truncated: true } : {}),
      };
    },
  };
}
