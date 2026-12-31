/**
 * AI 生成的共享契约：协议枚举、来源、上限与计划快照类型。
 *
 * 提示词、JSON Schema、输出解析与语义校验全部在 `trip/`（行程单一事实源）；
 * 这里只保留服务端 / 移动端 / 设置页都会用到的稳定常量与类型。
 */

/** 支持的协议枚举。 */
export const AI_PROTOCOLS = ['openai_chat', 'anthropic_messages', 'gemini_generate'] as const;

/** 协议标识。 */
export type AiProtocol = (typeof AI_PROTOCOLS)[number];

export type { AiReasoningDefaults } from '../contracts/ai.js';
export { getBundledReasoningDefaults, parseReasoningDefaults } from '../services/aiDefaultData.js';

/** 协议展示名（给用户看）。 */
export const AI_PROTOCOL_LABELS: Readonly<Record<AiProtocol, string>> = {
  openai_chat: 'OpenAI 兼容',
  anthropic_messages: 'Anthropic 兼容',
  gemini_generate: 'Gemini 兼容',
};

export {
  aiReasoningEffortLabel,
  isAiReasoningEffort,
  normalizeAiReasoningEffort,
  resolveAiReasoningCapability,
  type AiReasoningCapability,
  type AiReasoningCapabilityInput,
  type AiReasoningCapabilityState,
  type AiReasoningEffortOption,
} from '../services/aiReasoning.js';
export type {
  AiCatalogAutoRefreshInput,
  AiCatalogAutoRefreshSettings,
  AiCatalogMeta,
  AiCatalogModelTuple,
  AiCatalogOrigin,
  AiCatalogPayload,
  AiCatalogProvider,
  AiCatalogView,
} from '../contracts/ai.js';
export { AI_CATALOG_REFRESH_DEFAULT_HOURS, AI_CATALOG_REFRESH_MAX_HOURS, AI_CATALOG_REFRESH_MIN_HOURS } from '../contracts/ai.js';
export {
  createAiCatalog,
  getBundledAiCatalog,
  lookupAiCatalogModel,
  type AiCatalog,
  type AiCatalogLookupResult,
} from '../services/aiCatalog.js';
export {
  AI_CATALOG_SOURCE_URL,
  buildAiCatalogPayload,
  buildAiCatalogSnapshot,
  type AiCatalogSnapshot,
  type AiCatalogSnapshotModel,
  type AiCatalogSnapshotProvider,
} from '../services/aiCatalogSource.js';
export {
  getAiProviderTransportMetadata,
  resolveAiProviderTransportMetadata,
  type AiCatalogModelCatalogRule,
  type AiCatalogModelSurface,
  type AiCatalogSessionHeaderRule,
  type AiProviderTransportMetadata,
} from '../services/aiProviderMetadata.js';
export {
  AI_MAX_TOKENS_LIMIT,
  AI_MAX_TOKENS_MIN,
  AI_REASONING_RESERVES,
  AI_REASONING_RESERVE_DEFAULT,
  aiReasoningReserve,
} from '../services/aiLimits.js';

/** 凭据来源。 */
export const AI_GENERATION_SOURCES = ['personal', 'platform'] as const;

/** 凭据来源标识。 */
export type AiGenerationSource = (typeof AI_GENERATION_SOURCES)[number];

/** 生成输入规模上限（规划与路由校验共用）。 */
export const AI_GENERATION_LIMITS = {
  maxDays: 30,
  maxPlaces: 300,
  maxExtraRequirements: 2000,
  maxOutputChars: 600_000,
} as const;

/** 传给 AI 的计划快照（只含计划资料，不含成员目录）。 */
export interface PlatformPromptPlan {
  title: string;
  origin: string;
  destinations: string[];
  date_from: string | null;
  date_to: string | null;
  days: number;
  travelers: number;
  budget_min_yuan: number | null;
  budget_max_yuan: number | null;
  preferences: string[];
  member_roles: string[];
  accommodation_standard: string;
  must_visit: string[];
  avoid: string[];
  special_needs: string;
  notes: string;
}
