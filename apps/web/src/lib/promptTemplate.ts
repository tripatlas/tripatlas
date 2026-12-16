/**
 * AI 提示词模板（模板生成页用）。
 * ---------------------------------------------------------------
 * 提示词里的「内容要求」「输出格式」必须与共享包的契约**逐字对齐**，
 * 否则 AI 产出的 HTML 会落到 降级通道。
 *
 * 8 个内容维度与 7 个校验维度是导入校验的固定口径。
 */

/** 目标 AI 平台。 */
export type AiPlatform = 'claude' | 'cursor' | 'chatgpt';

/** 平台展示名。 */
export const AI_PLATFORM_LABELS: Readonly<Record<AiPlatform, string>> = {
  claude: 'Claude',
  cursor: 'Cursor',
  chatgpt: 'ChatGPT',
};

/** 分平台操作指引（3 步）。 */
export const AI_PLATFORM_STEPS: Readonly<Record<AiPlatform, string[]>> = {
  claude: [
    '新建对话，粘贴「① 提示词」全文',
    '上传「② 单文件 .html 模板」作为附件',
    '让 AI 只修改 HTML 数据区（<!--TRIP-DATA:BEGIN--> 与 <!--TRIP-DATA:END--> 之间），其余部分一字不动',
  ],
  cursor: [
    '把模板 .html 放进项目根目录',
    '新建对话，粘贴「① 提示词」',
    '让 AI 编辑数据区 JSON，然后打开 .html 检查效果',
  ],
  chatgpt: [
    '新建对话，粘贴「① 提示词」全文',
    '把模板 .html 内容贴在对话末尾（或用「上传文件」）',
    '让 AI 返回完整的单文件 HTML，保存为 .html 后回到 App 导入',
  ],
};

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

  lines.push('【内容要求（8 个维度，缺一不可）】');
  lines.push('1. 地点 places[]：key / name / lat / lng / crs（坐标系）/ type / address / open_note');
  lines.push('2. 地点补充 place_infos{}：desc / food / guide_url / ticket_note / dress_note');
  lines.push(
    '3. 每日安排 days[]：day_no / date / title / place_keys / slots(上午·下午·晚上，按发生顺序写清当天所有交通段与景点) / meal_ids / note',
  );
  lines.push('4. 餐食 meals{}：id / day_no / slot / text（每天 3 餐）');
  lines.push('5. 交通段 segments[]：day_no / mode / from_key / to_key / name / how / duration / cost_text / alert');
  lines.push('6. 公交/班线明细 transit_details{}：ref（形如 `3|from_key>to_key`）/ line / first_last / ticket_channel');
  lines.push('7. 口碑 ratings{}：place_key / score / platform / ticket / duration / verdict（必去·值得去·可跳过）/ evidence / risk_flag');
  lines.push('8. 预算估算 budget_items[]：day_no / category（机票·住宿·当地交通·门票·餐饮）/ item / low / high / note / count_basis');
  lines.push('另有总览 overview（kpis / route / decisions）、住宿分站 stays[]、特别提醒 reminders[]。');
  lines.push('');

  lines.push('【口径要求】');
  lines.push('- 坐标默认使用中国常用地图坐标（crs 写 "gcj02"），取值范围经纬 -90~90 / -180~180');
  lines.push('- 每个地点必须声明 crs："gcj02" 为默认；若使用 WGS-84 坐标必须显式写 "wgs84"，平台会在入口转换；未标注按 "gcj02" 处理');
  lines.push('- 口碑取舍只用三值枚举：必去 / 值得去 / 可跳过');
  lines.push('- 预算 low/high 单位为**元**，且恒有 low ≤ high');
  lines.push('- 住宿类预算按「间」计价（per_group），不随人数翻倍；其余按「人」计价（per_person）');
  lines.push('- 金额、班次、门票等不确定的信息必须标注「需现场确认」');
  lines.push('- 不得凭空编造精确到分的票价；宁可写区间并标注参考值');
  lines.push(
    '- 每天的 slots（上午 / 下午 / 晚上）必须按发生顺序写到当天每一段交通的起点与终点名称、以及每一个景点名称（用可辨识的完整名称，不要只写「出发」「前往」）；同一时段多处内容按先发生先写的顺序排列，并尽量写清时:分',
  );
  lines.push('- 每天三餐齐全：meals 必须含 breakfast / lunch / dinner 各一条');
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
];
