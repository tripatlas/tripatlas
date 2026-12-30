const ANTHROPIC_EFFORTS: ReadonlySet<string> = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const GEMINI_EFFORTS: ReadonlySet<string> = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

/** 协议可表达的档位；具体模型是否支持由能力解析检查。 */
export function isNativeReasoningEffort(
  protocol: 'anthropic_messages' | 'gemini_generate',
  effort: string,
): boolean {
  return (protocol === 'anthropic_messages' ? ANTHROPIC_EFFORTS : GEMINI_EFFORTS).has(effort);
}
