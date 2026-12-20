/**
 * 外部 AI 接入文案构造：MCP 配置片段、使用提示词与只读链接。
 * 纯函数便于单测，不把令牌硬编码进任何全局配置。
 */

/** MCP 配置文本入参。 */
export interface McpConfigTextInput {
  endpoint: string;
  token: string;
}

/** 构造可粘贴到 MCP 客户端的 JSON 配置片段。 */
export function buildMcpConfigText(input: McpConfigTextInput): string {
  return JSON.stringify(
    {
      mcpServers: {
        tripatlas: {
          type: 'http',
          url: input.endpoint,
          headers: { Authorization: `Bearer ${input.token}` },
        },
      },
    },
    null,
    2,
  );
}

/** MCP 提示词场景：从零生成首版 / 修改已有行程。 */
export type McpPromptMode = 'create' | 'edit';

/** MCP 使用提示词入参。 */
export interface McpPromptInput {
  /** 从零生成（首版）或修改已有行程；缺省为修改。 */
  mode?: McpPromptMode;
  planId: string;
  planTitle: string;
  endpoint: string;
  /** 用户附加要求（修改场景可包含场景指引 + 具体修改要求）。 */
  requirement?: string;
  /** 从零生成时的计划天数。 */
  days?: number;
}

/** 构造给已连接 MCP 的 AI 的使用提示词。 */
export function buildMcpPrompt(input: McpPromptInput): string {
  const mode: McpPromptMode = input.mode ?? 'edit';
  const requirement = (input.requirement ?? '').trim();
  const task = requirement || (mode === 'create' ? '（无，按计划基础信息合理规划即可）' : '（未填写，请先提醒我补充修改要求）');

  if (mode === 'create') {
    const daysText = input.days && input.days > 0 ? `共 ${input.days} 天，` : '';
    return [
      `请通过 TripAtlas MCP 服务（${input.endpoint}）为我的旅行《${input.planTitle}》（plan_id: ${input.planId}）从零生成一份完整行程，并提交为待审草稿。`,
      '步骤：',
      `1. 调用 get_trip（plan_id: ${input.planId}）读取计划基础信息（plan）与行程写作规范（guide）；若返回 has_active_trip 为 false，说明这是首版行程，请严格按计划资料和 guide 从零规划整份行程；`,
      `2. 按 plan、guide 和下面的要求生成完整的行程 JSON（${daysText}以 "v": 1 开头，包含 places、按顺序的 days 与 steps、每晚 night 等字段；不要写 HTML、不要写 meta/stays/segments/budget_items）；`,
      `3. 调用 create_draft 提交草稿（plan_id 使用上面的 id，trip 传完整的行程 JSON，base_version_id 填 get_trip 返回的 version_id，首版省略或 null）；`,
      '4. 调用 check_draft 确认冲突与改动摘要，并把返回的 review_path 发给我，由我到平台预览并确认采纳。',
      '要求：必须调用上述 TripAtlas MCP 工具完成生成和提交；不要只输出 HTML、代码块或整份 JSON；如果找不到这些工具，请提醒我先检查 MCP 客户端是否加载了配置。不要声称行程已经生效，也不要修改账单、成员或结算信息。',
      `我的要求：${task}`,
    ].join('\n');
  }

  return [
    `请通过 TripAtlas MCP 服务（${input.endpoint}）修改我的旅行《${input.planTitle}》（plan_id: ${input.planId}）。`,
    '步骤：',
    `1. 先调用 get_trip（plan_id: ${input.planId}）读取当前生效版本，记下返回的 version_id、编辑用的行程 JSON（trip）与写作规范（guide）；`,
    '2. 在保留完整行程结构（"v": 1 及未要求修改的步骤、id、地点、住宿、价格）的前提下，按下面的要求修改整份行程；只改要求涉及的部分；',
    '3. 调用 create_draft 提交草稿（plan_id 使用上面的 id，trip 传修改后的完整行程 JSON，base_version_id 填刚读取的 version_id）；',
    '4. 调用 check_draft 确认冲突与改动摘要，并把返回的 review_path 发给我，由我到平台预览并确认采纳。',
    '要求：必须调用上述 TripAtlas MCP 工具完成修改和提交；不要只输出 HTML、代码块或整份 JSON；如果找不到这些工具，请提醒我先检查 MCP 客户端是否加载了配置。不要声称行程已经生效，也不要修改账单、成员或结算信息。',
    `我的要求：${task}`,
  ].join('\n');
}

/** 构造公开的只读纯文本链接（由分享令牌授权）。 */
export function buildReadonlyLink(planId: string, token: string, origin: string): string {
  const base = origin.replace(/\/+$/, '');
  return `${base}/plan/${encodeURIComponent(planId)}/ai.txt?share=${encodeURIComponent(token)}`;
}
