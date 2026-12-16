/** 在线 AI / MCP 服务视图类型（与自托管服务端契约一致，不依赖 apps/web）。 */
import type { AiProtocol } from '@tripatlas/shared/ai';

export type { AiProtocol };

/** 最近一次连接测试结果。 */
export interface AiTestStatus {
  ok: boolean | null;
  code: string | null;
  tested_at: string | null;
}

/** 用户个人 AI 配置视图（Key 只写不读）。 */
export interface UserAiConfigView {
  configured: boolean;
  protocol: AiProtocol | null;
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  last_test: AiTestStatus;
}

/** 保存/测试个人 AI 配置的输入。 */
export interface AiConfigInput {
  protocol: AiProtocol;
  base_url: string;
  model: string;
  api_key?: string;
}

/** 拉取可用模型列表的输入。 */
export interface AiModelsInput {
  protocol: AiProtocol;
  base_url: string;
  api_key?: string;
}

/** 模型下拉选项。 */
export interface AiModelOption {
  id: string;
  label?: string;
  protocol?: AiProtocol;
}

/** 连接测试结果。 */
export interface AiConnectionTestView {
  ok: boolean;
  code: string | null;
  message: string;
  latency_ms: number;
  tested_at: string;
}

/** 个人 MCP 接入状态（token 仅生成/重置时返回明文）。 */
export interface McpAccessView {
  enabled: boolean;
  endpoint: string;
  has_token: boolean;
  token: string | null;
  token_hint: string | null;
  created_at: string | null;
  last_used_at: string | null;
}
