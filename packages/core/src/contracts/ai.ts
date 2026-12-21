/** 在线 AI / MCP 服务视图类型（与自托管服务端契约一致，不依赖 apps/web）。 */
import type {
  AiGenerationSource,
  AiProtocol,
  PlatformPromptPlan,
} from '../ai/index.js';

export type { AiGenerationSource, AiProtocol, PlatformPromptPlan };

/** 最近一次连接测试结果。 */
export interface AiTestStatus {
  ok: boolean | null;
  code: string | null;
  tested_at: string | null;
}

/** 用户个人 AI 配置视图（Key 只写不读）。 */
export type AiReasoningEffort = 'provider_default' | 'none' | 'low' | 'medium' | 'high';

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

export interface UserAiConfigView extends AiGenerationParams {
  configured: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  last_test: AiTestStatus;
}

/** 保存/测试个人 AI 配置的输入。 */
export interface AiConfigInput extends AiGenerationConfigInput {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 拉取可用模型列表的输入。 */
export interface AiModelsInput {
  protocol: AiProtocol;
  base_url: string;
  api_key?: string;
}

/** 模型下拉选项。 */
export interface AiModelOption {
  id: string;
  label?: string;
  protocol?: AiProtocol;
  /** 同一网关按协议拆分的推荐 Base URL（如 OpenCode 各协议入口）。 */
  base_url?: string;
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

/** 平台全局 AI 配置。 */
export interface PlatformAiConfigView extends AiGenerationParams {
  configured: boolean;
  enabled: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  daily_limit: number;
  max_concurrency: number;
  last_test: AiTestStatus;
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台配置写入。 */
export interface PlatformAiConfigInput extends AiConfigInput {
  enabled: boolean;
  daily_limit: number;
  max_concurrency: number;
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
  readonly_text: boolean;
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
  platform_model: string | null;
  platform_remaining: number | null;
  default_source: AiGenerationSource | null;
  can_generate: boolean;
  max_days: number;
  max_extra_requirements: number;
}

/** 生成任务视图。 */
export interface AiGenerationJob {
  id: string;
  plan_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  source: AiGenerationSource;
  model: string;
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
  client_mutation_id: string;
}
