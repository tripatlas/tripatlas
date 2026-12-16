import type { AiProbeResult } from '@tripatlas/core';

const DEFAULT_MODEL = 'z-ai/glm-5.3:free';

/**
 * WebView 直连外部模型的连通探针。
 * 阶段 0 只验证能否从 WebView 直接发出请求并拿到响应；密钥仅从构建期本地环境读取，不写入仓库。
 */
export async function runOpenRouterProbe(): Promise<AiProbeResult> {
  const startedAt = Date.now();
  const key = (import.meta.env.VITE_OPENROUTER_KEY as string | undefined)?.trim() ?? '';
  const model = (import.meta.env.VITE_OPENROUTER_MODEL as string | undefined)?.trim() || DEFAULT_MODEL;
  if (!key) {
    return {
      ok: false,
      status: null,
      latencyMs: 0,
      detail: '未配置本地 VITE_OPENROUTER_KEY',
    };
  }

  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'X-Title': 'TriAtlas Phase 0 Probe',
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        max_tokens: 64,
      }),
    });
    const text = await response.text();
    const latencyMs = Date.now() - startedAt;
    let detail = `model=${model} body=${text.slice(0, 200)}`;
    try {
      const json = JSON.parse(text) as {
        choices?: { message?: { content?: string | null } }[];
        error?: { message?: string };
      };
      if (response.ok) {
        detail = `model=${model} reply=${JSON.stringify(json.choices?.[0]?.message?.content ?? '')}`;
      } else {
        detail = `model=${model} error=${(json.error?.message ?? text).slice(0, 240)}`;
      }
    } catch {
      // 非 JSON 响应保留原文片段。
    }
    return { ok: response.ok, status: response.status, latencyMs, detail };
  } catch (error) {
    return {
      ok: false,
      status: null,
      latencyMs: Date.now() - startedAt,
      detail: `fetch 失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
