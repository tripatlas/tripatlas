/** 在线 AI / MCP 服务视图类型（与自托管服务端契约一致，不依赖 apps/web）。 */
import type {
  AiGenerationSource,
  AiProtocol,
  PlatformPromptPlan,
} from '../ai/index.js';
import type { TripEditScope } from '../trip/types.js';

export type { AiGenerationSource, AiProtocol, PlatformPromptPlan };

/** 最近一次连接测试结果。 */
export interface AiTestStatus {
  ok: boolean | null;
  code: string | null;
  tested_at: string | null;
}

/**
 * AI 推理强度选项。
 * `provider_default` 表示跟随模型供应商默认；其余值来自模型目录标注的强度 token
 * （如 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）。
 */
export type AiReasoningEffort = string;

/** 模型目录中的推理能力描述，用于推导可选强度与输出上限。 */
export interface AiReasoningModelSpec {
  reasoning: boolean;
  /** 支持关闭思考（目录中的 toggle 选项，对应 `none`）。 */
  toggle?: boolean;
  /** 目录标注的强度档位值（保持目录顺序，已过滤 `default` 与非法值）。 */
  efforts?: readonly string[];
  /** 仅支持通过思考 token 预算调节，不提供统一强度档位。 */
  budgetTokens?: boolean;
  /** 模型目录标注的最大输出 tokens；未知时为 null。 */
  maxOutputTokens?: number | null;
}

/** 运行时模型目录中的单个模型元组：`[能力签名下标, 输出上限（0 表示未知）, canonical 模型 ID?]`。 */
export type AiCatalogModelTuple = readonly [number, number] | readonly [number, number, string];

/** 运行时模型目录的供应商条目。 */
export interface AiCatalogProvider {
  id: string;
  api: string;
  aliases?: readonly string[];
  models: Record<string, AiCatalogModelTuple>;
}

export interface AiPublishedDefault {
  level: string;
  mode?: 'off' | 'adaptive' | 'effort';
}

/** 独立于模型能力，仅描述省略参数的原厂行为。 */
export interface AiReasoningDefaults {
  v: 1;
  providers: readonly {
    owners: readonly string[];
    protocol: AiProtocol;
    endpoint: string;
    sources: readonly string[];
    models: Record<string, AiPublishedDefault>;
    rule?: AiPublishedDefault & { prefix: string; minMinor?: number };
  }[];
}

/** 运行时模型目录载荷（服务端存储、传输与各端解析共用的同一份结构）。 */
export interface AiCatalogPayload {
  reasoningDefaults?: AiReasoningDefaults;
  v: number;
  source: string;
  fetchedAt: string;
  signatures: readonly string[];
  providers: readonly AiCatalogProvider[];
}

/** 当前生效目录的来源：随包内置、本地缓存或本次在线刷新。 */
export type AiCatalogOrigin = 'bundled' | 'cache' | 'remote';

/** 自动更新设置（按小时配置，至少 1 小时、至多 7 天）。 */
export interface AiCatalogAutoRefreshSettings {
  enabled: boolean;
  intervalHours: number;
}

/** 模型目录维护状态（随目录视图返回，用于配置界面的「模型目录维护」章节）。 */
export interface AiCatalogMeta {
  origin: AiCatalogOrigin;
  source: string;
  fetchedAt: string;
  providers: number;
  models: number;
  lastAttemptAt: string | null;
  lastError: string | null;
  refreshing: boolean;
  autoRefresh: AiCatalogAutoRefreshSettings;
  nextRefreshAt: string | null;
}

/** 服务端返回给各端的模型目录视图。 */
export interface AiCatalogView {
  catalog: AiCatalogPayload;
  meta: AiCatalogMeta;
}

/** 自动更新设置写入。 */
export type AiCatalogAutoRefreshInput = AiCatalogAutoRefreshSettings;

/** 模型目录自动更新间隔范围（小时）。 */
export const AI_CATALOG_REFRESH_MIN_HOURS = 1;
export const AI_CATALOG_REFRESH_MAX_HOURS = 168;
export const AI_CATALOG_REFRESH_DEFAULT_HOURS = 24;

export type AiMaxTokensMode = 'auto' | 'unlimited' | 'custom';

export type AiTimeoutMode = 'auto' | 'unlimited' | 'custom';

export interface AiGenerationConfigInput {
  reasoning_effort?: AiReasoningEffort;
  max_tokens_mode?: AiMaxTokensMode;
  max_tokens?: number | null;
  timeout_mode?: AiTimeoutMode;
  timeout_seconds?: number | null;
}

export interface AiGenerationParams {
  reasoning_effort: AiReasoningEffort;
  max_tokens_mode: AiMaxTokensMode;
  max_tokens: number | null;
  timeout_mode: AiTimeoutMode;
  timeout_seconds: number | null;
}

/** 保存/测试个人 AI 配置的输入。 */
export interface AiConfigInput extends AiGenerationConfigInput {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 连接测试输入：`config_id` 指向编辑中的配置，未填 Key 时复用该配置的已保存 Key。 */
export interface AiConfigTestInput extends AiConfigInput {
  config_id?: string;
}

/** 拉取可用模型列表的输入。 */
export interface AiModelsInput {
  protocol: AiProtocol;
  base_url: string;
  api_key?: string;
  config_id?: string;
}

/** 多组 AI 配置中的一项（个人 / 平台共用视图字段；Key 只写不读）。 */
export interface AiConfigProfileView extends AiGenerationParams {
  configured: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  last_test: AiTestStatus;
  id: string;
  name: string;
  enabled: boolean;
  created_at: string | null;
  updated_at: string | null;
}

/** 平台 AI 配置项视图（仅管理员可见）。 */
export interface PlatformAiConfigProfileView extends AiConfigProfileView {
  updated_by: string | null;
}

/** 新增 / 编辑配置项输入；`name` 缺省时沿用原名或自动命名。 */
export interface AiConfigProfileInput extends AiConfigInput {
  name?: string;
}

/** 平台配置项输入。 */
export type PlatformAiConfigProfileInput = AiConfigProfileInput;

/** 平台全局配额设置（对所有平台配置项共同生效）。 */
export interface PlatformAiSettingsView {
  daily_limit: number;
  max_concurrency: number;
  geocode_during_generation: boolean;
  /** 服务端已配置的在线坐标解析服务（按主备顺序）；只读。 */
  geocoding_providers: string[];
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台全局配额写入。 */
export interface PlatformAiSettingsInput {
  daily_limit: number;
  max_concurrency: number;
  geocode_during_generation: boolean;
}

/** 模型下拉选项。 */
export interface AiModelOption {
  id: string;
  label?: string;
  protocol?: AiProtocol;
  /** 同一网关按协议拆分的推荐 Base URL（如 OpenCode 各协议入口）。 */
  base_url?: string;
  /** 供应商在模型列表中明确声明的默认思考强度；未声明或无法识别时省略。 */
  default_reasoning_effort?: string;
}

/** 连接测试结果。 */
export interface AiConnectionTestView {
  ok: boolean;
  code: string | null;
  message: string;
  latency_ms: number;
  tested_at: string;
}

/** 个人 MCP 接入状态（token 仅生成/重置时返回明文）。 */
export interface McpAccessView {
  enabled: boolean;
  endpoint: string;
  has_token: boolean;
  token: string | null;
  token_hint: string | null;
  created_at: string | null;
  last_used_at: string | null;
}

/** 模型列表响应。 */
export interface AiModelsView {
  models: AiModelOption[];
}

/** 外部 AI 接入通道状态。 */
export interface AiChannels {
  mcp: {
    enabled: boolean;
    endpoint: string;
    token_ready: boolean;
  };
}

/** 平台 MCP 配置视图。 */
export interface McpConfigView {
  enabled: boolean;
  public_base_url: string | null;
  rate_limit_per_minute: number;
  /** 是否允许外部 AI 调用直接写回正式版本的工具（默认关闭）。 */
  allow_direct_write: boolean;
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台 MCP 配置写入。 */
export interface McpConfigInput {
  enabled: boolean;
  public_base_url: string | null;
  rate_limit_per_minute: number;
  allow_direct_write: boolean;
}

/** 生成入口选项。 */
export interface AiGenerationOptionsView {
  personal_configured: boolean;
  personal_model: string | null;
  platform_available: boolean;
  platform_remaining: number | null;
  default_source: AiGenerationSource | null;
  can_generate: boolean;
  max_days: number;
  max_extra_requirements: number;
  /** 服务端是否已启用坐标解析（未配置 key 时为 false，生成结果地点将没有坐标）。 */
  geocoding_enabled: boolean;
}

/** 生成任务视图。 */
export interface AiGenerationJob {
  id: string;
  plan_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  source: AiGenerationSource;
  /** 平台来源不向普通用户暴露模型名称，固定为 null；个人来源为本人配置的模型。 */
  model: string | null;
  draft_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** 提交生成任务入参。 */
export interface CreateAiGenerationInput {
  source: AiGenerationSource;
  mode?: 'create' | 'edit';
  base_version_id?: string;
  extra_requirements?: string;
  days?: number;
  /** 编辑范围：整份或按天；不传时为整份。 */
  scope?: TripEditScope;
  client_mutation_id: string;
}
