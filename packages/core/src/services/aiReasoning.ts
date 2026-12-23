/**
 * AI 思考强度能力解析：选项来自生成的 models.dev 模型目录，不维护按供应商 / 模型名
 * 硬编码的规则。目录未收录、协议不支持或模型不提供统一档位时，只保留
 * `provider_default` 并给出明确原因。
 */
import type { AiReasoningEffort, AiReasoningModelSpec } from '../contracts/ai.js';
import type { AiProtocol } from '../ai/index.js';
import { lookupAiCatalogModel, type AiCatalog } from './aiCatalog.js';

/** 合法的强度 token：小写字母开头，可含数字、下划线、连字符，最长 32 字符。 */
const REASONING_TOKEN_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

/** 目录档位的展示顺序；未知档位排在已知档位之后并按字典序排列。 */
const CANONICAL_EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  provider_default: '跟随模型供应商（默认）',
  none: '关闭思考（none）',
  minimal: '极低（minimal）',
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '较高（xhigh）',
  max: '最高（max）',
};

const STATE_HINTS = {
  available: '档位来自模型目录；只下发当前模型支持的选项。',
  unsupported_protocol: '当前协议不使用统一的思考强度参数，只能跟随模型供应商默认。',
  incomplete: '填写服务地址与模型后，将按模型目录提供思考强度选项。',
  invalid_url: '当前服务地址无法识别，只能跟随模型供应商默认。',
  unknown_provider: '模型目录未收录当前服务地址，只能跟随模型供应商默认。',
  unknown_model: '模型目录未收录当前模型，无法确认可用的思考强度档位，跟随模型供应商默认。',
  non_reasoning: '模型目录标注当前模型不声明思考能力，无需设置思考强度。',
  fixed_reasoning: '模型目录标注当前模型固定启用思考，没有可调档位，跟随模型供应商默认。',
  budget_only: '模型目录标注当前模型通过思考预算调节推理，不提供统一强度档位，跟随模型供应商默认。',
} as const;

/** 能力解析状态。 */
export type AiReasoningCapabilityState = keyof typeof STATE_HINTS;

/** 解析能力所需的配置片段。 */
export interface AiReasoningCapabilityInput {
  protocol?: AiProtocol | string | null;
  baseUrl?: string | null;
  model?: string | null;
}

/** 单个思考强度选项。 */
export interface AiReasoningEffortOption {
  value: AiReasoningEffort;
  label: string;
}

/** 当前配置下的思考强度能力。 */
export interface AiReasoningCapability {
  state: AiReasoningCapabilityState;
  /** 是否提供 `provider_default` 之外的可选档位。 */
  supported: boolean;
  /** 始终包含 `provider_default`，其后是当前模型支持的档位。 */
  options: readonly AiReasoningEffortOption[];
  hint: string;
  /** 模型目录标注的最大输出 tokens；未知时为 null。 */
  maxOutputTokens: number | null;
}

/** 强度 token 的语法校验（不判断当前模型是否支持）。 */
export function isAiReasoningEffort(value: unknown): value is AiReasoningEffort {
  return typeof value === 'string' && REASONING_TOKEN_PATTERN.test(value);
}

/** 强度值的展示名；未知 token 原样展示。 */
export function aiReasoningEffortLabel(effort: string): string {
  const key = effort.trim().toLowerCase();
  return EFFORT_LABELS[key] ?? (effort.trim() || 'provider_default');
}

function defaultOption(): AiReasoningEffortOption {
  return { value: 'provider_default', label: aiReasoningEffortLabel('provider_default') };
}

function compareEfforts(a: string, b: string): number {
  const ai = CANONICAL_EFFORT_ORDER.indexOf(a as (typeof CANONICAL_EFFORT_ORDER)[number]);
  const bi = CANONICAL_EFFORT_ORDER.indexOf(b as (typeof CANONICAL_EFFORT_ORDER)[number]);
  if (ai >= 0 || bi >= 0) {
    if (ai < 0) return 1;
    if (bi < 0) return -1;
    return ai - bi;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 去重、过滤非法值与字面量 default，并按强度顺序排列。 */
function orderEfforts(values: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const value of values) {
    const token = value.trim().toLowerCase();
    if (!token || token === 'default' || !isAiReasoningEffort(token)) continue;
    unique.add(token);
  }
  return [...unique].sort(compareEfforts);
}

function normalizeMaxOutputTokens(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function capabilityOf(
  state: Exclude<AiReasoningCapabilityState, 'available'>,
  maxOutputTokens: number | null = null,
): AiReasoningCapability {
  return {
    state,
    supported: false,
    options: [defaultOption()],
    hint: STATE_HINTS[state],
    maxOutputTokens,
  };
}

function capabilityFromSpec(spec: AiReasoningModelSpec): AiReasoningCapability {
  const maxOutputTokens = normalizeMaxOutputTokens(spec.maxOutputTokens);
  if (!spec.reasoning) return capabilityOf('non_reasoning', maxOutputTokens);

  const efforts = orderEfforts(spec.efforts ?? []);
  const tiers = orderEfforts([...(spec.toggle === true ? ['none'] : []), ...efforts]);
  if (tiers.length === 0) {
    return capabilityOf(spec.budgetTokens === true ? 'budget_only' : 'fixed_reasoning', maxOutputTokens);
  }
  return {
    state: 'available',
    supported: true,
    options: [
      defaultOption(),
      ...tiers.map((value) => ({ value, label: aiReasoningEffortLabel(value) })),
    ],
    hint: STATE_HINTS.available,
    maxOutputTokens,
  };
}

/**
 * 解析当前协议 / 服务地址 / 模型对应的思考强度能力。
 *
 * @param input 配置片段
 * @param catalog 目标模型目录；缺省使用随包内置目录
 */
export function resolveAiReasoningCapability(
  input: AiReasoningCapabilityInput,
  catalog?: AiCatalog,
): AiReasoningCapability {
  if (input.protocol !== 'openai_chat') return capabilityOf('unsupported_protocol');
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!baseUrl || !model) return capabilityOf('incomplete');

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return capabilityOf('invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return capabilityOf('invalid_url');
  }

  const found = lookupAiCatalogModel({ baseUrl, model }, catalog);
  if (found.status === 'unknown_provider') return capabilityOf('unknown_provider');
  if (found.status === 'unknown_model') return capabilityOf('unknown_model');
  return capabilityFromSpec(found.spec);
}

/**
 * 归一化思考强度：语法合法且被当前模型支持时保留（小写），否则回退到
 * `provider_default`。用于请求构造与运行期的安全兜底；保存配置时由服务端严格校验。
 */
export function normalizeAiReasoningEffort(
  effort: AiReasoningEffort | string | null | undefined,
  input: AiReasoningCapabilityInput,
  catalog?: AiCatalog,
): AiReasoningEffort {
  if (typeof effort !== 'string') return 'provider_default';
  const token = effort.trim().toLowerCase();
  if (!isAiReasoningEffort(token) || token === 'provider_default') return 'provider_default';
  const capability = resolveAiReasoningCapability(input, catalog);
  return capability.options.some((option) => option.value === token) ? token : 'provider_default';
}
