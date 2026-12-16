/**
 * AI 提示词模板（模板生成页用）。
 * ---------------------------------------------------------------
 * 提示词里的「内容要求」「输出格式」必须与共享包的契约**逐字对齐**，
 * 否则 AI 产出的 HTML 会落到 降级通道。
 *
 * 8 个内容维度与 7 个校验维度是导入校验的固定口径。
 */

import { buildTripDataGuide } from '@tripatlas/shared/ai';

/** 使用步骤（不绑定具体外部 AI 产品）。 */
export const TEMPLATE_USAGE_STEPS: readonly string[] = [
  '打开任意可用的外部 AI 对话，粘贴「① 提示词」全文',
  '上传「② HTML 模板」文件，或将模板内容粘贴到对话中',
  '让 AI 只修改数据区（<!--TRIP-DATA:BEGIN--> 与 <!--TRIP-DATA:END--> 之间）的 JSON，骨架、样式与脚本保持不动',
  '把 AI 返回的完整单文件 HTML（或 JSON）保存下来，回到「④ 导回行程」导入',
];

/**
 * 提示词需要的计划字段（`Plan` / `PlanSummary` 的公共子集）。
 */
export interface PromptPlanInput {
  /** 计划名称。 */
  title: string;
  /** 出发地。 */
  origin: string;
  /** 目的地。 */
  destinations: string[];
  /** 出发日期。 */
  date_from?: string;
  /** 返回日期。 */
  date_to?: string;
  /** 出行人数。 */
  travelers: number;
  /** 预算下限（元）。 */
  budget_min?: number;
  /** 预算上限（元）。 */
  budget_max?: number;
  /** 偏好标签。 */
  preferences?: string[];
  /** 角色构成。 */
  member_roles?: string[];
  /** 住宿标准。 */
  accommodation_standard?: string;
  /** 备注与特殊需求。 */
  notes?: string;
}

/**
 * 生成提示词。
 *
 * @param plan 计划（基础信息）
 * @param extra 用户附加要求
 * @returns 提示词全文
 */
export function buildPrompt(plan: PromptPlanInput, extra = ''): string {
  const lines: string[] = [];

  lines.push('【角色与目标】');
  lines.push(
    '你是一位资深旅行规划师。请按下方「计划基础信息」与「内容要求」，产出一份**单文件 HTML** 行程规划。',
  );
  lines.push('');

  lines.push('【计划基础信息】');
  lines.push(`- 计划名称：${plan.title}`);
  lines.push(`- 出发地：${plan.origin || '（未填）'}`);
  lines.push(`- 目的地：${plan.destinations.join('、') || '（未填）'}`);
  lines.push(
    `- 出发日期：${plan.date_from ?? '（待定）'}\u3000返回日期：${plan.date_to ?? '（待定）'}`,
  );
  lines.push(`- 出行人数：${plan.travelers} 人${plan.member_roles?.length ? `（${plan.member_roles.join(' + ')}）` : ''}`);
  lines.push(
    `- 预算区间：${plan.budget_min ?? '未填'} – ${plan.budget_max ?? '未填'} 元`,
  );
  lines.push(`- 偏好：${plan.preferences?.join('、') || '（无）'}`);
  lines.push(`- 住宿标准：${plan.accommodation_standard || '（未填）'}`);
  if (plan.notes) {
    lines.push('- 备注与特殊需求：');
    lines.push(plan.notes);
  }
  lines.push('');

  lines.push('【TripData 内容要求（8 个内容维度，缺一不可）】');
  lines.push(buildTripDataGuide());
  lines.push('');
  lines.push('【行程安排口径】');
  lines.push('- 每天的 slots（上午 / 下午 / 晚上）必须按发生顺序写到当天每一段交通的起点与终点名称、以及每一个景点名称（用可辨识的完整名称，不要只写「出发」「前往」）；同一时段多处内容按先发生先写的顺序排列，并尽量写清时:分');
  lines.push('- 每天三餐齐全：meals 必须含 breakfast / lunch / dinner 各一条');
  lines.push('- 预算区间按实际物价与人数估算，住宿按 per_group，其余按 per_person；不确定的价格写明参考区间并标注「需现场确认」');
  lines.push('');

  lines.push('【输出格式】');
  lines.push('- 只输出一个**完整的单文件 HTML**（内联 CSS + JS + 数据区），不要分块、不要解释');
  lines.push('- 只修改数据区：`<!--TRIP-DATA:BEGIN ... -->` 与 `<!--TRIP-DATA:END-->` 之间的 JSON');
  lines.push('- 数据区 JSON 结构为 `{ "trip": { …TripData… } }`，键名与上述字段完全一致');
  lines.push('- 骨架、样式令牌（`:root` 里的 CSS 变量）、渲染器脚本**一字不改**');
  lines.push('- 不得删除 `data-sk` 标记、不得新增 HTML 元素、不得引入外部资源');
  lines.push('');

  lines.push('【用户附加要求】');
  lines.push(extra.trim() || '（无）');

  return lines.join('\n');
}

/** 常见错误提示（模板页「③ 契约附录」区）。 */
export const COMMON_MISTAKES: readonly string[] = [
  '改了骨架 / 删了 data-sk 标记 → 导入会判定为 P2 降级通道',
  '新增了未知的 CSS 变量名 → L3 令牌层只允许覆盖既有变量的值',
  '口碑的 place_key 不在地点字典里 → 命中 XREF_ORPHAN_RATING，进 L2 预检',
  '预算 low > high → 命中 NUM_LOW_GT_HIGH，进 L2 预检',
  '日期超出计划的出发/返回区间 → 命中 DATE_OUT_OF_PLAN_RANGE，进 L2 预检',
  '金额写成负数或带小数 → 命中 NUM_NEGATIVE_AMOUNT / NUM_FRACTION_YUAN',
  '枚举值写成自由文本（如 place.type = "castle"）→ 命中 ENUM_INVALID_PLACE_TYPE',
  '某天只写一段正文 / 漏写三餐 / 写成「全天自由活动」→ 交通段与景点归不进时段，会掉到「当天其他」',
  '预算项缺 id、id 重复或 node_key 不是当天实际行程节点 → 命中 STRUCT_MISSING_BUDGET_ID / STRUCT_DUPLICATE_BUDGET_ID / XREF_UNKNOWN_BUDGET_NODE，进 L2 预检',
  '预算项按「天 + 类别」合并粗条目、未绑定节点或未按当天时间轴排序 → 费用明细无法落到行程节点，请按节点拆分并排序',
  '飞机/公路/城际交通段缺少 transit_details → 命中 CONTENT_TRANSIT_MISSING_LONGHAUL 或 CONTENT_TRANSIT_MISSING',
  '交通段缺 id → 节点绑定与账单归集失去稳定引用，必须为每段写唯一 id',
];
