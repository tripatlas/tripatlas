import type { AiReasoningEffort } from '../contracts/ai.js';
import type { AiProtocol } from '@tripatlas/core/ai';

/** 解析思考强度能力所需的配置描述（协议 + 服务地址 + 模型）。 */
export interface AiReasoningCapabilityInput {
  protocol?: AiProtocol | string | null;
  baseUrl?: string | null;
  model?: string | null;
}

export interface AiReasoningEffortOption {
  value: AiReasoningEffort;
  label: string;
}

export interface AiReasoningCapability {
  /** 当前服务商与模型是否支持通过统一参数选择思考强度。 */
  supported: boolean;
  options: readonly AiReasoningEffortOption[];
  /** 给界面展示的说明文案。 */
  hint: string;
}

const OPTION_LABELS: Readonly<Record<AiReasoningEffort, string>> = {
  provider_default: '跟随模型供应商（默认）',
  none: '关闭思考（none）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
};

const ALL_EFFORTS: readonly AiReasoningEffort[] = [
  'provider_default',
  'none',
  'low',
  'medium',
  'high',
];
const TIERED_EFFORTS: readonly AiReasoningEffort[] = [
  'provider_default',
  'low',
  'medium',
  'high',
];
const SWITCH_EFFORTS: readonly AiReasoningEffort[] = [
  'provider_default',
  'none',
  'low',
  'high',
];

function optionsOf(efforts: readonly AiReasoningEffort[]): AiReasoningEffortOption[] {
  return efforts.map((value) => ({ value, label: OPTION_LABELS[value] }));
}

function resolveHost(
  host: string,
  path: string,
  model: string,
): readonly AiReasoningEffort[] | null {
  if (host === 'opencode.ai' && (path.startsWith('/inference/go') || path.startsWith('/inference/openai'))) {
    return model.startsWith('deepseek-v4.1-flash') ? SWITCH_EFFORTS : ALL_EFFORTS;
  }
  if (host === 'api.openai.com') {
    return /^(o1|o3|o4|gpt-5(?:[.-]|$))/i.test(model) ? TIERED_EFFORTS : null;
  }
  if (host === 'api.deepseek.com') {
    return /^deepseek-(flash|v4|reasoner|r1)/i.test(model) ? SWITCH_EFFORTS : null;
  }
  if (host === 'openrouter.ai') {
    return /anthropic\/|^claude/i.test(model) ? TIERED_EFFORTS : ALL_EFFORTS;
  }
  if (host === 'api.groq.com') {
    return /gpt-oss/i.test(model) ? TIERED_EFFORTS : null;
  }
  return null;
}

/**
 * 解析当前协议 / 服务商 / 模型可用的思考强度选项。
 * 只有确认支持统一 `reasoning_effort` 参数的组合才开放多档位，避免向供应商下发未知字段。
 */
export function resolveAiReasoningCapability(
  input: AiReasoningCapabilityInput,
): AiReasoningCapability {
  if (input.protocol !== 'openai_chat') {
    return {
      supported: false,
      options: optionsOf(['provider_default']),
      hint: '当前协议不使用统一的思考强度参数，跟随模型供应商默认。',
    };
  }
  const rawBase = (input.baseUrl ?? '').trim();
  if (!rawBase) {
    return {
      supported: false,
      options: optionsOf(['provider_default']),
      hint: '填写服务地址与模型后，将按服务商能力提供思考强度选项。',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBase);
  } catch {
    return {
      supported: false,
      options: optionsOf(['provider_default']),
      hint: '当前服务地址无法识别，跟随模型供应商默认。',
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      supported: false,
      options: optionsOf(['provider_default']),
      hint: '当前服务地址无法识别，跟随模型供应商默认。',
    };
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.replace(/\/+$/, '');
  const model = (input.model ?? '').trim().toLowerCase();
  const efforts = resolveHost(host, path, model);
  if (!efforts) {
    return {
      supported: false,
      options: optionsOf(['provider_default']),
      hint: '当前服务商或模型未声明统一的思考强度选项，跟随模型供应商默认。',
    };
  }
  return {
    supported: true,
    options: optionsOf(efforts),
    hint: '可选项由当前服务商与模型能力决定；不支持的档位不会下发。',
  };
}

/** 当前配置不支持所选档位时回退为供应商默认，避免保存或下发无效参数。 */
export function normalizeAiReasoningEffort(
  effort: AiReasoningEffort | string | null | undefined,
  input: AiReasoningCapabilityInput,
): AiReasoningEffort {
  if (typeof effort !== 'string') return 'provider_default';
  const capability = resolveAiReasoningCapability(input);
  return capability.options.some((option) => option.value === effort)
    ? (effort as AiReasoningEffort)
    : 'provider_default';
}
