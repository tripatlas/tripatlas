import {
  AI_PROTOCOLS,
  parseGenerationOutput,
  type AiProtocol,
  type PlatformPromptPlan,
} from '@tripatlas/core/ai';
import { BUDGET_CATEGORIES, REMINDER_CATEGORIES } from '@tripatlas/core/constants';
import { CONTRACT_VERSION, RENDERER_VERSION } from '@tripatlas/core/contract';
import { normalizeTripCrs } from '@tripatlas/core/geo';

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
import type { SecretStore } from '../ports/platform.js';
import type { WorkspaceStore } from '../ports/workspace.js';
import {
  AiProviderHttpError,
  callAiProvider,
  normalizeBaseUrl,
} from './aiProvider.js';
import { optionalTrimmed, planDaysFromDates, requireNonEmpty } from './validation.js';

export const AI_SECRET_KEY = 'ai.apiKey';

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
  protocol?: AiProtocol;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface AiService {
  getConfig(): Promise<AiConfigView>;
  saveConfig(input: AiConfigInput): Promise<AiConfigView>;
  removeConfig(): Promise<void>;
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

function compactPlanSummary(plan: PlatformPromptPlan): string {
  const dates = plan.date_from && plan.date_to ? `${plan.date_from} 至 ${plan.date_to}` : '日期未定';
  const budget =
    plan.budget_min_yuan !== null || plan.budget_max_yuan !== null
      ? `${plan.budget_min_yuan ?? '未定'}–${plan.budget_max_yuan ?? '未定'} 元`
      : '未定';
  const lines = [
    `标题：${plan.title}`,
    `出发地：${plan.origin || '未定'}；目的地：${plan.destinations.join('、') || '未定'}`,
    `日期：${dates}；天数：${plan.days} 天；人数：${plan.travelers} 人`,
    `预算：${budget}`,
  ];
  if (plan.preferences.length > 0) lines.push(`偏好：${plan.preferences.join('、')}`);
  if (plan.accommodation_standard) lines.push(`住宿标准：${plan.accommodation_standard}`);
  if (plan.notes) lines.push(`备注：${plan.notes}`);
  return lines.join('\n');
}

/**
 * 本地直连模型提示词：携带计划摘要与当前契约的关键字段约束
 * （契约版本、提醒分类、预算 node_key 等），输出由共享 parseGenerationOutput 严格校验。
 */
function buildLocalGenerationPrompt(plan: PlatformPromptPlan, extraRequirements: string): string {
  const parts = [
    `请为下面的旅行计划生成完整的 ${plan.days} 天行程。只输出一个合法 JSON 对象 {"trip": {...TripData...}}，不要输出 Markdown、解释或思考过程。`,
    compactPlanSummary(plan),
  ];
  if (extraRequirements.trim()) parts.push(`补充要求：${extraRequirements.trim()}`);
  parts.push(
    `TripData 顶层字段必须齐全：contract_version="${CONTRACT_VERSION}"、renderer_version="${RENDERER_VERSION}"、title、` +
      `meta{travelers,origin,destinations,date_from,date_to,days,nights}、overview{kpis:[],route:[],decisions:[]}、stays、reminders、` +
      `days、places、place_infos:{}、ratings:{}、meals:{}、segments、transit_details:{}、budget_items。`,
    `days 必须恰好 ${plan.days} 项（day_no 从 1 到 ${plan.days} 连续不重复），每天 title 与 slots.morning/afternoon/evening 都非空；place_keys 只能引用 places 中已有的 key。`,
    `places 每项含 key、name、type（spot|hotel|air|city|road|food）；没有把握时省略 lat/lng/crs。`,
    `reminders 可输出 []；需要时 category 只能取：${REMINDER_CATEGORIES.join(' / ')}，并含 content。`,
    `segments 每项含唯一 id、day_no、mode（air|road|city|walk|within）、from_key、to_key；无需交通段时输出 []。`,
    `budget_items 可输出 []；需要时每项必须含唯一 id、day_no、category（${BUDGET_CATEGORIES.join('|')}）、item、low、high（非负整数元且 low<=high）、count_basis（per_person|per_group|per_item）与 node_key；` +
      `node_key 必须指向当天真实节点：d{day_no}-meal-breakfast|lunch|dinner、d{day_no}-slot-morning|afternoon|evening、d{day_no}-seg-{segment.id}、d{day_no}-spot-{place_key}，不确定时直接输出 []。`,
    '只包含行程字段，不包含账单、成员或结算字段；只输出一个合法 JSON 对象 {"trip": {...}}，不要 Markdown、解释或思考过程。',
  );
  return parts.join('\n');
}

function buildLocalEditPrompt(
  plan: PlatformPromptPlan,
  versionNo: number,
  currentTrip: Record<string, unknown>,
  extraRequirements: string,
): string {
  const requirement = extraRequirements.trim() || '在不改变结构的前提下优化行程安排';
  return [
    `请按修改要求更新下面的行程，只输出一个合法 JSON 对象 {"trip": {...TripData...}}，不要输出 Markdown、解释或思考过程。`,
    compactPlanSummary(plan),
    `当前版本：v${versionNo}`,
    `当前行程 JSON：${JSON.stringify(currentTrip)}`,
    `修改要求：${requirement}`,
    `要求：以当前行程为基准返回完整 TripData，保持 days 恰好 ${plan.days} 天；保留未要求修改的内容与地点 key；` +
      `新地点/交通变化必须同步更新 places 等引用；每个预算项保留或分配唯一 id，并保留指向当天真实节点的 node_key（不确定则移除该项）；` +
      `contract_version="${CONTRACT_VERSION}"、renderer_version="${RENDERER_VERSION}"；reminders 分类只能取 ${REMINDER_CATEGORIES.join(' / ')}；` +
      '只包含行程字段，不包含账单或成员字段；内容精简。',
  ].join('\n');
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
}): AiService {
  const { store, clock, ids, secrets, transport } = deps;

  async function requireApiKey(apiKey?: string): Promise<string> {
    const key = (apiKey ?? (await secrets.get(AI_SECRET_KEY)) ?? '').trim();
    if (!key) throw new AppError('VALIDATION', '尚未配置 AI 密钥');
    return key;
  }

  async function readConfigOrThrow(): Promise<{ config: AiConfigRecord; apiKey: string }> {
    const config = await store.ai.getConfig();
    if (!config) throw new AppError('VALIDATION', '请先配置 AI 服务地址、模型与密钥');
    const apiKey = (await secrets.get(AI_SECRET_KEY))?.trim() ?? '';
    if (!apiKey) throw new AppError('VALIDATION', 'AI 密钥缺失，请重新保存配置');
    return { config, apiKey };
  }

  async function ensureDefaultConfig(): Promise<void> {
    if (!deps.defaultAi) return;
    const existing = await store.ai.getConfig();
    const existingKey = await secrets.get(AI_SECRET_KEY);
    if (existing && existingKey) return;
    await store.ai.saveConfig({
      protocol: deps.defaultAi.protocol,
      baseUrl: normalizeBaseUrl(deps.defaultAi.baseUrl),
      model: deps.defaultAi.model,
      updatedAt: clock.nowIso(),
      ...DEFAULT_RECORD_GENERATION,
    });
    if (deps.defaultAi.apiKey && !existingKey) {
      await secrets.set(AI_SECRET_KEY, deps.defaultAi.apiKey);
    }
  }

  async function buildConfigView(): Promise<AiConfigView> {
    const config = await store.ai.getConfig();
    const key = (await secrets.get(AI_SECRET_KEY))?.trim() ?? '';
    if (!config) {
      return {
        configured: false,
        protocol: 'openai_chat',
        baseUrl: '',
        model: '',
        keyHint: null,
        updatedAt: null,
        ...DEFAULT_RECORD_GENERATION,
      };
    }
    return {
      configured: key.length > 0,
      protocol: config.protocol,
      baseUrl: config.baseUrl,
      model: config.model,
      keyHint: key.length >= 4 ? `…${key.slice(-4)}` : key ? '已配置' : null,
      updatedAt: config.updatedAt,
      ...recordGenerationOf(normalizeAiGenerationParams(null, recordParamsOf(config))),
    };
  }

  return {
    async getConfig(): Promise<AiConfigView> {
      await ensureDefaultConfig();
      return buildConfigView();
    },

    async saveConfig(input: AiConfigInput): Promise<AiConfigView> {
      const protocol = parseProtocol(input.protocol);
      const baseUrl = normalizeBaseUrl(requireNonEmpty(input.baseUrl, '服务地址不能为空'));
      if (!/^https?:\/\//i.test(baseUrl)) throw new AppError('VALIDATION', '服务地址必须以 http:// 或 https:// 开头');
      const model = parseModel(input.model);
      const existing = await store.ai.getConfig();
      let generation: ReturnType<typeof recordGenerationOf>;
      try {
        generation = recordGenerationOf(
          normalizeAiGenerationParams(
            {
              reasoning_effort: input.reasoningEffort,
              max_tokens_mode: input.maxTokensMode,
              max_tokens: input.maxTokens,
              timeout_mode: input.timeoutMode,
              timeout_seconds: input.timeoutSeconds,
            },
            existing ? recordParamsOf(existing) : undefined,
          ),
        );
      } catch (error) {
        throw new AppError('VALIDATION', error instanceof Error ? error.message : '生成参数无效');
      }
      const apiKey = cleanApiKey(input.apiKey);
      if (apiKey) await secrets.set(AI_SECRET_KEY, apiKey);
      await store.ai.saveConfig({
        protocol,
        baseUrl,
        model,
        ...generation,
        updatedAt: clock.nowIso(),
      });
      return buildConfigView();
    },

    async removeConfig(): Promise<void> {
      await store.ai.deleteConfig();
      await secrets.remove(AI_SECRET_KEY);
    },

    async testConnection(input?: AiTestInput): Promise<AiConnectionTestView> {
      const startedAt = Date.now();
      try {
        const config = await store.ai.getConfig();
        if (input?.protocol && !AI_PROTOCOLS.includes(input.protocol)) {
          return { ok: false, status: null, latencyMs: 0, detail: '不支持的 AI 协议' };
        }
        const protocol = input?.protocol ?? config?.protocol;
        const baseUrl = normalizeBaseUrl(input?.baseUrl ?? config?.baseUrl ?? '');
        const model = (input?.model ?? config?.model ?? '').trim();
        if (!protocol || !baseUrl || !model) {
          return { ok: false, status: null, latencyMs: 0, detail: '请先填写协议、服务地址与模型' };
        }
        const apiKey = await requireApiKey(optionalTrimmed(input?.apiKey));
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
        const days = base.data.days.length;
        promptPlan = toPromptPlan(plan, days);
        prompt = buildLocalEditPrompt(
          promptPlan,
          baseVersionNo,
          base.data as unknown as Record<string, unknown>,
          extra,
        );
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
        const validation = parseGenerationOutput(response.text, { plan: promptPlan });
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
        const trip = normalizeTripCrs(validation.payload) as TripData;
        const draftId = ids.newId();
        const draft: DraftRecord = {
          id: draftId,
          planId,
          baseVersionId,
          baseVersionNo,
          payload: trip,
          ...(validation.issues.length > 0 ? { issues: validation.issues } : {}),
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
