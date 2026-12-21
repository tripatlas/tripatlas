/**
 * AI 凭据配置服务：个人配置、平台配置、全局配额、连通测试与运行时凭据解析。
 *
 * Key 只写不读：响应只返回末四位提示；密文用 SECRET_KEY 派生密钥并绑定作用域
 * （个人 `user_ai:<userId>:<configId>`，平台 `platform_ai:<configId>`），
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
import { newId, nowIso } from '../../lib/ids.js';
import type { Logger } from '../../logger.js';
import type { AiModelOption, AiProviderClient, AiRuntimeConfig } from './providers.js';
import {
  AiRepository,
  type AiConfigProfileFields,
  type PlatformAiConfigRow,
  type PlatformAiSettingsRow,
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

/** 个人配置项视图。 */
export interface AiConfigProfileView extends UserAiConfigView {
  id: string;
  name: string;
  enabled: boolean;
  created_at: string | null;
  updated_at: string | null;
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

/** 平台配置项视图。 */
export interface PlatformAiConfigProfileView extends AiConfigProfileView {
  updated_by: string | null;
}

/** 平台全局 AI 配额视图。 */
export interface PlatformAiSettingsView {
  daily_limit: number;
  max_concurrency: number;
  updated_at: string | null;
  updated_by: string | null;
}

/** 平台全局 AI 配额写入入参。 */
export interface PlatformAiSettingsInput {
  daily_limit: number;
  max_concurrency: number;
}

/** 配置写入入参（`api_key` 缺省 = 保留已保存的 Key）。 */
export interface AiConfigWriteInput extends AiGenerationConfigInput {
  protocol: string;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 配置项写入入参。 */
export interface AiConfigProfileWriteInput extends AiConfigWriteInput {
  name?: string;
}

/** 兼容旧单配置入口的平台写入入参。 */
export interface PlatformAiConfigWriteInput extends AiConfigWriteInput {
  enabled: boolean;
  daily_limit: number;
  max_concurrency: number;
}

/** 连通测试入参（可指定已保存配置复用其 Key）。 */
export interface AiConfigTestInput extends AiConfigWriteInput {
  config_id?: string;
}

/** 查询可选模型的入参。 */
export interface AiModelListInput {
  protocol: string;
  base_url: string;
  api_key?: string;
  config_id?: string;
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

/** 默认平台配额（未保存过全局设置时返回）。 */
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

/** 行 → 个人配置项视图。 */
function toUserProfileView(row: UserAiConfigRow): AiConfigProfileView {
  return {
    ...toUserView(row),
    id: row.id,
    name: row.name,
    enabled: Number(row.enabled) === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** 行 + 全局配额 → 平台视图。 */
function toPlatformView(
  row: PlatformAiConfigRow | undefined,
  settings: PlatformAiSettingsInput = {
    daily_limit: DEFAULT_PLATFORM_DAILY_LIMIT,
    max_concurrency: DEFAULT_PLATFORM_MAX_CONCURRENCY,
  },
): PlatformAiConfigView {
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
      daily_limit: settings.daily_limit,
      max_concurrency: settings.max_concurrency,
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
    daily_limit: settings.daily_limit,
    max_concurrency: settings.max_concurrency,
    last_test: testStatus(row),
    ...generationOfRow(row),
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

/** 行 → 平台配置项视图。 */
function toPlatformProfileView(row: PlatformAiConfigRow): PlatformAiConfigProfileView {
  return {
    configured: true,
    enabled: Number(row.enabled) === 1,
    protocol: isAiProtocol(row.protocol) ? row.protocol : 'openai_chat',
    base_url: row.base_url,
    model: row.model,
    has_key: Boolean(row.api_key_ciphertext),
    key_hint: row.key_hint,
    ...generationOfRow(row),
    last_test: testStatus(row),
    id: row.id,
    name: row.name,
    created_at: row.created_at,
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

/** 配置项名称：新建未填时使用“配置 N”，过长拒绝。 */
function normalizeProfileName(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (trimmed.length > 60) {
    throw AppError.validation({ name: '配置名称最多 60 个字符' }, '配置名称最多 60 个字符');
  }
  return trimmed;
}

function userKeyScope(userId: string, configId: string): string {
  return `user_ai:${userId}:${configId}`;
}

function platformKeyScope(configId: string): string {
  return `platform_ai:${configId}`;
}

function configNotFound(id: string): AppError {
  return new AppError(404, 'NOT_FOUND', { id, resource: 'ai_config' }, 'AI 配置不存在');
}

/** 组装配置行公共字段；未填 Key 时沿用旧密文。 */
function buildProfileFields(
  normalized: ReturnType<typeof normalizeConfigInput>,
  generation: AiGenerationParams,
  name: string,
  existing: UserAiConfigRow | PlatformAiConfigRow | undefined,
  scope: string,
  secretKey: string,
  now: string,
): AiConfigProfileFields {
  let apiKeyCiphertext: string;
  let keyHint: string;
  if (normalized.apiKey) {
    apiKeyCiphertext = encryptScopedSecret(normalized.apiKey, secretKey, scope);
    keyHint = keyHintOf(normalized.apiKey);
  } else if (existing) {
    apiKeyCiphertext = existing.api_key_ciphertext;
    keyHint = existing.key_hint;
  } else {
    throw new AppError(400, 'AI_KEY_MISSING', { field: 'api_key' }, '首次配置必须填写 API Key');
  }
  return {
    name,
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    model: normalized.model,
    reasoningEffort: generation.reasoning_effort,
    maxTokensMode: generation.max_tokens_mode,
    maxTokens: generation.max_tokens,
    timeoutMode: generation.timeout_mode,
    timeoutSeconds: generation.timeout_seconds,
    apiKeyCiphertext,
    keyHint,
    updatedAt: now,
  };
}

/** 覆盖推理强度以匹配新模型。 */
function alignReasoning(generation: AiGenerationParams, normalized: ReturnType<typeof normalizeConfigInput>): AiGenerationParams {
  return {
    ...generation,
    reasoning_effort: normalizeAiReasoningEffort(generation.reasoning_effort, {
      protocol: normalized.protocol,
      baseUrl: normalized.baseUrl,
      model: normalized.model,
    }),
  };
}

/* ── 个人配置项 ─────────────────────────────────────────── */

export async function listUserConfigs(deps: AiSettingsDeps, userId: string): Promise<AiConfigProfileView[]> {
  const rows = await deps.ai.listUserConfigs(userId);
  return rows.map(toUserProfileView);
}

export async function createUserConfig(
  deps: AiSettingsDeps,
  userId: string,
  input: AiConfigProfileWriteInput,
): Promise<AiConfigProfileView> {
  const normalized = normalizeConfigInput(input);
  const existingRows = await deps.ai.listUserConfigs(userId);
  const generation = alignReasoning(normalizeGenerationInput(input, undefined), normalized);
  const now = nowIso();
  const id = newId('aiconf');
  const name = normalizeProfileName(input.name, `配置 ${existingRows.length + 1}`);
  const fields = buildProfileFields(normalized, generation, name, undefined, userKeyScope(userId, id), deps.secretKey, now);
  await deps.ai.createUserConfig({ ...fields, id, userId, createdAt: now });
  const row = await deps.ai.getUserConfigById(userId, id);
  if (!row) throw configNotFound(id);
  return toUserProfileView(row);
}

export async function updateUserConfig(
  deps: AiSettingsDeps,
  userId: string,
  id: string,
  input: AiConfigProfileWriteInput,
): Promise<AiConfigProfileView> {
  const existing = await deps.ai.getUserConfigById(userId, id);
  if (!existing) throw configNotFound(id);
  const normalized = normalizeConfigInput(input);
  const generation = alignReasoning(normalizeGenerationInput(input, existing), normalized);
  const now = nowIso();
  const name = normalizeProfileName(input.name, existing.name);
  const fields = buildProfileFields(normalized, generation, name, existing, userKeyScope(userId, id), deps.secretKey, now);
  const ok = await deps.ai.updateUserConfig(userId, id, fields);
  if (!ok) throw configNotFound(id);
  const row = await deps.ai.getUserConfigById(userId, id);
  if (!row) throw configNotFound(id);
  return toUserProfileView(row);
}

export async function enableUserConfig(deps: AiSettingsDeps, userId: string, id: string): Promise<AiConfigProfileView> {
  const existing = await deps.ai.getUserConfigById(userId, id);
  if (!existing) throw configNotFound(id);
  await deps.db.transaction(async (tx) => {
    const ai = new AiRepository(tx as unknown as Database);
    await ai.clearEnabledUserConfigs(userId);
    const ok = await ai.setUserConfigEnabled(userId, id, true);
    if (!ok) throw configNotFound(id);
  });
  const row = await deps.ai.getUserConfigById(userId, id);
  if (!row) throw configNotFound(id);
  return toUserProfileView(row);
}

export async function disableUserConfig(deps: AiSettingsDeps, userId: string, id: string): Promise<AiConfigProfileView> {
  const existing = await deps.ai.getUserConfigById(userId, id);
  if (!existing) throw configNotFound(id);
  await deps.ai.setUserConfigEnabled(userId, id, false);
  const row = await deps.ai.getUserConfigById(userId, id);
  if (!row) throw configNotFound(id);
  return toUserProfileView(row);
}

export async function deleteUserConfigById(deps: AiSettingsDeps, userId: string, id: string): Promise<void> {
  const existing = await deps.ai.getUserConfigById(userId, id);
  if (!existing) throw configNotFound(id);
  const activeJobs = await deps.ai.countActiveJobsByConfig(id);
  if (activeJobs > 0) {
    throw new AppError(409, 'CONFLICT', { id, reason: 'config_in_use' }, '该配置仍有未完成的生成任务，暂时不能删除');
  }
  await deps.ai.deleteUserConfigById(userId, id);
}

/** 测试个人配置（可测未保存的表单；`config_id` 指定复用哪条配置的已保存 Key）。 */
export async function testUserConfig(
  deps: AiSettingsDeps,
  userId: string,
  input: AiConfigTestInput,
): Promise<AiConnectionTestView> {
  const normalized = normalizeConfigInput(input);
  const existing = input.config_id
    ? await deps.ai.getUserConfigById(userId, input.config_id)
    : await deps.ai.getUserConfig(userId);
  if (input.config_id && !existing) throw configNotFound(input.config_id);
  let apiKey = normalized.apiKey;
  const usingSavedKey = !apiKey;
  if (!apiKey && existing) {
    apiKey = decryptScopedSecret(existing.api_key_ciphertext, deps.secretKey, userKeyScope(userId, existing.id)) ?? undefined;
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
  if (matchesSaved && existing) {
    await deps.ai.updateUserTest(userId, existing.id, result.ok, result.code, testedAt);
  }
  return { ...result, tested_at: testedAt };
}

/** 读取个人凭据下可用的模型列表（未填 Key 时复用指定项或当前启用项的已保存 Key）。 */
export async function listUserModels(
  deps: AiSettingsDeps,
  userId: string,
  input: AiModelListInput,
): Promise<AiModelListView> {
  const normalized = normalizeModelListInput(input);
  const existing = input.config_id
    ? await deps.ai.getUserConfigById(userId, input.config_id)
    : await deps.ai.getUserConfig(userId);
  if (input.config_id && !existing) throw configNotFound(input.config_id);
  let apiKey = normalized.apiKey;
  if (!apiKey) {
    if (!existing) {
      throw new AppError(400, 'AI_KEY_MISSING', { field: 'api_key' }, '请先填写 API Key');
    }
    const decrypted = decryptScopedSecret(existing.api_key_ciphertext, deps.secretKey, userKeyScope(userId, existing.id));
    if (!decrypted) {
      throw new AppError(409, 'AI_KEY_UNREADABLE', { field: 'api_key' }, '已保存的 API Key 无法解密，请重新填写');
    }
    apiKey = decrypted;
  }
  const models = await deps.provider.listModels({
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    apiKey,
  });
  return { models };
}

/* ── 个人单配置兼容入口（指向当前启用项） ─────────────── */

export async function getUserConfigView(deps: AiSettingsDeps, userId: string): Promise<UserAiConfigView> {
  return toUserView(await deps.ai.getUserConfig(userId));
}

export async function saveUserConfig(
  deps: AiSettingsDeps,
  userId: string,
  input: AiConfigWriteInput,
): Promise<UserAiConfigView> {
  const active = await deps.ai.getUserConfig(userId);
  if (active) {
    await updateUserConfig(deps, userId, active.id, input);
  } else {
    const created = await createUserConfig(deps, userId, input);
    await enableUserConfig(deps, userId, created.id);
  }
  return getUserConfigView(deps, userId);
}

export async function deleteUserConfig(deps: AiSettingsDeps, userId: string): Promise<void> {
  const active = await deps.ai.getUserConfig(userId);
  if (active) await deleteUserConfigById(deps, userId, active.id);
}

/* ── 平台全局配额设置 ───────────────────────────────────── */

export async function getPlatformSettingsView(deps: AiSettingsDeps): Promise<PlatformAiSettingsView> {
  const row = await deps.ai.getPlatformSettings();
  return {
    daily_limit: row ? Number(row.daily_limit) : DEFAULT_PLATFORM_DAILY_LIMIT,
    max_concurrency: row ? Number(row.max_concurrency) : DEFAULT_PLATFORM_MAX_CONCURRENCY,
    updated_at: row?.updated_at ?? null,
    updated_by: row?.updated_by ?? null,
  };
}

function settingsInputOf(row: PlatformAiSettingsRow | undefined): PlatformAiSettingsInput {
  return {
    daily_limit: row ? Number(row.daily_limit) : DEFAULT_PLATFORM_DAILY_LIMIT,
    max_concurrency: row ? Number(row.max_concurrency) : DEFAULT_PLATFORM_MAX_CONCURRENCY,
  };
}

export async function savePlatformSettings(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  input: PlatformAiSettingsInput,
): Promise<PlatformAiSettingsView> {
  if (!Number.isInteger(input.daily_limit) || input.daily_limit < 1 || input.daily_limit > 100) {
    throw AppError.validation({ daily_limit: '每日次数需为 1–100 的整数' }, '每日次数需为 1–100 的整数');
  }
  if (!Number.isInteger(input.max_concurrency) || input.max_concurrency < 1 || input.max_concurrency > 5) {
    throw AppError.validation({ max_concurrency: '并发上限需为 1–5 的整数' }, '并发上限需为 1–5 的整数');
  }
  const before = settingsInputOf(await deps.ai.getPlatformSettings());
  const now = nowIso();
  await deps.ai.upsertPlatformSettings({
    dailyLimit: input.daily_limit,
    maxConcurrency: input.max_concurrency,
    updatedAt: now,
    updatedBy: actor.userId,
  });
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action: 'platform.ai_settings.update',
    targetType: 'system',
    targetId: 'ai_settings',
    result: 'success',
    beforeSnapshot: before,
    afterSnapshot: { daily_limit: input.daily_limit, max_concurrency: input.max_concurrency },
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
  return getPlatformSettingsView(deps);
}

/* ── 平台配置项 ─────────────────────────────────────────── */

/** 仅取主机名进审计摘要，避免把网关路径里的意外信息写进日志。 */
function safeHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

function profileAudit(row: PlatformAiConfigRow, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    enabled: Number(row.enabled) === 1,
    protocol: row.protocol,
    model: row.model,
    base_url_host: safeHost(row.base_url),
    ...extra,
  };
}

async function auditPlatformProfile(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  action: string,
  targetId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Promise<void> {
  await writeAudit(deps.db, {
    actorUserId: actor.userId,
    actorRole: actor.platformRole,
    action,
    targetType: 'ai_config',
    targetId,
    result: 'success',
    beforeSnapshot: before,
    afterSnapshot: after,
    ip: actor.ip,
    userAgent: actor.userAgent,
    requestId: actor.requestId,
  });
}

export async function listPlatformConfigs(deps: AiSettingsDeps): Promise<PlatformAiConfigProfileView[]> {
  const rows = await deps.ai.listPlatformConfigs();
  return rows.map(toPlatformProfileView);
}

export async function getPlatformConfigByIdView(deps: AiSettingsDeps, id: string): Promise<PlatformAiConfigProfileView> {
  const row = await deps.ai.getPlatformConfigById(id);
  if (!row) throw configNotFound(id);
  return toPlatformProfileView(row);
}

export async function createPlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  input: AiConfigProfileWriteInput,
): Promise<PlatformAiConfigProfileView> {
  const normalized = normalizeConfigInput(input);
  const existingRows = await deps.ai.listPlatformConfigs();
  const generation = alignReasoning(normalizeGenerationInput(input, undefined), normalized);
  const now = nowIso();
  const id = newId('aiconf');
  const name = normalizeProfileName(input.name, `配置 ${existingRows.length + 1}`);
  const fields = buildProfileFields(normalized, generation, name, undefined, platformKeyScope(id), deps.secretKey, now);
  await deps.ai.createPlatformConfig({ ...fields, id, createdAt: now, updatedBy: actor.userId });
  const row = await deps.ai.getPlatformConfigById(id);
  if (!row) throw configNotFound(id);
  await auditPlatformProfile(deps, actor, 'platform.ai_config.create', id, null, profileAudit(row, { key_changed: true }));
  return toPlatformProfileView(row);
}

export async function updatePlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  id: string,
  input: AiConfigProfileWriteInput,
): Promise<PlatformAiConfigProfileView> {
  const existing = await deps.ai.getPlatformConfigById(id);
  if (!existing) throw configNotFound(id);
  const normalized = normalizeConfigInput(input);
  const generation = alignReasoning(normalizeGenerationInput(input, existing), normalized);
  const now = nowIso();
  const name = normalizeProfileName(input.name, existing.name);
  const fields = buildProfileFields(normalized, generation, name, existing, platformKeyScope(id), deps.secretKey, now);
  const ok = await deps.ai.updatePlatformConfig(id, fields, actor.userId);
  if (!ok) throw configNotFound(id);
  const row = await deps.ai.getPlatformConfigById(id);
  if (!row) throw configNotFound(id);
  await auditPlatformProfile(
    deps,
    actor,
    'platform.ai_config.update',
    id,
    profileAudit(existing),
    profileAudit(row, { key_changed: Boolean(normalized.apiKey) }),
  );
  return toPlatformProfileView(row);
}

export async function enablePlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  id: string,
): Promise<PlatformAiConfigProfileView> {
  const previous = await deps.ai.getPlatformConfig();
  const existing = await deps.ai.getPlatformConfigById(id);
  if (!existing) throw configNotFound(id);
  await deps.db.transaction(async (tx) => {
    const ai = new AiRepository(tx as unknown as Database);
    await ai.clearEnabledPlatformConfigs();
    const ok = await ai.setPlatformConfigEnabled(id, true);
    if (!ok) throw configNotFound(id);
  });
  const row = await deps.ai.getPlatformConfigById(id);
  if (!row) throw configNotFound(id);
  await auditPlatformProfile(
    deps,
    actor,
    'platform.ai_config.enable',
    id,
    previous && previous.id !== id ? profileAudit(previous) : profileAudit(existing),
    profileAudit(row, previous && previous.id !== id ? { disabled_id: previous.id } : undefined),
  );
  return toPlatformProfileView(row);
}

export async function disablePlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  id: string,
): Promise<PlatformAiConfigProfileView> {
  const existing = await deps.ai.getPlatformConfigById(id);
  if (!existing) throw configNotFound(id);
  await deps.ai.setPlatformConfigEnabled(id, false);
  const row = await deps.ai.getPlatformConfigById(id);
  if (!row) throw configNotFound(id);
  await auditPlatformProfile(deps, actor, 'platform.ai_config.disable', id, profileAudit(existing), profileAudit(row));
  return toPlatformProfileView(row);
}

export async function deletePlatformConfigById(deps: AiSettingsDeps, actor: AiConfigActor, id: string): Promise<void> {
  const existing = await deps.ai.getPlatformConfigById(id);
  if (!existing) throw configNotFound(id);
  const activeJobs = await deps.ai.countActiveJobsByConfig(id);
  if (activeJobs > 0) {
    throw new AppError(409, 'CONFLICT', { id, reason: 'config_in_use' }, '该配置仍有未完成的生成任务，暂时不能删除');
  }
  await deps.ai.deletePlatformConfigById(id);
  await auditPlatformProfile(deps, actor, 'platform.ai_config.delete', id, profileAudit(existing), null);
}

/** 测试平台配置（可测未保存表单；`config_id` 指定复用哪条配置的已保存 Key）。 */
export async function testPlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  input: AiConfigTestInput,
): Promise<AiConnectionTestView> {
  const normalized = normalizeConfigInput(input);
  const existing = input.config_id
    ? await deps.ai.getPlatformConfigById(input.config_id)
    : await deps.ai.getPlatformConfig();
  if (input.config_id && !existing) throw configNotFound(input.config_id);
  let apiKey = normalized.apiKey;
  const usingSavedKey = !apiKey;
  if (!apiKey && existing) {
    apiKey = decryptScopedSecret(existing.api_key_ciphertext, deps.secretKey, platformKeyScope(existing.id)) ?? undefined;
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
  if (matchesSaved && existing) {
    await deps.ai.updatePlatformTest(existing.id, result.ok, result.code, testedAt);
  }
  await auditPlatformProfile(
    deps,
    actor,
    'platform.ai_config.test',
    existing?.id ?? 'unsaved',
    null,
    { ok: result.ok, code: result.code, latency_ms: result.latency_ms, model: normalized.model, config_id: existing?.id ?? null },
  );
  return { ...result, tested_at: testedAt };
}

/** 读取平台凭据下可用的模型列表（未填 Key 时复用指定项或当前启用项的已保存 Key）。 */
export async function listPlatformModels(
  deps: AiSettingsDeps,
  input: AiModelListInput,
): Promise<AiModelListView> {
  const normalized = normalizeModelListInput(input);
  const existing = input.config_id
    ? await deps.ai.getPlatformConfigById(input.config_id)
    : await deps.ai.getPlatformConfig();
  if (input.config_id && !existing) throw configNotFound(input.config_id);
  let apiKey = normalized.apiKey;
  if (!apiKey) {
    if (!existing) {
      throw new AppError(400, 'AI_KEY_MISSING', { field: 'api_key' }, '请先填写 API Key');
    }
    const decrypted = decryptScopedSecret(existing.api_key_ciphertext, deps.secretKey, platformKeyScope(existing.id));
    if (!decrypted) {
      throw new AppError(409, 'AI_KEY_UNREADABLE', { field: 'api_key' }, '已保存的 API Key 无法解密，请重新填写');
    }
    apiKey = decrypted;
  }
  const models = await deps.provider.listModels({
    protocol: normalized.protocol,
    baseUrl: normalized.baseUrl,
    apiKey,
  });
  return { models };
}

/* ── 平台单配置兼容入口（指向当前启用项） ─────────────── */

export async function getPlatformConfigView(deps: AiSettingsDeps): Promise<PlatformAiConfigView> {
  const [row, settings] = await Promise.all([deps.ai.getPlatformConfig(), deps.ai.getPlatformSettings()]);
  return toPlatformView(row, settingsInputOf(settings));
}

export async function savePlatformConfig(
  deps: AiSettingsDeps,
  actor: AiConfigActor,
  input: PlatformAiConfigWriteInput,
): Promise<PlatformAiConfigView> {
  await savePlatformSettings(deps, actor, {
    daily_limit: input.daily_limit,
    max_concurrency: input.max_concurrency,
  });
  const active = await deps.ai.getPlatformConfig();
  if (active) {
    await updatePlatformConfig(deps, actor, active.id, input);
    if (input.enabled) await enablePlatformConfig(deps, actor, active.id);
    else await disablePlatformConfig(deps, actor, active.id);
  } else {
    const created = await createPlatformConfig(deps, actor, input);
    if (input.enabled) await enablePlatformConfig(deps, actor, created.id);
  }
  return getPlatformConfigView(deps);
}

export async function deletePlatformConfig(deps: AiSettingsDeps, actor: AiConfigActor): Promise<void> {
  const active = await deps.ai.getPlatformConfig();
  if (active) await deletePlatformConfigById(deps, actor, active.id);
}

/* ── 运行时凭据解析（只在服务端内存使用） ─────────────── */

function rowToRuntime(row: UserAiConfigRow | PlatformAiConfigRow, apiKey: string): AiRuntimeConfig {
  const generation = generationOfRow(row);
  return {
    protocol: isAiProtocol(row.protocol) ? row.protocol : runCore(() => parseProtocol(row.protocol)),
    baseUrl: row.base_url,
    model: row.model,
    apiKey,
    reasoningEffort: generation.reasoning_effort,
    maxTokensMode: generation.max_tokens_mode,
    maxTokens: generation.max_tokens,
    timeoutMode: generation.timeout_mode,
    timeoutSeconds: generation.timeout_seconds,
  };
}

/** 解密个人 Key，供生成任务使用；指定 `configId` 时按任务配置读取（不要求仍启用）。 */
export async function loadUserRuntimeConfig(
  deps: Pick<AiSettingsDeps, 'ai' | 'secretKey'>,
  userId: string,
  configId?: string,
): Promise<AiRuntimeConfig> {
  const row = configId
    ? await deps.ai.getUserConfigById(userId, configId)
    : await deps.ai.getUserConfig(userId);
  if (!row) {
    throw new AppError(409, 'AI_NOT_CONFIGURED', { source: 'personal' }, configId ? '任务对应的个人 AI 配置不存在或已删除' : '尚未启用个人 AI 配置');
  }
  const apiKey = decryptScopedSecret(row.api_key_ciphertext, deps.secretKey, userKeyScope(userId, row.id));
  if (!apiKey) throw new AppError(409, 'AI_KEY_UNREADABLE', {}, 'API Key 无法解密，请重新填写');
  return rowToRuntime(row, apiKey);
}

/** 解密平台 Key；未指定 `configId` 时要求存在启用项。 */
export async function loadPlatformRuntimeConfig(
  deps: Pick<AiSettingsDeps, 'ai' | 'secretKey'>,
  configId?: string,
): Promise<AiRuntimeConfig> {
  const row = configId
    ? await deps.ai.getPlatformConfigById(configId)
    : await deps.ai.getPlatformConfig();
  if (!row) {
    throw new AppError(409, 'AI_NOT_CONFIGURED', { source: 'platform' }, configId ? '任务对应的平台 AI 配置不存在或已删除' : '平台 AI 生成暂未开放');
  }
  const apiKey = decryptScopedSecret(row.api_key_ciphertext, deps.secretKey, platformKeyScope(row.id));
  if (!apiKey) throw new AppError(409, 'AI_KEY_UNREADABLE', {}, '平台 API Key 无法解密，请联系管理员重新配置');
  return rowToRuntime(row, apiKey);
}
