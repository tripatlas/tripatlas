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
} from '@tripatlas/shared/ai';
import { ApiError, API_BASE_URL, getAuthToken, request } from './client';

/** 外部 AI 接入方式状态（与服务端 `AiChannels` 一致）。 */
export interface AiChannels {
  mcp: {
    enabled: boolean;
    endpoint: string;
    token_ready: boolean;
  };
  html: boolean;
  readonly_text: boolean;
}

/** 默认值：MCP 未开启，HTML 与只读文本可用。 */
const FALLBACK_CHANNELS: AiChannels = {
  mcp: { enabled: false, endpoint: '/api/mcp', token_ready: false },
  html: true,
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
    html: record['html'] !== false,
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
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台 MCP 配置写入。 */
export interface McpConfigInput {
  enabled: boolean;
  public_base_url: string | null;
  rate_limit_per_minute: number;
}

/**
 * 读取通道分级（进抽屉时调用一次）。
 *
 * @param planId 计划 id
 * @returns 通道分级；请求失败时回落到「只有文件 / 链接」档，绝不抛错打断抽屉
 */
export async function getAiChannels(planId: string): Promise<AiChannels> {
  try {
    const url = new URL(`/api/plans/${encodeURIComponent(planId)}/ai-channels`, API_BASE_URL);
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = getAuthToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url.toString(), { method: 'GET', headers });
    if (!response.ok) return { ...FALLBACK_CHANNELS };
    const text = await response.text();
    const parsed: unknown = text ? JSON.parse(text) : null;
    return normalizeChannels(parsed);
  } catch {
    // 分级只是锦上添花：拿不到就按「文件 / 链接」给材料，保证抽屉可用。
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
  // 与 `client.ts` 的 baseUrl 规则完全一致：`new URL(path, API_BASE_URL)`。
  const url = new URL(`/plan/${encodeURIComponent(planId)}/ai.txt`, API_BASE_URL);
  const headers: Record<string, string> = { Accept: 'text/plain' };
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(url.toString(), { method: 'GET', headers });
  } catch (error) {
    throw new ApiError(0, `网络不可用：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    throw new ApiError(response.status, `读取只读视图失败（HTTP ${response.status}）`);
  }
  return response.text();
}

/* ── 平台内 AI：配置 / 连通测试 / 生成任务 ─────────────────── */

export type { AiGenerationSource, AiProtocol, PlatformPromptPlan };

/** 最近一次连通测试。 */
export interface AiTestStatus {
  ok: boolean | null;
  code: string | null;
  tested_at: string | null;
}

/** 个人 AI 配置（Key 只返回末四位提示）。 */
export interface UserAiConfigView {
  configured: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  last_test: AiTestStatus;
}

/** 平台全局 AI 配置。 */
export interface PlatformAiConfigView {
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
export interface AiConfigInput {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 平台配置写入。 */
export interface PlatformAiConfigInput extends AiConfigInput {
  enabled: boolean;
  daily_limit: number;
  max_concurrency: number;
}

/** 从供应商读取可选模型的入参（`api_key` 省略 = 复用已保存 Key）。 */
export interface AiModelsInput {
  protocol: AiProtocol;
  base_url: string;
  api_key?: string;
}

/** 供应商模型选项（同一网关可按模型返回建议协议）。 */
export interface AiModelOption {
  id: string;
  label?: string;
  protocol?: AiProtocol;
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
  base_version_no?: number;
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
  testMyConfig: (body: AiConfigInput) =>
    request<AiConnectionTestView>('/api/me/ai-config/test', { method: 'POST', body }),
  listMyModels: (body: AiModelsInput) =>
    request<AiModelsView>('/api/me/ai-models', { method: 'POST', body }),

  adminGetConfig: () => request<PlatformAiConfigView>('/api/admin/ai-config'),
  adminSaveConfig: (body: PlatformAiConfigInput) =>
    request<PlatformAiConfigView>('/api/admin/ai-config', { method: 'PUT', body }),
  adminDeleteConfig: () => request<void>('/api/admin/ai-config', { method: 'DELETE' }),
  adminTestConfig: (body: AiConfigInput) =>
    request<AiConnectionTestView>('/api/admin/ai-config/test', { method: 'POST', body }),
  adminListModels: (body: AiModelsInput) =>
    request<AiModelsView>('/api/admin/ai-models', { method: 'POST', body }),

  getGenerationOptions: (planId: string) =>
    request<AiGenerationOptionsView>(`/api/plans/${encodeURIComponent(planId)}/ai-options`),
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
