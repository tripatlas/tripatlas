/**
 * AI 配置表单字段（个人管理与平台管理共用）。
 *
 * 服务商预设只负责填协议与 Base URL，真正保存的仍是协议 + Base URL + 模型 + Key；
 * 这样任何 OpenAI 兼容网关都能通过「自定义」接入。模型列表由服务端代为请求，
 * 页面不直接携带 Key 访问供应商。
 */
import { useEffect, useLayoutEffect, useRef, useState, type InputHTMLAttributes } from 'react';
import { aiReasoningDefaultLabel } from '@tripatlas/core';
import Button from '@mui/material/Button';
import ListSubheader from '@mui/material/ListSubheader';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import {
  AI_PROTOCOLS,
  AI_PROTOCOL_LABELS,
  AI_REASONING_RESERVES,
  aiReasoningEffortLabel,
  normalizeAiReasoningEffort,
  resolveAiReasoningCapability,
  type AiProtocol,
  type AiCatalog,
} from '@tripatlas/core/ai';
import type {
  AiCatalogMeta,
  AiCatalogOrigin,
  AiGenerationConfigInput,
  AiMaxTokensMode,
  AiModelOption,
  AiReasoningEffort,
  AiTimeoutMode,
} from '../types/ai.js';
import { formatDateTime } from '../lib/date.js';
import { Icon } from './Icon.js';

/** 模型目录来源展示名。 */
export const AI_CATALOG_ORIGIN_LABELS: Readonly<Record<AiCatalogOrigin, string>> = {
  bundled: '随包内置',
  cache: '本地缓存',
  remote: '在线更新',
};

/** 表单值。 */
export interface AiFormValue {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key: string;
  reasoning_effort: AiReasoningEffort;
  max_tokens_mode: AiMaxTokensMode;
  max_tokens: string;
  timeout_mode: AiTimeoutMode;
  timeout_seconds: string;
}

export const DEFAULT_AI_FORM_GENERATION = {
  reasoning_effort: 'provider_default' as const,
  max_tokens_mode: 'auto' as const,
  max_tokens: '',
  timeout_mode: 'auto' as const,
  timeout_seconds: '',
};

/** 自动输出预算中叠加思考预留的档位顺序。 */
const REASONING_RESERVE_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 思考预留说明（与输出预算共用核心常量）。 */
const REASONING_RESERVE_HINT = REASONING_RESERVE_ORDER.map(
  (effort) => `${effort} +${AI_REASONING_RESERVES[effort] ?? 0}`,
).join('、');

/** 思考强度被回退为供应商默认时的提示文案。 */
function reasoningResetMessage(effort: string): string {
  return `原思考强度「${aiReasoningEffortLabel(effort)}」不受当前模型支持，已回退为跟随模型供应商默认。`;
}

export function validateAiGenerationForm(form: AiFormValue): string | null {
  if (form.max_tokens_mode === 'custom') {
    const value = Number(form.max_tokens);
    if (!Number.isInteger(value) || value < 1024 || value > 65536) {
      return '自定义最大输出需填写 1024–65536 之间的整数。';
    }
  }
  if (form.timeout_mode === 'custom') {
    const value = Number(form.timeout_seconds);
    if (!Number.isInteger(value) || value < 15 || value > 600) {
      return '自定义生成超时需填写 15–600 之间的整数秒。';
    }
  }
  return null;
}

export function aiGenerationInputFromForm(form: AiFormValue): AiGenerationConfigInput {
  return {
    reasoning_effort: form.reasoning_effort,
    max_tokens_mode: form.max_tokens_mode,
    max_tokens: form.max_tokens_mode === 'custom' ? Number(form.max_tokens) : null,
    timeout_mode: form.timeout_mode,
    timeout_seconds: form.timeout_mode === 'custom' ? Number(form.timeout_seconds) : null,
  };
}

/** 服务商分类。 */
export type AiPresetCategory = 'vendor' | 'aggregator' | 'custom';

/** 服务商预设。 */
export interface AiPreset {
  id: string;
  label: string;
  category: AiPresetCategory;
  protocol: AiProtocol;
  base_url: string;
  /** 同一服务商按协议或入口拆分出的其他 Base URL。 */
  base_urls?: readonly string[];
  modelHint: string;
}

const PRESET_CATEGORIES: readonly { id: AiPresetCategory; label: string }[] = [
  { id: 'vendor', label: '模型厂商' },
  { id: 'aggregator', label: '模型聚合与托管平台' },
  { id: 'custom', label: '自定义' },
];

function byLabel(a: AiPreset, b: AiPreset): number {
  return a.label.localeCompare(b.label, 'zh-CN');
}

const UNSORTED_PRESETS: AiPreset[] = [
  { id: 'openai', label: 'OpenAI', category: 'vendor', protocol: 'openai_chat', base_url: 'https://api.openai.com/v1', modelHint: '例如 gpt-4.1-mini' },
  { id: 'anthropic', label: 'Anthropic', category: 'vendor', protocol: 'anthropic_messages', base_url: 'https://api.anthropic.com/v1', modelHint: '例如 claude-sonnet-4-5' },
  { id: 'gemini', label: 'Google Gemini', category: 'vendor', protocol: 'gemini_generate', base_url: 'https://generativelanguage.googleapis.com/v1beta', modelHint: '例如 gemini-2.5-flash' },
  { id: 'deepseek', label: 'DeepSeek', category: 'vendor', protocol: 'openai_chat', base_url: 'https://api.deepseek.com/v1', modelHint: '例如 deepseek-chat' },
  { id: 'qwen', label: '通义千问（兼容模式）', category: 'vendor', protocol: 'openai_chat', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', modelHint: '例如 qwen-plus' },
  { id: 'moonshot', label: 'Kimi（Moonshot）', category: 'vendor', protocol: 'openai_chat', base_url: 'https://api.moonshot.cn/v1', modelHint: '例如 moonshot-v1-8k' },
  { id: 'zhipu', label: '智谱 GLM', category: 'vendor', protocol: 'openai_chat', base_url: 'https://open.bigmodel.cn/api/paas/v4', modelHint: '例如 glm-4-flash' },
  { id: 'minimax', label: 'MiniMax', category: 'vendor', protocol: 'openai_chat', base_url: 'https://api.minimaxi.com/v1', modelHint: '例如 MiniMax-M2.5' },
  { id: 'mistral', label: 'Mistral AI', category: 'vendor', protocol: 'openai_chat', base_url: 'https://api.mistral.ai/v1', modelHint: '例如 mistral-small-latest' },
  { id: 'xai', label: 'xAI Grok', category: 'vendor', protocol: 'openai_chat', base_url: 'https://api.x.ai/v1', modelHint: '例如 grok-4' },
  {
    id: 'opencode',
    label: 'OpenCode Zen',
    category: 'aggregator',
    protocol: 'openai_chat',
    base_url: 'https://opencode.ai/inference/openai/v1',
    base_urls: [
      'https://opencode.ai/inference/anthropic/v1',
      'https://opencode.ai/inference/google/v1beta',
    ],
    modelHint: '例如 deepseek-v4.1-flash',
  },
  { id: 'opencode-go', label: 'OpenCode Go', category: 'aggregator', protocol: 'openai_chat', base_url: 'https://opencode.ai/inference/go/openai/v1', modelHint: '例如 deepseek-v4.1-flash' },
  { id: 'openrouter', label: 'OpenRouter', category: 'aggregator', protocol: 'openai_chat', base_url: 'https://openrouter.ai/api/v1', modelHint: '例如 openai/gpt-4o-mini' },
  { id: 'groq', label: 'Groq', category: 'aggregator', protocol: 'openai_chat', base_url: 'https://api.groq.com/openai/v1', modelHint: '例如 llama-3.3-70b-versatile' },
  { id: 'siliconflow', label: '硅基流动 SiliconFlow', category: 'aggregator', protocol: 'openai_chat', base_url: 'https://api.siliconflow.cn/v1', modelHint: '例如 deepseek-ai/DeepSeek-V3' },
  { id: 'volcengine', label: '火山方舟（豆包）', category: 'aggregator', protocol: 'openai_chat', base_url: 'https://ark.cn-beijing.volces.com/api/v3', modelHint: '例如 doubao-seed-1-6' },
  { id: 'custom', label: '自定义地址（协议自选）', category: 'custom', protocol: 'openai_chat', base_url: '', modelHint: '填写服务商提供的模型 ID' },
];

/** 服务商预设，按分类再按名称排序。 */
export const AI_PRESETS: readonly AiPreset[] = UNSORTED_PRESETS.sort((a, b) => {
  const order = PRESET_CATEGORIES.findIndex((item) => item.id === a.category) - PRESET_CATEGORIES.findIndex((item) => item.id === b.category);
  return order !== 0 ? order : byLabel(a, b);
});

/** 组件属性。 */
export interface AiConfigFieldsProps {
  value: AiFormValue;
  onChange: (patch: Partial<AiFormValue>) => void;
  /** 是否已有保存过的 Key（留空即沿用）。 */
  hasSavedKey: boolean;
  /** 保存过的 Key 末四位提示。 */
  keyHint: string | null;
  /** 测试 id 前缀。 */
  testIdPrefix: string;
  disabled?: boolean;
  /** 从供应商读取模型列表；不提供时不显示「获取模型」按钮。 */
  onListModels?: (input: { protocol: AiProtocol; base_url: string; api_key?: string }) => Promise<AiModelOption[]>;
  /** 当前生效的模型目录（缺省使用随包内置目录）。 */
  catalog?: AiCatalog;
  /** 首次读取服务端目录期间，不用内置目录改写已保存的档位。 */
  catalogStatus?: 'loading' | 'unavailable' | 'ready';
  /** 模型目录来源与更新时间；提供时在表单内展示。 */
  catalogMeta?: AiCatalogMeta | null;
}

/** 预设覆盖的全部 Base URL（主入口与按协议拆分的入口）。 */
function presetBaseUrls(preset: AiPreset): readonly string[] {
  return preset.base_urls ? [preset.base_url, ...preset.base_urls] : [preset.base_url];
}

/** 找到与当前值匹配的预设。 */
function matchPreset(value: AiFormValue): string {
  const matched = AI_PRESETS.find(
    (preset) =>
      preset.id !== 'custom' &&
      preset.protocol === value.protocol &&
      presetBaseUrls(preset).includes(value.base_url),
  );
  if (matched) return matched.id;
  // 同一网关的模型可能切换协议（如 OpenCode Zen），Base URL 唯一匹配时仍归到该服务商。
  const byBase = AI_PRESETS.find(
    (preset) =>
      preset.id !== 'custom' &&
      value.base_url !== '' &&
      presetBaseUrls(preset).includes(value.base_url),
  );
  return byBase?.id ?? 'custom';
}

/** AI 配置字段。 */
export function AiConfigFields({
  value,
  onChange,
  hasSavedKey,
  keyHint,
  testIdPrefix,
  disabled = false,
  onListModels,
  catalog,
  catalogStatus = 'ready',
  catalogMeta = null,
}: AiConfigFieldsProps): JSX.Element {
  const [chosenPreset, setChosenPreset] = useState<string | null>(null);
  const [models, setModels] = useState<AiModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const modelsRequest = useRef(0);
  const switchingModelEndpoint = useRef(false);
  const resetModels = (keepList = false): void => {
    modelsRequest.current++;
    if (!keepList) setModels([]);
    setModelsLoading(false);
    setModelsError(null);
  };
  useLayoutEffect(() => {
    resetModels(switchingModelEndpoint.current);
    switchingModelEndpoint.current = false;
  }, [value.protocol, value.base_url, value.api_key, hasSavedKey, keyHint]);
  const [reasoningResetNotice, setReasoningResetNotice] = useState<string | null>(null);
  const presetValue = chosenPreset ?? matchPreset(value);
  const currentPreset = AI_PRESETS.find((preset) => preset.id === presetValue) ?? AI_PRESETS[AI_PRESETS.length - 1]!;
  const reasoningInput = {
    protocol: value.protocol,
    baseUrl: value.base_url,
    model: value.model,
  };
  const reasoningCapability = resolveAiReasoningCapability(reasoningInput, catalog);
  const catalogLoading = catalogStatus === 'loading';
  const normalizedEffort = normalizeAiReasoningEffort(value.reasoning_effort, reasoningInput, catalog);
  const preserveEffort = catalogStatus !== 'ready' && normalizedEffort !== value.reasoning_effort;
  const reasoningEffort = preserveEffort ? value.reasoning_effort : normalizedEffort;

  // 已保存或外部传入的档位不受当前模型支持时，提示并同步回默认档位，避免保存时被拒绝。
  useEffect(() => {
    if (value.reasoning_effort === reasoningEffort) return;
    setReasoningResetNotice(reasoningResetMessage(value.reasoning_effort));
    if (!disabled) onChange({ reasoning_effort: reasoningEffort });
  }, [value.reasoning_effort, reasoningEffort, disabled, onChange]);

  /** 切换协议 / 地址 / 模型时同步收敛思考强度，避免保留当前模型不支持的档位。 */
  const patchValue = (patch: Partial<AiFormValue>): void => {
    if (catalogLoading) {
      onChange(patch);
      return;
    }
    const next = { ...value, ...patch };
    const nextInput = {
      protocol: next.protocol,
      baseUrl: next.base_url,
      model: next.model,
    };
    const normalized = normalizeAiReasoningEffort(next.reasoning_effort, nextInput, catalog);
    setReasoningResetNotice(
      reasoningEffort !== 'provider_default' && normalized === 'provider_default'
        ? reasoningResetMessage(reasoningEffort)
        : null,
    );
    onChange(normalized === next.reasoning_effort ? patch : { ...patch, reasoning_effort: normalized });
  };

  const pickPreset = (id: string): void => {
    setChosenPreset(id);
    resetModels();
    const preset = AI_PRESETS.find((item) => item.id === id);
    if (!preset || preset.id === 'custom') return;
    patchValue({ protocol: preset.protocol, base_url: preset.base_url });
  };

  const handleFetchModels = async (): Promise<void> => {
    if (!onListModels) return;
    if (!value.base_url.trim()) {
      setModelsError('请先填写 Base URL。');
      return;
    }
    if (!value.api_key.trim() && !hasSavedKey) {
      setModelsError('请先填写 API Key。');
      return;
    }
    const request = ++modelsRequest.current;
    setModelsLoading(true);
    setModelsError(null);
    try {
      const list = await onListModels({
        protocol: value.protocol,
        base_url: value.base_url.trim(),
        ...(value.api_key.trim() ? { api_key: value.api_key.trim() } : {}),
      });
      if (request !== modelsRequest.current) return;
      setModels(list.map((item) => ({
        ...item,
        protocol: item.protocol ?? value.protocol,
        base_url: item.base_url ?? value.base_url.trim(),
      })));
      if (list.length === 0) setModelsError('服务商没有返回可用模型，可手动填写模型名称。');
    } catch (cause) {
      if (request !== modelsRequest.current) return;
      setModels([]);
      setModelsError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request === modelsRequest.current) setModelsLoading(false);
    }
  };

  const pickModel = (id: string): void => {
    const picked = models.find((item) => item.id === id);
    if (!picked) return;
    // 同一网关的模型列表可跨协议入口切换，保留可供切回的其他模型。
    switchingModelEndpoint.current = picked.protocol !== value.protocol || picked.base_url !== value.base_url;
    patchValue({
      model: picked.id,
      ...(picked.protocol ? { protocol: picked.protocol } : {}),
      ...(picked.base_url ? { base_url: picked.base_url } : {}),
    });
  };

  const presetGroups = PRESET_CATEGORIES.map((category) => ({
    ...category,
    presets: AI_PRESETS.filter((preset) => preset.category === category.id),
  })).filter((group) => group.presets.length > 0);

  const currentModel = models.find((item) => item.id === value.model.trim() &&
    item.protocol === value.protocol && item.base_url === value.base_url.trim());
  const defaultLabel = aiReasoningDefaultLabel(reasoningInput, currentModel?.default_reasoning_effort, catalog);
  const responseEffort = value.protocol === 'anthropic_messages' && reasoningEffort !== 'provider_default' && reasoningEffort !== 'none';
  const reasoningLabel = reasoningEffort === 'provider_default' ? defaultLabel :
    reasoningCapability.options.find((option) => option.value === reasoningEffort)?.label ?? aiReasoningEffortLabel(reasoningEffort);
  const maxTokensSummary =
    value.max_tokens_mode === 'auto'
      ? '自动'
      : value.max_tokens_mode === 'unlimited'
        ? '不限'
        : `自定义 ${value.max_tokens || '—'} tokens`;
  const timeoutSummary =
    value.timeout_mode === 'auto'
      ? '自动'
      : value.timeout_mode === 'unlimited'
        ? '不限'
        : `自定义 ${value.timeout_seconds || '—'} 秒`;
  const advancedCustomized =
    reasoningEffort !== 'provider_default' || value.max_tokens_mode !== 'auto' || value.timeout_mode !== 'auto';

  return (
    <div className="ta-config-sections">
      <section className="ta-config-section">
        <div className="ta-config-section__title">连接信息</div>
        <div className="ta-config-grid">
        <TextField
          select
          size="small"
          label="服务商"
          value={presetValue}
          onChange={(event) => pickPreset(event.target.value)}
          disabled={disabled}
          sx={{ flex: '1 1 220px', minWidth: 0 }}
          SelectProps={{
            inputProps: { 'data-testid': `${testIdPrefix}-preset` },
            MenuProps: { PaperProps: { sx: { maxHeight: 420 } } },
          }}
        >
          {presetGroups.flatMap((group) => [
            <ListSubheader key={`group-${group.id}`}>{group.label}</ListSubheader>,
            ...group.presets.map((preset) => (
              <MenuItem key={preset.id} value={preset.id}>
                {preset.label}
              </MenuItem>
            )),
          ])}
        </TextField>
        <TextField
          select
          size="small"
          label="协议"
          value={value.protocol}
          onChange={(event) => {
            setChosenPreset(null);
            patchValue({ protocol: event.target.value as AiProtocol });
          }}
          disabled={disabled}
          sx={{ flex: '1 1 190px', minWidth: 0 }}
          SelectProps={{ inputProps: { 'data-testid': `${testIdPrefix}-protocol` } }}
        >
          {AI_PROTOCOLS.map((protocol) => (
            <MenuItem key={protocol} value={protocol}>
              {AI_PROTOCOL_LABELS[protocol]}
            </MenuItem>
          ))}
        </TextField>
        </div>

      <TextField
        size="small"
        label="Base URL"
        value={value.base_url}
        onChange={(event) => {
          setChosenPreset(null);
          patchValue({ base_url: event.target.value });
        }}
        disabled={disabled}
        placeholder="https://api.example.com/v1"
        helperText="只支持公网 HTTPS 地址；内网与本机地址会被拒绝"
        fullWidth
        inputProps={{ 'data-testid': `${testIdPrefix}-base-url`, autoComplete: 'off' } as InputHTMLAttributes<HTMLInputElement>}
      />
      </section>

      <section className="ta-config-section">
        <div className="ta-config-section__title">模型与密钥</div>
        <div className="ta-config-grid">
        <TextField
          size="small"
          label="模型"
          value={value.model}
          onChange={(event) => patchValue({ model: event.target.value })}
          disabled={disabled}
          placeholder={currentPreset.modelHint}
          sx={{ flex: '1 1 220px', minWidth: 0 }}
          inputProps={{ 'data-testid': `${testIdPrefix}-model`, autoComplete: 'off' } as InputHTMLAttributes<HTMLInputElement>}
        />
        {models.length > 0 ? (
          <TextField
            select
            size="small"
            label="从列表选择模型"
            value={models.some((item) => item.id === value.model) ? value.model : ''}
            onChange={(event) => pickModel(event.target.value)}
            disabled={disabled}
            sx={{ flex: '1 1 240px', minWidth: 0 }}
            SelectProps={{
              inputProps: { 'data-testid': `${testIdPrefix}-model-select` },
              MenuProps: { PaperProps: { sx: { maxHeight: 360 } } },
            }}
          >
            {models.map((item) => (
              <MenuItem key={`${item.protocol ?? ''}:${item.id}`} value={item.id}>
                {item.label && item.label !== item.id ? `${item.label}（${item.id}）` : item.id}
              </MenuItem>
            ))}
          </TextField>
        ) : null}
        {onListModels ? (
          <Button
            variant="outlined"
            size="small"
            onClick={() => void handleFetchModels()}
            disabled={disabled || modelsLoading}
            data-testid={`${testIdPrefix}-fetch-models`}
            sx={{ minWidth: 96, height: 40 }}
          >
            {modelsLoading ? '获取中…' : '获取模型'}
          </Button>
        ) : null}
        <TextField
          size="small"
          type="password"
          label="API Key"
          value={value.api_key}
          onChange={(event) => onChange({ api_key: event.target.value })}
          disabled={disabled}
          placeholder={hasSavedKey ? `已保存（${keyHint ?? '••••'}），留空沿用` : '填写 API Key'}
          helperText={hasSavedKey ? '留空表示保留已保存的 Key，填写则替换' : '保存后只显示末四位，请妥善保管完整密钥'}
          sx={{ flex: '1 1 280px', minWidth: 0 }}
          inputProps={{ 'data-testid': `${testIdPrefix}-api-key`, autoComplete: 'new-password' } as InputHTMLAttributes<HTMLInputElement>}
        />
        </div>
      {models.length > 0 ? (
        <div className="ta-small ta-muted" data-testid={`${testIdPrefix}-models-status`}>
          已获取 {models.length} 个模型，可从下拉列表选择，也可直接填写模型名称。
        </div>
      ) : null}
      {modelsError ? (
        <div className="ta-notice ta-notice--danger" data-testid={`${testIdPrefix}-models-error`}>
          {modelsError}
        </div>
      ) : null}
      </section>

      <details className="ta-config-advanced">
        <summary>
          <span className="ta-config-advanced__title">生成参数（高级）</span>
          <span className="ta-config-advanced__summary">
            {catalogLoading ? '正在读取思考强度选项…' : advancedCustomized
              ? `思考强度：${reasoningLabel} · 输出 ${maxTokensSummary} · 超时 ${timeoutSummary}`
              : `思考强度：${reasoningLabel}`}
          </span>
          <span className="ta-config-advanced__toggle">
            <span className="ta-config-advanced__toggle-label ta-config-advanced__toggle-label--closed">
              展开
            </span>
            <span className="ta-config-advanced__toggle-label ta-config-advanced__toggle-label--open">
              收起
            </span>
            <Icon name="chevron-right" size={16} />
          </span>
        </summary>
        <p className="ta-config-advanced__hint">
          默认跟随模型供应商的思考强度；自动档按行程天数分配输出预算并叠加思考预留。不限档仍受内置上限 65536 tokens、模型目录输出上限与 600 秒约束，测试连接固定使用小额度。
        </p>
        {catalogMeta ? (
          <div className="ta-small ta-muted" data-testid={`${testIdPrefix}-catalog-info`}>
            模型目录（{AI_CATALOG_ORIGIN_LABELS[catalogMeta.origin]}，更新于{' '}
            {formatDateTime(catalogMeta.fetchedAt)}）。
          </div>
        ) : null}
        <div className="ta-config-advanced__body">
        <TextField
          select
          size="small"
          label="思考强度"
          value={reasoningEffort}
          onChange={(event) => {
            setReasoningResetNotice(null);
            onChange({
              reasoning_effort: normalizeAiReasoningEffort(event.target.value, reasoningInput, catalog),
            });
          }}
          disabled={disabled || catalogLoading || !reasoningCapability.supported}
          helperText={catalogLoading ? '正在读取模型目录…' : preserveEffort
            ? '暂时无法核对已保存的思考强度，已保留原值。请重新加载模型目录。'
            : responseEffort ? '调整响应投入，不会主动开启扩展思考。' : reasoningCapability.hint}
          SelectProps={{
            inputProps: { 'data-testid': `${testIdPrefix}-reasoning-effort` },
            sx: { '& .MuiSelect-select.MuiSelect-select': { whiteSpace: 'normal', overflowWrap: 'anywhere', height: 'auto' } },
            MenuProps: {
              MenuListProps: { sx: { '& .MuiMenuItem-root': { whiteSpace: 'normal', overflowWrap: 'anywhere' } } },
            },
          }}
        >
          {preserveEffort && <MenuItem disabled value={reasoningEffort}>{reasoningLabel}</MenuItem>}
          {reasoningCapability.options.map((option) => (
            <MenuItem key={option.value} value={option.value}>
              {option.value === 'provider_default' ? defaultLabel : option.label}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          select
          size="small"
          label="最大输出"
          value={value.max_tokens_mode}
          onChange={(event) =>
            onChange({ max_tokens_mode: event.target.value as AiFormValue['max_tokens_mode'] })
          }
          disabled={disabled}
          helperText={`自动：1–7 天 24576 / 8–15 天 32768 / 16 天以上 49152，并叠加思考预留（${REASONING_RESERVE_HINT}；供应商默认或未知档位 +16384）。实际下发不超过模型目录输出上限与内置上限 65536。${
            reasoningCapability.maxOutputTokens !== null
              ? `当前模型目录输出上限 ${reasoningCapability.maxOutputTokens} tokens。`
              : ''
          }`}
          SelectProps={{ inputProps: { 'data-testid': `${testIdPrefix}-max-tokens-mode` } }}
        >
          <MenuItem value="auto">自动（按行程天数）</MenuItem>
          <MenuItem value="unlimited">不限（内置上限 65536）</MenuItem>
          <MenuItem value="custom">自定义</MenuItem>
        </TextField>
        {value.max_tokens_mode === 'custom' ? (
          <TextField
            size="small"
            type="number"
            label="自定义最大输出（tokens）"
            value={value.max_tokens}
            onChange={(event) => onChange({ max_tokens: event.target.value })}
            disabled={disabled}
            helperText="范围 1024–65536；实际下发不超过模型目录输出上限与内置上限。"
            inputProps={{ 'data-testid': `${testIdPrefix}-max-tokens-custom` }}
          />
        ) : null}
        <TextField
          select
          size="small"
          label="生成超时"
          value={value.timeout_mode}
          onChange={(event) =>
            onChange({ timeout_mode: event.target.value as AiFormValue['timeout_mode'] })
          }
          disabled={disabled}
          helperText="自动档按输出预算估算（180–600 秒）；不限档受内置上限 600 秒约束。"
          SelectProps={{ inputProps: { 'data-testid': `${testIdPrefix}-timeout-mode` } }}
        >
          <MenuItem value="auto">自动</MenuItem>
          <MenuItem value="unlimited">不限（内置上限 600 秒）</MenuItem>
          <MenuItem value="custom">自定义</MenuItem>
        </TextField>
        {value.timeout_mode === 'custom' ? (
          <TextField
            size="small"
            type="number"
            label="自定义超时（秒）"
            value={value.timeout_seconds}
            onChange={(event) => onChange({ timeout_seconds: event.target.value })}
            disabled={disabled}
            helperText="范围 15–600 秒"
            inputProps={{ 'data-testid': `${testIdPrefix}-timeout-custom` }}
          />
        ) : null}
        </div>
      </details>
      {reasoningResetNotice ? (
        <div
          className="ta-notice ta-notice--warn"
          data-testid={`${testIdPrefix}-reasoning-reset`}
          role="status"
        >
          {reasoningResetNotice}
        </div>
      ) : null}
    </div>
  );
}
