/**
 * AI 凭据配置服务：个人配置、平台全局配置、连通测试与运行时凭据解析。
 *
 * Key 只写不读：响应只返回末四位提示；密文用 SECRET_KEY 派生密钥并绑定作用域，
 * 管理员读不到个人 Key，普通用户也读不到平台 Key。
 */
import {
  cleanApiKey,
  isAiProtocol,
  keyHintOf,
  normalizeAiGenerationParams,
  normalizeAiReasoningEffort,
  parseModel,
  parseProtocol,
} from '@tripatlas/core';
import type { AiProtocol } from '@tripatlas/core/ai';
import type { AiGenerationConfigInput, AiGenerationParams } from '@tripatlas/core/contracts/ai';

import type { Database } from '../../db/driver/types.js';
import { writeAudit } from '../../lib/audit.js';
import { runCore } from '../../lib/coreErrors.js';
import { decryptScopedSecret, encryptScopedSecret } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { AiModelOption, AiProviderClient, AiRuntimeConfig } from './providers.js';
import {
  AiRepository,
  type PlatformAiConfigRow,
  type UserAiConfigRow,
} from './repository.js';
import { normalizeBaseUrl } from './safeHttp.js';

/** 配置服务依赖。 */
export interface AiSettingsDeps {
  db: Database;
  ai: AiRepository;
  provider: AiProviderClient;
  secretKey: string;
  logger?: Logger;
}

/** 平台配置操作者。 */
export interface AiConfigActor {
  userId: string;
  platformRole: string;
  ip: string;
  userAgent: string | null;
  requestId: string | null;
}

/** 最近一次连通测试摘要。 */
export interface AiTestStatus {
  ok: boolean | null;
  code: string | null;
  tested_at: string | null;
}

/** 个人配置视图（不含密文与明文 Key）。 */
export interface UserAiConfigView extends AiGenerationParams {
  configured: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  last_test: AiTestStatus;
}

/** 平台配置视图（不含密文与明文 Key）。 */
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

/** 配置写入入参（`api_key` 缺省 = 保留已保存的 Key）。 */
export interface AiConfigWriteInput extends AiGenerationConfigInput {
  protocol: string;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 平台配置写入入参。 */
export interface PlatformAiConfigWriteInput extends AiConfigWriteInput {
  enabled: boolean;
  daily_limit: number;
  max_concurrency: number;
}

/** 查询可选模型的入参。 */
export interface AiModelListInput {
  protocol: string;
  base_url: string;
  api_key?: string;
}

/** 查询可选模型的结果。 */
export interface AiModelListView {
  models: AiModelOption[];
}

/** 连通测试结果（接口始终 200 返回，便于界面展示具体原因）。 */
export interface AiConnectionTestView {
  ok: boolean;
  code: string | null;
  message: string;
  latency_ms: number;
  tested_at: string;
}

/** 默认平台配额（未保存过全局配置时返回）。 */
export const DEFAULT_PLATFORM_DAILY_LIMIT = 10;
export const DEFAULT_PLATFORM_MAX_CONCURRENCY = 1;

export { isAiProtocol, parseModel, parseProtocol };

const DEFAULT_VIEW_GENERATION: AiGenerationParams = {
  reasoning_effort: 'provider_default',
  max_tokens_mode: 'auto',
  max_tokens: null,
  timeout_mode: 'auto',
  timeout_seconds: null,
};

function generationOfRow(row: UserAiConfigRow | PlatformAiConfigRow | undefined): AiGenerationParams {
  if (!row) return DEFAULT_VIEW_GENERATION;
  const normalized = normalizeAiGenerationParams(null, {
    reasoning_effort: row.reasoning_effort as AiGenerationParams['reasoning_effort'],
    max_tokens_mode: row.max_tokens_mode as AiGenerationParams['max_tokens_mode'],
    max_tokens: row.max_tokens,
    timeout_mode: row.timeout_mode as AiGenerationParams['timeout_mode'],
    timeout_seconds: row.timeout_seconds,
  });
  return {
    ...normalized,
    reasoning_effort: normalizeAiReasoningEffort(normalized.reasoning_effort, {
      protocol: row.protocol,
      baseUrl: row.base_url,
      model: row.model,
    }),
  };
}

function normalizeGenerationInput(
  input: AiConfigWriteInput,
  existing: UserAiConfigRow | PlatformAiConfigRow | undefined,
): AiGenerationParams {
  return runCore(() =>
    normalizeAiGenerationParams(
      {
        reasoning_effort: input.reasoning_effort,
        max_tokens_mode: input.max_tokens_mode,
        max_tokens: input.max_tokens,
        timeout_mode: input.timeout_mode,
        timeout_seconds: input.timeout_seconds,
      },
      existing
        ? {
            reasoning_effort: existing.reasoning_effort as AiGenerationParams['reasoning_effort'],
            max_tokens_mode: existing.max_tokens_mode as AiGenerationParams['max_tokens_mode'],
            max_tokens: existing.max_tokens,
            timeout_mode: existing.timeout_mode as AiGenerationParams['timeout_mode'],
            timeout_seconds: existing.timeout_seconds,
          }
        : undefined,
    ),
  );
}

/** 测试状态视图。 */
function testStatus(row: UserAiConfigRow | PlatformAiConfigRow | undefined): AiTestStatus {
  if (!row || row.last_test_ok === null) return { ok: null, code: null, tested_at: null };
  return {
    ok: Number(row.last_test_ok) === 1,
    code: row.last_test_code ?? null,
    tested_at: row.last_tested_at ?? null,
  };
}

/** 行 → 个人视图。 */
function toUserView(row: UserAiConfigRow | undefined): UserAiConfigView {
  if (!row) {
    return {
      configured: false,
      protocol: null,
      base_url: '',
      model: '',
      has_key: false,
      key_hint: null,
      ...DEFAULT_VIEW_GENERATION,
      last_test: testStatus(undefined),
    };
  }
  return {
    configured: true,
    protocol: isAiProtocol(row.protocol) ? row.protocol : 'openai_chat',
    base_url: row.base_url,
    model: row.model,
    has_key: Boolean(row.api_key_ciphertext),
    key_hint: row.key_hint,
    ...generationOfRow(row),
    last_test: testStatus(row),
  };
}

/** 行 → 平台视图。 */
function toPlatformView(row: PlatformAiConfigRow | undefined): PlatformAiConfigView {
  if (!row) {
    return {
      configured: false,
      enabled: false,
      protocol: null,
      base_url: '',
      model: '',
      has_key: false,
      key_hint: null,
      ...DEFAULT_VIEW_GENERATION,
      daily_limit: DEFAULT_PLATFORM_DAILY_LIMIT,
      max_concurrency: DEFAULT_PLATFORM_MAX_CONCURRENCY,
      last_test: testStatus(undefined),
      updated_at: null,
      updated_by: null,
    };
  }
  return {
    configured: true,
    enabled: Number(row.enabled) === 1,
    protocol: isAiProtocol(row.protocol) ? row.protocol : 'openai_chat',
    base_url: row.base_url,
    model: row.model,
    has_key: Boolean(row.api_key_ciphertext),
    key_hint: row.key_hint,
    daily_limit: Number(row.daily_limit),
    max_concurrency: Number(row.max_concurrency),
    last_test: testStatus(row),
    ...generationOfRow(row),
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

/** 校验 AI 配置字段，返回规范化值。 */
function normalizeConfigInput(input: AiConfigWriteInput): {
  protocol: AiProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
} {
  return runCore(() => ({
    protocol: parseProtocol(input.protocol),
    baseUrl: normalizeBaseUrl(input.base_url),
    model: parseModel(input.model),
    apiKey: cleanApiKey(input.api_key),
  }));
}

/** 规范化模型列表查询入参。 */
function normalizeModelListInput(input: AiModelListInput): { protocol: AiProtocol; baseUrl: string; apiKey?: string } {
  return runCore(() => ({
    protocol: parseProtocol(input.protocol),
    baseUrl: normalizeBaseUrl(input.base_url),
    apiKey: cleanApiKey(input.api_key),
  }));
}

/** 解析列表查询使用的 Key：优先使用表单临时 Key，否则解密已保存 Key。 */
function resolveModelListKey(apiKey: string | undefined, savedCiphertext: string | null, secretKey: string, scope: string): string {
  if (apiKey) return apiKey;
  if (!savedCiphertext) {
    throw new AppError(400, 'AI_KEY_MISSING', { field: 'api_key' }, '请先填写 API Key');
  }
  const decrypted = decryptScopedSecret(savedCiphertext, secretKey, scope);
  if (!decrypted) {
    throw new AppError(409, 'AI_KEY_UNREADABLE', { field: 'api_key' }, '已保存的 API Key 无法解密，请重新填写');
  }
  return decrypted;
}

/* ── 个人配置 ───────────────────────────────────────────── */

/** 读取当前用户的个人 AI 配置。 */
export async function getUserConfigView(deps: AiSettingsDeps, userId: string): Promise<UserAiConfigView> {
  return toUserView(await deps.ai.getUserConfig(userId));
}

/** 保存个人配置；未填 Key 时保留旧 Key。 */
export async function saveUserConfig(
  deps: AiSettingsDeps,
  userId: string,
  input: AiConfigWriteInput,
): Promise<UserAiConfigView> {
  const normalized = normalizeConfigInput(input);
  const existing = await deps.ai.getUserConfig(userId);
  const generation = normalizeGenerationInput(input, existing);
  generation.reasoning_effort = normalizeAiReasoningEffort(generation.reasoning_effort, {
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
  });
  const now = nowIso();
  let ciphertext: string;
  let keyHint: string;
  if (normalized.apiKey) {
    ciphertext = encryptScopedSecret(normalized.apiKey, deps.secretKey, `user_ai:${userId}`);
    keyHint = keyHintOf(normalized.apiKey);
  } else if (existing) {
    ciphertext = existing.api_key_ciphertext;
    keyHint = existing.key_hint;
  } else {
    throw new AppError(400, 'AI_KEY_MISSING', { field: 'api_key' }, '首次配置必须填写 API Key');
  }
  await deps.ai.upsertUserConfig({
    userId,
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
    reasoningEffort: generation.reasoning_effort,
    maxTokensMode: generation.max_tokens_mode,
    maxTokens: generation.max_tokens,
    timeoutMode: generation.timeout_mode,
    timeoutSeconds: generation.timeout_seconds,
    apiKeyCiphertext: ciphertext,
    keyHint,
    createdAt: existing?.created_at ?? now,
    updatedAt: now,
  });
  return getUserConfigView(deps, userId);
}

/** 删除个人配置。 */
export async function deleteUserConfig(deps: AiSettingsDeps, userId: string): Promise<void> {
  await deps.ai.deleteUserConfig(userId);
}

/** 测试个人配置（可测未保存的表单；未填 Key 用已保存 Key）。 */
export async function testUserConfig(
  deps: AiSettingsDeps,
  userId: string,
  input: AiConfigWriteInput,
): Promise<AiConnectionTestView> {
  const normalized = normalizeConfigInput(input);
  const existing = await deps.ai.getUserConfig(userId);
  let apiKey = normalized.apiKey;
  const usingSavedKey = !apiKey;
  if (!apiKey && existing) {
    apiKey = decryptScopedSecret(existing.api_key_ciphertext, deps.secretKey, `user_ai:${userId}`) ?? undefined;
    if (!apiKey) {
      return {
        ok: false,
        code: 'AI_KEY_UNREADABLE',
        message: '已保存的 API Key 无法解密，请重新填写',
        latency_ms: 0,
        tested_at: nowIso(),
      };
    }
  }
  if (!apiKey) {
    return {
      ok: false,
      code: 'AI_KEY_MISSING',
      message: '请先填写 API Key',
      latency_ms: 0,
      tested_at: nowIso(),
    };
  }
  const runtime: AiRuntimeConfig = {
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
    apiKey,
  };
  const result = await deps.provider.testConnection(runtime);
  const testedAt = nowIso();
  const matchesSaved =
    existing &&
    usingSavedKey &&
    existing.protocol === normalized.protocol &&
    existing.base_url === normalized.baseUrl &&
    existing.model === normalized.model;
  if (matchesSaved) {
    await deps.ai.updateUserTest(userId, result.ok, result.code, testedAt);
  }
  return { ...result, tested_at: testedAt };
}

/** 读取个人凭据下可用的模型列表（未填 Key 时复用已保存 Key）。 */
export async function listUserModels(
  deps: AiSettingsDeps,
  userId: string,
  input: AiModelListInput,
): Promise<AiModelListView> {
  const normalized = normalizeModelListInput(input);
  const existing = await deps.ai.getUserConfig(userId);
  const apiKey = resolveModelListKey(
    normalized.apiKey,
    existing?.api_key_ciphertext ?? null,
    deps.secretKey,
    `user_ai:${userId}`,
  );
  const models = await deps.provider.listModels({
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    apiKey,
  });
  return { models };
}

/* ── 平台全局配置 ───────────────────────────────────────── */

/** 读取平台 AI 配置（超管）。 */
export async function getPlatformConfigView(deps: AiSettingsDeps): Promise<PlatformAiConfigView> {
  return toPlatformView(await deps.ai.getPlatformConfig());
}

/** 保存平台 AI 配置。 */
export async function savePlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  input: PlatformAiConfigWriteInput,
): Promise<PlatformAiConfigView> {
  const normalized = normalizeConfigInput(input);
  const existing = await deps.ai.getPlatformConfig();
  const generation = normalizeGenerationInput(input, existing);
  generation.reasoning_effort = normalizeAiReasoningEffort(generation.reasoning_effort, {
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
  });
  const now = nowIso();
  let ciphertext: string;
  let keyHint: string;
  if (normalized.apiKey) {
    ciphertext = encryptScopedSecret(normalized.apiKey, deps.secretKey, 'platform_ai');
    keyHint = keyHintOf(normalized.apiKey);
  } else if (existing) {
    ciphertext = existing.api_key_ciphertext;
    keyHint = existing.key_hint;
  } else {
    throw new AppError(400, 'AI_KEY_MISSING', { field: 'api_key' }, '首次配置必须填写 API Key');
  }
  await deps.ai.upsertPlatformConfig({
    enabled: input.enabled,
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
    reasoningEffort: generation.reasoning_effort,
    maxTokensMode: generation.max_tokens_mode,
    maxTokens: generation.max_tokens,
    timeoutMode: generation.timeout_mode,
    timeoutSeconds: generation.timeout_seconds,
    apiKeyCiphertext: ciphertext,
    keyHint,
    dailyLimit: input.daily_limit,
    maxConcurrency: input.max_concurrency,
    createdAt: existing?.created_at ?? now,
    updatedAt: now,
    updatedBy: actor.userId,
  });
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.ai_config.update',
    targetType: 'ai_config',
    targetId: 'global',
    result: 'success',
    beforeSnapshot: existing
      ? {
          enabled: Number(existing.enabled) === 1,
          protocol: existing.protocol,
          model: existing.model,
          base_url_host: safeHost(existing.base_url),
          daily_limit: Number(existing.daily_limit),
          max_concurrency: Number(existing.max_concurrency),
        }
      : null,
    afterSnapshot: {
      enabled: input.enabled,
      protocol: normalized.protocol,
      model: normalized.model,
      base_url_host: safeHost(normalized.baseUrl),
      daily_limit: input.daily_limit,
      max_concurrency: input.max_concurrency,
      key_changed: Boolean(normalized.apiKey),
    },
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  return getPlatformConfigView(deps);
}

/** 仅取主机名进审计摘要，避免把网关路径里的意外信息写进日志。 */
function safeHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

/** 清除平台 AI 配置（同时关闭平台生成）。 */
export async function deletePlatformConfig(deps: AiSettingsDeps, actor: AiConfigActor): Promise<void> {
  const existing = await deps.ai.getPlatformConfig();
  if (!existing) return;
  await deps.ai.deletePlatformConfig();
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.ai_config.delete',
    targetType: 'ai_config',
    targetId: 'global',
    result: 'success',
    beforeSnapshot: {
      enabled: Number(existing.enabled) === 1,
      protocol: existing.protocol,
      model: existing.model,
      base_url_host: safeHost(existing.base_url),
    },
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
}

/** 测试平台配置（可测未保存的表单；未填 Key 用已保存 Key）。 */
export async function testPlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  input: AiConfigWriteInput,
): Promise<AiConnectionTestView> {
  const normalized = normalizeConfigInput(input);
  const existing = await deps.ai.getPlatformConfig();
  let apiKey = normalized.apiKey;
  const usingSavedKey = !apiKey;
  if (!apiKey && existing) {
    apiKey = decryptScopedSecret(existing.api_key_ciphertext, deps.secretKey, 'platform_ai') ?? undefined;
    if (!apiKey) {
      return {
        ok: false,
        code: 'AI_KEY_UNREADABLE',
        message: '已保存的 API Key 无法解密，请重新填写',
        latency_ms: 0,
        tested_at: nowIso(),
      };
    }
  }
  if (!apiKey) {
    return {
      ok: false,
      code: 'AI_KEY_MISSING',
      message: '请先填写 API Key',
      latency_ms: 0,
      tested_at: nowIso(),
    };
  }
  const result = await deps.provider.testConnection({
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
    apiKey,
  });
  const testedAt = nowIso();
  const matchesSaved =
    existing &&
    usingSavedKey &&
    existing.protocol === normalized.protocol &&
    existing.base_url === normalized.baseUrl &&
    existing.model === normalized.model;
  if (matchesSaved) {
    await deps.ai.updatePlatformTest(result.ok, result.code, testedAt);
  }
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.ai_config.test',
    targetType: 'ai_config',
    targetId: 'global',
    result: 'success',
    afterSnapshot: { ok: result.ok, code: result.code, latency_ms: result.latency_ms, model: normalized.model },
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  return { ...result, tested_at: testedAt };
}

/** 读取平台凭据下可用的模型列表（未填 Key 时复用已保存 Key）。 */
export async function listPlatformModels(
  deps: AiSettingsDeps,
  input: AiModelListInput,
): Promise<AiModelListView> {
  const normalized = normalizeModelListInput(input);
  const existing = await deps.ai.getPlatformConfig();
  const apiKey = resolveModelListKey(
    normalized.apiKey,
    existing?.api_key_ciphertext ?? null,
    deps.secretKey,
    'platform_ai',
  );
  const models = await deps.provider.listModels({
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    apiKey,
  });
  return { models };
}

/* ── 运行时凭据解析（只在服务端内存使用） ─────────────── */

/** 解密个人 Key，供生成任务使用。 */
export async function loadUserRuntimeConfig(
  deps: Pick<AiSettingsDeps, 'ai' | 'secretKey'>,
  userId: string,
): Promise<AiRuntimeConfig> {
  const row = await deps.ai.getUserConfig(userId);
  if (!row) throw new AppError(409, 'AI_NOT_CONFIGURED', { source: 'personal' }, '尚未配置个人 AI 服务');
  const apiKey = decryptScopedSecret(row.api_key_ciphertext, deps.secretKey, `user_ai:${userId}`);
  if (!apiKey) throw new AppError(409, 'AI_KEY_UNREADABLE', {}, 'API Key 无法解密，请重新填写');
  return {
    protocol: isAiProtocol(row.protocol) ? row.protocol : runCore(() => parseProtocol(row.protocol)),
    baseUrl: row.base_url,
    model: row.model,
    apiKey,
    reasoningEffort: generationOfRow(row).reasoning_effort,
    maxTokensMode: generationOfRow(row).max_tokens_mode,
    maxTokens: generationOfRow(row).max_tokens,
    timeoutMode: generationOfRow(row).timeout_mode,
    timeoutSeconds: generationOfRow(row).timeout_seconds,
  };
}

/** 解密平台 Key；关闭或未配置时拒绝。 */
export async function loadPlatformRuntimeConfig(
  deps: Pick<AiSettingsDeps, 'ai' | 'secretKey'>,
): Promise<AiRuntimeConfig> {
  const row = await deps.ai.getPlatformConfig();
  if (!row || Number(row.enabled) !== 1) {
    throw new AppError(409, 'AI_NOT_CONFIGURED', { source: 'platform' }, '平台 AI 生成暂未开放');
  }
  const apiKey = decryptScopedSecret(row.api_key_ciphertext, deps.secretKey, 'platform_ai');
  if (!apiKey) throw new AppError(409, 'AI_KEY_UNREADABLE', {}, '平台 API Key 无法解密，请联系管理员重新配置');
  return {
    protocol: isAiProtocol(row.protocol) ? row.protocol : runCore(() => parseProtocol(row.protocol)),
    baseUrl: row.base_url,
    model: row.model,
    apiKey,
    reasoningEffort: generationOfRow(row).reasoning_effort,
    maxTokensMode: generationOfRow(row).max_tokens_mode,
    maxTokens: generationOfRow(row).max_tokens,
    timeoutMode: generationOfRow(row).timeout_mode,
    timeoutSeconds: generationOfRow(row).timeout_seconds,
  };
}
