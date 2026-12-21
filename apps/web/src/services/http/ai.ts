/**
 * 取材出口接口。
 * ---------------------------------------------------------------
 * 与服务端两个端点严格对齐：
 * - `GET /api/plans/:id/ai-channels` → 当前用户可见的接入方式状态（MCP / HTML / 只读文本）；
 * - `GET /plan/:id/ai.txt` → 机器可读纯文本（`text/plain`，**不在 `/api` 前缀下**）。
 *
 * 【为什么要单独 fetch】`ai.txt` 返回的是 `text/plain`，不是 JSON；
 * `client.ts` 的 `request` 固定按 JSON 解析响应体，直接复用会把纯文本解析成 `null`。
 * 因此这里**复用** `API_BASE_URL` 与 `getAuthToken` 的同一套 baseUrl / 鉴权逻辑，
 * 只把「解析方式」换成 `.text`，不新造任何 baseUrl 规则。
 */

import type {
  AiGenerationSource,
  AiProtocol,
  PlatformPromptPlan,
} from '@tripatlas/core/ai';
import { request, requestText } from './client';

/** 外部 AI 接入方式状态（与服务端 `AiChannels` 一致）。 */
export interface AiChannels {
  mcp: {
    enabled: boolean;
    endpoint: string;
    token_ready: boolean;
  };
  readonly_text: boolean;
}

/** 默认值：MCP 未开启，只读文本可用。 */
const FALLBACK_CHANNELS: AiChannels = {
  mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
  readonly_text: true,
};

/**
 * 把服务端返回的任意对象收敛成 `AiChannels`（缺字段一律给安全默认值）。
 */
function normalizeChannels(raw: unknown): AiChannels {
  if (raw === null || typeof raw !== 'object') return { ...FALLBACK_CHANNELS, mcp: { ...FALLBACK_CHANNELS.mcp } };
  const record = raw as Record<string, unknown>;
  const mcpRaw = record['mcp'] && typeof record['mcp'] === 'object'
    ? (record['mcp'] as Record<string, unknown>)
    : {};
  return {
    mcp: {
      enabled: mcpRaw['enabled'] === true,
      endpoint: typeof mcpRaw['endpoint'] === 'string' ? mcpRaw['endpoint'] : '/api/mcp',
      token_ready: mcpRaw['token_ready'] === true,
    },
    readonly_text: record['readonly_text'] !== false,
  };
}

/** 用户 MCP 访问状态（含可复制的个人令牌）。 */
export interface McpAccessView {
  enabled: boolean;
  endpoint: string;
  has_token: boolean;
  token: string | null;
  token_hint: string | null;
  created_at: string | null;
  last_used_at: string | null;
}

/** 平台 MCP 配置视图。 */
export interface McpConfigView {
  enabled: boolean;
  public_base_url: string | null;
  rate_limit_per_minute: number;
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

/**
 * 读取通道分级（进抽屉时调用一次）。
 *
 * @param planId 计划 id
 * @returns 通道分级；请求失败时回落到「只有文件 / 链接」档，绝不抛错打断抽屉
 */
export async function getAiChannels(planId: string): Promise<AiChannels> {
  try {
    const parsed = await request<unknown>(`/api/plans/${encodeURIComponent(planId)}/ai-channels`);
    return normalizeChannels(parsed);
  } catch {
    return { ...FALLBACK_CHANNELS };
  }
}

/**
 * 读取只读纯文本视图（`GET /plan/:id/ai.txt`，`text/plain`）。
 *
 * 【关键】**不要** `JSON.parse` —— 这是机器可读的纯文本，原样返回。
 *
 * @param planId 计划 id
 * @returns 纯文本全文
 * @throws {ApiError} 非 2xx 时抛出（UI 侧据此提示）
 */
export async function getAiTxt(planId: string): Promise<string> {
  return requestText(`/plan/${encodeURIComponent(planId)}/ai.txt`, 'text/plain');
}

/* ── 平台内 AI：配置 / 连通测试 / 生成任务 ─────────────────── */

export type { AiGenerationSource, AiProtocol, PlatformPromptPlan };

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

/** 最近一次连通测试。 */
export interface AiTestStatus {
  ok: boolean | null;
  code: string | null;
  tested_at: string | null;
}

/** 个人 AI 配置（Key 只返回末四位提示）。 */
export interface UserAiConfigView extends AiGenerationParams {
  configured: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  last_test: AiTestStatus;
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

/** 个人 / 通用配置写入。`api_key` 省略 = 保留旧 Key。 */
export interface AiConfigInput extends AiGenerationConfigInput {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 平台配置写入（兼容旧单配置入口）。 */
export interface PlatformAiConfigInput extends AiConfigInput {
  enabled: boolean;
  daily_limit: number;
  max_concurrency: number;
}

/** 多配置写入入参。 */
export interface AiConfigProfileInput extends AiConfigInput {
  name?: string;
}

export type PlatformAiConfigProfileInput = AiConfigProfileInput;

/** 个人 AI 配置项。 */
export interface AiConfigProfileView extends UserAiConfigView {
  id: string;
  name: string;
  enabled: boolean;
  created_at: string | null;
  updated_at: string | null;
}

/** 平台 AI 配置项。 */
export interface PlatformAiConfigProfileView extends AiConfigProfileView {
  updated_by: string | null;
}

/** 平台全局 AI 设置。 */
export interface PlatformAiSettingsView {
  daily_limit: number;
  max_concurrency: number;
  updated_at: string | null;
  updated_by: string | null;
}

export interface PlatformAiSettingsInput {
  daily_limit: number;
  max_concurrency: number;
}

/** 连通测试入参（`config_id` 复用该配置已保存的 Key）。 */
export interface AiConfigTestInput extends AiConfigInput {
  config_id?: string;
}

/** 从供应商读取可选模型的入参（`api_key` 省略 = 复用已保存 Key）。 */
export interface AiModelsInput {
  protocol: AiProtocol;
  base_url: string;
  api_key?: string;
  config_id?: string;
}

/** 供应商模型选项（同一网关可按模型返回建议协议与入口地址）。 */
export interface AiModelOption {
  id: string;
  label?: string;
  protocol?: AiProtocol;
  base_url?: string;
}

/** 模型列表响应。 */
export interface AiModelsView {
  models: AiModelOption[];
}

/** 连通测试结果。 */
export interface AiConnectionTestView {
  ok: boolean;
  code: string | null;
  message: string;
  latency_ms: number;
  tested_at: string;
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
}

/** 生成任务视图。 */
export interface AiGenerationJob {
  id: string;
  plan_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  source: AiGenerationSource;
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
  client_mutation_id: string;
}

/** 个人 AI 配置接口。 */
export const aiApi = {
  getMyConfig: () => request<UserAiConfigView>('/api/me/ai-config'),
  saveMyConfig: (body: AiConfigInput) =>
    request<UserAiConfigView>('/api/me/ai-config', { method: 'PUT', body }),
  deleteMyConfig: () => request<void>('/api/me/ai-config', { method: 'DELETE' }),
  getMyConfigs: () => request<AiConfigProfileView[]>('/api/me/ai-configs'),
  createMyConfig: (body: AiConfigProfileInput) =>
    request<AiConfigProfileView>('/api/me/ai-configs', { method: 'POST', body }),
  updateMyConfig: (id: string, body: AiConfigProfileInput) =>
    request<AiConfigProfileView>(`/api/me/ai-configs/${encodeURIComponent(id)}`, { method: 'PUT', body }),
  deleteMyConfigById: (id: string) =>
    request<void>(`/api/me/ai-configs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  enableMyConfig: (id: string) =>
    request<AiConfigProfileView>(`/api/me/ai-configs/${encodeURIComponent(id)}/enable`, { method: 'POST', body: {} }),
  disableMyConfig: (id: string) =>
    request<AiConfigProfileView>(`/api/me/ai-configs/${encodeURIComponent(id)}/disable`, { method: 'POST', body: {} }),
  testMyConfig: (body: AiConfigTestInput) =>
    request<AiConnectionTestView>('/api/me/ai-config/test', { method: 'POST', body }),
  listMyModels: (body: AiModelsInput) =>
    request<AiModelsView>('/api/me/ai-models', { method: 'POST', body }),

  adminGetConfig: () => request<PlatformAiConfigView>('/api/admin/ai-config'),
  adminSaveConfig: (body: PlatformAiConfigInput) =>
    request<PlatformAiConfigView>('/api/admin/ai-config', { method: 'PUT', body }),
  adminDeleteConfig: () => request<void>('/api/admin/ai-config', { method: 'DELETE' }),
  adminGetConfigs: () => request<PlatformAiConfigProfileView[]>('/api/admin/ai-configs'),
  adminCreateConfig: (body: PlatformAiConfigProfileInput) =>
    request<PlatformAiConfigProfileView>('/api/admin/ai-configs', { method: 'POST', body }),
  adminUpdateConfig: (id: string, body: PlatformAiConfigProfileInput) =>
    request<PlatformAiConfigProfileView>(`/api/admin/ai-configs/${encodeURIComponent(id)}`, { method: 'PUT', body }),
  adminDeleteConfigById: (id: string) =>
    request<void>(`/api/admin/ai-configs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminEnableConfig: (id: string) =>
    request<PlatformAiConfigProfileView>(`/api/admin/ai-configs/${encodeURIComponent(id)}/enable`, { method: 'POST', body: {} }),
  adminDisableConfig: (id: string) =>
    request<PlatformAiConfigProfileView>(`/api/admin/ai-configs/${encodeURIComponent(id)}/disable`, { method: 'POST', body: {} }),
  adminGetSettings: () => request<PlatformAiSettingsView>('/api/admin/ai-settings'),
  adminSaveSettings: (body: PlatformAiSettingsInput) =>
    request<PlatformAiSettingsView>('/api/admin/ai-settings', { method: 'PUT', body }),
  adminTestConfig: (body: AiConfigTestInput) =>
    request<AiConnectionTestView>('/api/admin/ai-config/test', { method: 'POST', body }),
  adminListModels: (body: AiModelsInput) =>
    request<AiModelsView>('/api/admin/ai-models', { method: 'POST', body }),

  getGenerationOptions: (planId: string) =>
    request<AiGenerationOptionsView>(`/api/plans/${encodeURIComponent(planId)}/ai-options`),
  getActiveGeneration: (planId: string) =>
    request<{ job: AiGenerationJob | null }>(`/api/plans/${encodeURIComponent(planId)}/ai-generations/active`).then(
      (r) => r.job,
    ),
  createGeneration: (planId: string, body: CreateAiGenerationInput) =>
    request<AiGenerationJob>(`/api/plans/${encodeURIComponent(planId)}/ai-generations`, {
      method: 'POST',
      body,
    }),
  getGeneration: (jobId: string) =>
    request<AiGenerationJob>(`/api/ai-generations/${encodeURIComponent(jobId)}`),
  cancelGeneration: (jobId: string) =>
    request<AiGenerationJob>(`/api/ai-generations/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      body: {},
    }),

  getMcpAccess: () => request<McpAccessView>('/api/me/mcp-access'),
  rotateMcpToken: () =>
    request<McpAccessView>('/api/me/mcp-token', { method: 'POST', body: {} }),
  revokeMcpToken: () =>
    request<McpAccessView>('/api/me/mcp-token', { method: 'DELETE' }),

  adminGetMcpConfig: () => request<McpConfigView>('/api/admin/mcp-config'),
  adminSaveMcpConfig: (body: McpConfigInput) =>
    request<McpConfigView>('/api/admin/mcp-config', { method: 'PUT', body }),
};
