import {
  AI_PROTOCOLS,
  type AiProtocol,
  type PlatformPromptPlan,
} from '@tripatlas/core/ai';
import {
  buildTripGenerationPrompt,
  buildTripPatchPrompt,
  mergeTripIssues,
  parseTripOutput,
  parseTripPatchOutput,
  prepareStoredTripWithGeometry,
  type Trip,
  type TripCoords,
  type TripEditScope,
  type TripIssue,
} from '../trip/index.js';

import { AppError } from '../errors.js';
import { cleanApiKey, parseModel, parseProtocol } from './aiRules.js';
import { normalizeAiGenerationParams, resolveAiGenerationLimits } from './aiLimits.js';
import type { AiGenerationParams } from '../contracts/ai.js';
import type {
  AiConfigInput,
  AiConfigRecord,
  AiConfigView,
  AiConnectionTestView,
  AiJobInput,
  AiJobRecord,
  AiJobResult,
  DraftRecord,
  Plan,
  TripData,
} from '../domain/types.js';
import type { AiTransport } from '../ports/ai.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { PlaceGeocoderPort } from '../ports/geocoder.js';
import type { SecretStore } from '../ports/platform.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import {
  AiProviderHttpError,
  callAiProvider,
  normalizeBaseUrl,
} from './aiProvider.js';
import { optionalTrimmed, planDaysFromDates, requireNonEmpty } from './validation.js';

export const AI_SECRET_KEY = 'ai.apiKey';
export const LOCAL_DEFAULT_CONFIG_ID = 'local_default';

const DEFAULT_RECORD_GENERATION = {
  reasoningEffort: 'provider_default' as const,
  maxTokensMode: 'auto' as const,
  maxTokens: null,
  timeoutMode: 'auto' as const,
  timeoutSeconds: null,
};

function recordParamsOf(config: AiConfigRecord): AiGenerationParams {
  return {
    reasoning_effort: config.reasoningEffort,
    max_tokens_mode: config.maxTokensMode,
    max_tokens: config.maxTokens,
    timeout_mode: config.timeoutMode,
    timeout_seconds: config.timeoutSeconds,
  };
}

function recordGenerationOf(params: AiGenerationParams) {
  return {
    reasoningEffort: params.reasoning_effort,
    maxTokensMode: params.max_tokens_mode,
    maxTokens: params.max_tokens,
    timeoutMode: params.timeout_mode,
    timeoutSeconds: params.timeout_seconds,
  };
}

export interface AiTestInput {
  configId?: string;
  protocol?: AiProtocol;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface AiService {
  getConfig(): Promise<AiConfigView>;
  saveConfig(input: AiConfigInput): Promise<AiConfigView>;
  removeConfig(): Promise<void>;
  listConfigs(): Promise<AiConfigView[]>;
  createConfig(input: AiConfigInput): Promise<AiConfigView>;
  updateConfig(id: string, input: AiConfigInput): Promise<AiConfigView>;
  deleteConfig(id: string): Promise<void>;
  enableConfig(id: string): Promise<AiConfigView>;
  disableConfig(id: string): Promise<AiConfigView>;
  testConnection(input?: AiTestInput): Promise<AiConnectionTestView>;
  generate(planId: string, input: AiJobInput): Promise<AiJobResult>;
  listJobs(planId: string): Promise<AiJobRecord[]>;
  getJob(jobId: string): Promise<AiJobRecord | undefined>;
}

function toPromptPlan(plan: Plan, days: number): PlatformPromptPlan {
  const preferences = Object.entries(plan.preferences ?? {}).flatMap(([key, value]) => {
    if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
    if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
    if (typeof value === 'boolean') return value ? [key] : [];
    if (value !== null && value !== undefined) return [`${key}:${String(value)}`];
    return [];
  });
  return {
    title: plan.title,
    origin: plan.origin,
    destinations: plan.destinations,
    date_from: plan.date_from ?? null,
    date_to: plan.date_to ?? null,
    days,
    travelers: plan.travelers,
    budget_min_yuan: plan.budget_min ?? null,
    budget_max_yuan: plan.budget_max ?? null,
    preferences,
    member_roles: plan.member_roles ?? [],
    accommodation_standard: plan.accommodation_standard ?? '',
    must_visit: [],
    avoid: [],
    special_needs: '',
    notes: plan.notes ?? '',
  };
}

function buildLocalGenerationPrompt(plan: PlatformPromptPlan, extraRequirements: string): string {
  return buildTripGenerationPrompt({
    plan: {
      ...plan,
      date_from: plan.date_from ?? undefined,
      date_to: plan.date_to ?? undefined,
      budget_min_yuan: plan.budget_min_yuan ?? null,
      budget_max_yuan: plan.budget_max_yuan ?? null,
    },
    extra_requirements: extraRequirements,
  });
}

function buildLocalEditPrompt(
  plan: PlatformPromptPlan,
  versionNo: number,
  currentTrip: Trip,
  extraRequirements: string,
  scope?: TripEditScope,
): string {
  return buildTripPatchPrompt({
    plan: {
      ...plan,
      date_from: plan.date_from ?? undefined,
      date_to: plan.date_to ?? undefined,
      budget_min_yuan: plan.budget_min_yuan ?? null,
      budget_max_yuan: plan.budget_max_yuan ?? null,
    },
    version_no: versionNo,
    current_trip: currentTrip,
    extra_requirements: extraRequirements,
    ...(scope !== undefined ? { scope } : {}),
  });
}

function toJobRecord(row: AiJobRecord): AiJobRecord {
  return { ...row };
}

export function createAiService(deps: {
  store: WorkspaceStore;
  clock: Clock;
  ids: IdGenerator;
  secrets: SecretStore;
  transport: AiTransport;
  defaultAi?: { protocol: AiProtocol; baseUrl: string; model: string; apiKey?: string };
  placeGeocoder?: PlaceGeocoderPort | null;
  geocodingMinConfidence?: number;
}): AiService {
  const { store, clock, ids, secrets, transport } = deps;

  const secretKeyOf = (id: string) => `${AI_SECRET_KEY}:${id}`;
  function validateConfigInput(input: AiConfigInput) {
    const protocol = parseProtocol(input.protocol);
    const baseUrl = normalizeBaseUrl(requireNonEmpty(input.baseUrl, '服务地址不能为空'));
    if (!/^https?:\/\//i.test(baseUrl)) throw new AppError('VALIDATION', '服务地址必须是 http:// 或 https:// 地址');
    const model = parseModel(input.model);
    return { protocol, baseUrl, model };
  }
  function generationInputOf(input: AiConfigInput) {
    return { reasoning_effort: input.reasoningEffort, max_tokens_mode: input.maxTokensMode, max_tokens: input.maxTokens,
      timeout_mode: input.timeoutMode, timeout_seconds: input.timeoutSeconds };
  }
  function generationOf(input: AiConfigInput, existing?: AiConfigRecord) {
    try {
      return recordGenerationOf(normalizeAiGenerationParams(generationInputOf(input), existing ? recordParamsOf(existing) : undefined));
    } catch (error) {
      throw new AppError('VALIDATION', error instanceof Error ? error.message : '生成参数无效');
    }
  }
  function cleanName(name: string | undefined, fallback: string): string {
    const value = (name ?? '').trim();
    if (!value) return fallback;
    if (value.length > 60) throw new AppError('VALIDATION', '配置名称不能超过 60 个字符');
    return value;
  }
  async function apiKeyOf(id: string): Promise<string> {
    return (await secrets.get(secretKeyOf(id)))?.trim() ?? '';
  }
  async function viewOf(config: AiConfigRecord): Promise<AiConfigView> {
    const key = await apiKeyOf(config.id);
    return { id: config.id, name: config.name, enabled: config.enabled, configured: key.length > 0,
      protocol: config.protocol, baseUrl: config.baseUrl, model: config.model,
      keyHint: key.length >= 4 ? `…${key.slice(-4)}` : key ? '…' : null, updatedAt: config.updatedAt,
      ...recordGenerationOf(normalizeAiGenerationParams(null, recordParamsOf(config))) };
  }
  function emptyView(): AiConfigView {
    return { id: '', name: '', enabled: false, configured: false, protocol: 'openai_chat', baseUrl: '', model: '',
      keyHint: null, updatedAt: null, ...DEFAULT_RECORD_GENERATION };
  }
  async function configOrThrow(id: string): Promise<AiConfigRecord> {
    const config = await store.ai.getConfigById(id);
    if (!config) throw new AppError('NOT_FOUND', 'AI 配置不存在');
    return config;
  }
  async function ensureDefaultConfig(): Promise<void> {
    const configs = await store.ai.listConfigs();
    if (configs.length === 0) {
      if (!deps.defaultAi) return;
      const now = clock.nowIso();
      const id = LOCAL_DEFAULT_CONFIG_ID;
      await store.ai.createConfig({ id, name: '默认配置', enabled: true, protocol: deps.defaultAi.protocol,
        baseUrl: normalizeBaseUrl(deps.defaultAi.baseUrl), model: deps.defaultAi.model,
        createdAt: now, updatedAt: now, ...DEFAULT_RECORD_GENERATION });
      if (deps.defaultAi.apiKey) await secrets.set(secretKeyOf(id), deps.defaultAi.apiKey);
      return;
    }
    const legacy = (await secrets.get(AI_SECRET_KEY))?.trim();
    if (!legacy) return;
    for (const config of configs) {
      if (await apiKeyOf(config.id)) continue;
      await secrets.set(secretKeyOf(config.id), legacy);
      await secrets.remove(AI_SECRET_KEY);
      break;
    }
  }
  async function buildConfigView(): Promise<AiConfigView> {
    await ensureDefaultConfig();
    const config = await store.ai.getConfig();
    return config ? viewOf(config) : emptyView();
  }
  async function listConfigs(): Promise<AiConfigView[]> {
    await ensureDefaultConfig();
    return Promise.all((await store.ai.listConfigs()).map(viewOf));
  }
  async function readConfigOrThrow(): Promise<{ config: AiConfigRecord; apiKey: string }> {
    await ensureDefaultConfig();
    const config = await store.ai.getConfig();
    if (!config) throw new AppError('VALIDATION', '请先启用一个 AI 配置');
    const apiKey = await apiKeyOf(config.id);
    if (!apiKey) throw new AppError('VALIDATION', 'AI 密钥缺失，请重新保存配置');
    return { config, apiKey };
  }
  return {
    getConfig: buildConfigView,
    listConfigs,
    async createConfig(input: AiConfigInput): Promise<AiConfigView> {
      await ensureDefaultConfig();
      const { protocol, baseUrl, model } = validateConfigInput(input);
      const apiKey = cleanApiKey(input.apiKey);
      if (!apiKey) throw new AppError('VALIDATION', '新配置必须填写 API Key');
      const existing = await store.ai.listConfigs();
      const now = clock.nowIso();
      const id = ids.newId();
      const record: AiConfigRecord = { id, name: cleanName(input.name, `配置 ${existing.length + 1}`), enabled: false,
        protocol, baseUrl, model, ...generationOf(input), createdAt: now, updatedAt: now };
      await store.ai.createConfig(record);
      await secrets.set(secretKeyOf(id), apiKey);
      return viewOf(record);
    },
    async updateConfig(id: string, input: AiConfigInput): Promise<AiConfigView> {
      await ensureDefaultConfig();
      const config = await configOrThrow(id);
      const { protocol, baseUrl, model } = validateConfigInput(input);
      const apiKey = cleanApiKey(input.apiKey);
      if (apiKey) await secrets.set(secretKeyOf(id), apiKey);
      const next: AiConfigRecord = { ...config, name: cleanName(input.name, config.name), protocol, baseUrl, model,
        ...generationOf(input, config), updatedAt: clock.nowIso() };
      await store.ai.updateConfig(next);
      return viewOf(next);
    },
    async deleteConfig(id: string): Promise<void> {
      await configOrThrow(id);
      await store.ai.deleteConfig(id);
      await secrets.remove(secretKeyOf(id));
    },
    async enableConfig(id: string): Promise<AiConfigView> {
      await configOrThrow(id);
      await store.transaction(async (tx) => { await tx.ai.clearEnabledConfigs(); await tx.ai.setConfigEnabled(id, true); });
      return viewOf(await configOrThrow(id));
    },
    async disableConfig(id: string): Promise<AiConfigView> {
      await configOrThrow(id);
      await store.ai.setConfigEnabled(id, false);
      return viewOf(await configOrThrow(id));
    },
    async saveConfig(input: AiConfigInput): Promise<AiConfigView> {
      await ensureDefaultConfig();
      const active = await store.ai.getConfig();
      if (active) return this.updateConfig(active.id, input);
      const created = await this.createConfig(input);
      return this.enableConfig(created.id);
    },
    async removeConfig(): Promise<void> {
      const active = await store.ai.getConfig();
      if (active) await this.deleteConfig(active.id);
    },
    async testConnection(input?: AiTestInput): Promise<AiConnectionTestView> {
      const startedAt = Date.now();
      try {
        const config = input?.configId ? await store.ai.getConfigById(input.configId) : await store.ai.getConfig();
        if (input?.protocol && !AI_PROTOCOLS.includes(input.protocol)) {
          return { ok: false, status: null, latencyMs: 0, detail: '不支持的 AI 协议' };
        }
        const protocol = input?.protocol ?? config?.protocol;
        const baseUrl = normalizeBaseUrl(input?.baseUrl ?? config?.baseUrl ?? '');
        const model = (input?.model ?? config?.model ?? '').trim();
        if (!protocol || !baseUrl || !model) {
          return { ok: false, status: null, latencyMs: 0, detail: '请先填写协议、服务地址与模型' };
        }
        const apiKey = (optionalTrimmed(input?.apiKey) ?? (config ? await apiKeyOf(config.id) : '') ?? '').trim();
        if (!apiKey) throw new AppError('VALIDATION', '请先填写 API Key');
        const result = await callAiProvider(
          transport,
          { protocol, baseUrl, model, apiKey },
          [{ role: 'user', content: 'Reply with the single word: ok' }],
          // 推理型免费模型会用掉一部分输出额度做内部推理，给足容量以拿到最终文本。
          { maxTokens: 1024, temperature: 0 },
        );
        return {
          ok: true,
          status: result.status,
          latencyMs: Date.now() - startedAt,
          detail: `连接成功，模型回复：${result.text.slice(0, 80) || '(空)'}`,
        };
      } catch (error) {
        const status = error instanceof AiProviderHttpError ? error.status : null;
        return {
          ok: false,
          status,
          latencyMs: Date.now() - startedAt,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async generate(planId: string, input: AiJobInput): Promise<AiJobResult> {
      const plan = await store.plans.findById(planId);
      if (!plan) throw new AppError('NOT_FOUND', '计划不存在');
      if (plan.deleted_at) throw new AppError('CONFLICT', '已删除的计划不能生成行程，请先恢复');
      const extra = (input.extraRequirements ?? '').trim();
      if (extra.length > 2000) throw new AppError('VALIDATION', '补充要求不能超过 2000 字');
      const mutationId = optionalTrimmed(input.clientMutationId);
      if (mutationId) {
        const existing = await store.ai.findJobByMutation(planId, mutationId);
        if (existing) {
          const draft = existing.job.draftId ? (await store.drafts.findById(existing.job.draftId)) ?? null : null;
          return { job: toJobRecord(existing.job), draft };
        }
      }
      const { config, apiKey } = await readConfigOrThrow();
      const mode = input.mode === 'edit' ? 'edit' : 'create';
      const active = await store.itinerary.findActive(planId);

      let promptPlan: PlatformPromptPlan;
      let prompt: string;
      let baseVersionId: string | null = null;
      let baseVersionNo = 0;
      let baseTrip: Trip | null = null;

      if (mode === 'edit') {
        const base =
          input.baseVersionId !== undefined
            ? await store.itinerary.findById(planId, input.baseVersionId)
            : active;
        if (!base) {
          if (input.baseVersionId !== undefined) throw new AppError('NOT_FOUND', '行程版本不存在');
          throw new AppError('VALIDATION', '当前计划没有可修改的行程版本');
        }
        baseVersionId = base.id;
        baseVersionNo = base.versionNo;
        baseTrip = base.trip;
        const days = base.trip.days.length;
        promptPlan = toPromptPlan(plan, days);
        prompt = buildLocalEditPrompt(promptPlan, baseVersionNo, base.trip, extra, input.scope);
      } else {
        const rangeDays = planDaysFromDates(plan.date_from, plan.date_to);
        const days = rangeDays ?? input.days ?? (active?.data.days.length ?? 0);
        if (!Number.isInteger(days) || days < 1 || days > 30) {
          throw new AppError('VALIDATION', '请填写出行日期（1–30 天）或指定生成天数（1–30）');
        }
        promptPlan = toPromptPlan(plan, days);
        prompt = buildLocalGenerationPrompt(promptPlan, extra);
        baseVersionId = active?.id ?? null;
        baseVersionNo = active?.versionNo ?? 0;
      }

      const now = clock.nowIso();
      const jobId = ids.newId();
      const job: AiJobRecord = {
        id: jobId,
        planId,
        configId: config.id,
        mode,
        status: 'running',
        model: config.model,
        draftId: null,
        errorCode: null,
        errorMessage: null,
        createdAt: now,
        finishedAt: null,
      };
      await store.ai.insertJob(
        job,
        { ...input, mode, baseVersionId: baseVersionId ?? undefined, extraRequirements: extra },
        mutationId,
      );

      try {
        const limits = resolveAiGenerationLimits(recordParamsOf(config), promptPlan.days, {
          protocol: config.protocol,
          baseUrl: config.baseUrl,
          model: config.model,
        });
        const response = await callAiProvider(
          transport,
          { ...config, apiKey },
          [{ role: 'user', content: prompt }],
          { maxTokens: limits.maxTokens, temperature: 0.3, reasoningEffort: limits.reasoningEffort },
        );
        if (response.truncated) {
          const failed: AiJobRecord = {
            ...job,
            status: 'failed',
            errorCode: 'AI_OUTPUT_INVALID',
            errorMessage: '模型输出达到长度上限被截断，请提高最大输出额度或降低思考强度后重试',
            finishedAt: clock.nowIso(),
          };
          await store.ai.updateJob(failed);
          return { job: failed, draft: null };
        }
        const planContext = {
          ...promptPlan,
          date_from: promptPlan.date_from ?? undefined,
          date_to: promptPlan.date_to ?? undefined,
          budget_min_yuan: promptPlan.budget_min_yuan ?? null,
          budget_max_yuan: promptPlan.budget_max_yuan ?? null,
        };
        const validation =
          mode === 'edit' && baseTrip
            ? parseTripPatchOutput(response.text, {
                plan: planContext,
                base_trip: baseTrip,
                ...(input.scope !== undefined ? { scope: input.scope } : {}),
              })
            : parseTripOutput(response.text, { plan: planContext, expectedDays: promptPlan.days });
        if (!validation.ok) {
          const failed: AiJobRecord = {
            ...job,
            status: 'failed',
            errorCode: 'AI_OUTPUT_INVALID',
            errorMessage: validation.message,
            finishedAt: clock.nowIso(),
          };
          await store.ai.updateJob(failed);
          return { job: failed, draft: null };
        }
        let validationIssues: TripIssue[] = mergeTripIssues(validation.issues);
        // AI 模型坐标按 source:'ai' 保留；生成阶段不自动调用高德，缺失坐标留待按需解析。
        let finalTrip = validation.trip;
        let finalView = validation.view as TripData;
        let originCoords: TripCoords | null = null;
        try {
          const prepared = await prepareStoredTripWithGeometry(validation.trip, plan, {
            geocoder: null,
            modelCoords: true,
            ...(deps.geocodingMinConfidence !== undefined
              ? { minConfidence: deps.geocodingMinConfidence }
              : {}),
          });
          finalTrip = prepared.trip;
          finalView = prepared.view;
          originCoords = prepared.origin_coords;
          validationIssues = mergeTripIssues(prepared.diagnostics.issues);
        } catch {
          // 几何解析失败不阻塞本地草稿生成，保持未定位状态。
        }
        const view = finalView;
        const draftId = ids.newId();
        const aiReply =
          'reply' in validation && typeof validation.reply === 'string' && validation.reply.trim()
            ? validation.reply.trim().slice(0, 2000)
            : null;
        const draft: DraftRecord = {
          id: draftId,
          planId,
          baseVersionId,
          baseVersionNo,
          trip: finalTrip,
          payload: view,
          ...(validationIssues.length > 0 ? { issues: validationIssues } : {}),
          // 草稿保留完整诊断（含坐标几何摘要由读取侧编译得出）。
          ...(aiReply ? { aiReply } : {}),
          sourceChannel: mode === 'edit' ? 'local_ai_edit' : 'local_ai_create',
          status: 'pending',
          createdAt: clock.nowIso(),
        };
        const succeeded: AiJobRecord = {
          ...job,
          status: 'succeeded',
          draftId,
          finishedAt: clock.nowIso(),
        };
        await store.transaction(async (tx) => {
          await tx.drafts.insert(draft);
          await tx.ai.updateJob(succeeded);
          if (originCoords) {
            const currentPlan = await tx.plans.findById(planId);
            const existing = currentPlan?.origin_coords;
            const same =
              existing &&
              existing.lat === originCoords.lat &&
              existing.lng === originCoords.lng &&
              (existing.precision ?? 'exact') === (originCoords.precision ?? 'exact');
            if (currentPlan && !same) {
              await tx.plans.update({ ...currentPlan, origin_coords: originCoords });
            }
          }
        });
        return { job: succeeded, draft };
      } catch (error) {
        const failed: AiJobRecord = {
          ...job,
          status: 'failed',
          errorCode: error instanceof AiProviderHttpError ? `AI_HTTP_${error.status}` : 'AI_REQUEST_FAILED',
          errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 500),
          finishedAt: clock.nowIso(),
        };
        await store.ai.updateJob(failed);
        return { job: failed, draft: null };
      }
    },

    async listJobs(planId: string): Promise<AiJobRecord[]> {
      return store.ai.listJobs(planId);
    },

    async getJob(jobId: string): Promise<AiJobRecord | undefined> {
      return store.ai.findJob(jobId);
    },
  };
}
