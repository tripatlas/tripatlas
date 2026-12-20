/**
 * AI 配置表单字段（个人管理与平台管理共用）。
 *
 * 服务商预设只负责填协议与 Base URL，真正保存的仍是协议 + Base URL + 模型 + Key；
 * 这样任何 OpenAI 兼容网关都能通过「自定义」接入。模型列表由服务端代为请求，
 * 页面不直接携带 Key 访问供应商。
 */
import { useState, type InputHTMLAttributes } from 'react';
import Button from '@mui/material/Button';
import ListSubheader from '@mui/material/ListSubheader';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import { AI_PROTOCOLS, AI_PROTOCOL_LABELS, type AiProtocol } from '@tripatlas/core/ai';
import type { AiModelOption } from '../types/ai.js';

/** 表单值。 */
export interface AiFormValue {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key: string;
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
  { id: 'opencode', label: 'OpenCode Zen', category: 'aggregator', protocol: 'openai_chat', base_url: 'https://opencode.ai/zen/v1', modelHint: '例如 deepseek-v4.1-flash' },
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
}

/** 找到与当前值匹配的预设。 */
function matchPreset(value: AiFormValue): string {
  const matched = AI_PRESETS.find(
    (preset) => preset.id !== 'custom' && preset.protocol === value.protocol && preset.base_url === value.base_url,
  );
  if (matched) return matched.id;
  // 同一网关的模型可能切换协议（如 OpenCode Zen），Base URL 唯一匹配时仍归到该服务商。
  const byBase = AI_PRESETS.find((preset) => preset.id !== 'custom' && value.base_url !== '' && preset.base_url === value.base_url);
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
}: AiConfigFieldsProps): JSX.Element {
  const [chosenPreset, setChosenPreset] = useState<string | null>(null);
  const [models, setModels] = useState<AiModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const presetValue = chosenPreset ?? matchPreset(value);
  const currentPreset = AI_PRESETS.find((preset) => preset.id === presetValue) ?? AI_PRESETS[AI_PRESETS.length - 1]!;

  const pickPreset = (id: string): void => {
    setChosenPreset(id);
    setModels([]);
    setModelsError(null);
    const preset = AI_PRESETS.find((item) => item.id === id);
    if (!preset || preset.id === 'custom') return;
    onChange({ protocol: preset.protocol, base_url: preset.base_url });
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
    setModelsLoading(true);
    setModelsError(null);
    try {
      const list = await onListModels({
        protocol: value.protocol,
        base_url: value.base_url.trim(),
        ...(value.api_key.trim() ? { api_key: value.api_key.trim() } : {}),
      });
      setModels(list);
      if (list.length === 0) setModelsError('服务商没有返回可用模型，可手动填写模型名称。');
    } catch (cause) {
      setModels([]);
      setModelsError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setModelsLoading(false);
    }
  };

  const pickModel = (id: string): void => {
    const picked = models.find((item) => item.id === id);
    if (!picked) return;
    onChange(picked.protocol ? { model: picked.id, protocol: picked.protocol } : { model: picked.id });
  };

  const presetGroups = PRESET_CATEGORIES.map((category) => ({
    ...category,
    presets: AI_PRESETS.filter((preset) => preset.category === category.id),
  })).filter((group) => group.presets.length > 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        <TextField
          select
          size="small"
          label="服务商"
          value={presetValue}
          onChange={(event) => pickPreset(event.target.value)}
          disabled={disabled}
          sx={{ flex: '1 1 240px', minWidth: 0 }}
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
            setModels([]);
            setModelsError(null);
            onChange({ protocol: event.target.value as AiProtocol });
          }}
          disabled={disabled}
          sx={{ flex: '1 1 200px', minWidth: 0 }}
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
          setModels([]);
          setModelsError(null);
          onChange({ base_url: event.target.value });
        }}
        disabled={disabled}
        placeholder="https://api.example.com/v1"
        helperText="只支持公网 HTTPS 地址；内网与本机地址会被拒绝"
        fullWidth
        inputProps={{ 'data-testid': `${testIdPrefix}-base-url`, autoComplete: 'off' } as InputHTMLAttributes<HTMLInputElement>}
      />

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' }}>
        <TextField
          size="small"
          label="模型"
          value={value.model}
          onChange={(event) => onChange({ model: event.target.value })}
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
          onChange={(event) => {
            setModels([]);
            setModelsError(null);
            onChange({ api_key: event.target.value });
          }}
          disabled={disabled}
          placeholder={hasSavedKey ? `已保存（${keyHint ?? '••••'}），留空沿用` : '填写 API Key'}
          helperText={hasSavedKey ? '留空表示保留已保存的 Key，填写则替换' : '保存后只显示末四位，不会再回传明文'}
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
    </div>
  );
}
