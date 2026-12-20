/**
 * 平台内 AI 生成：协议枚举、提示词与输出校验的唯一实现。
 *
 * 模型只产出 `TripData` 数据，不产出 HTML/CSS；校验通过后的载荷仍交给服务端
 * 草稿域净化与同源渲染器，AI 产物永远不直接写入真源。
 */
import {
  REMINDER_CATEGORIES,
  isBudgetCategory,
  isMealSlot,
  isPlaceType,
  isSegmentMode,
  isVerdict,
} from '../constants/enums.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { parseImport } from '../parser/index.js';
import { planDayNodes } from '../live/index.js';
import type { TripData } from '../types/index.js';

/** 支持的协议适配器。 */
export const AI_PROTOCOLS = ['openai_chat', 'anthropic_messages', 'gemini_generate'] as const;

/** 协议标识。 */
export type AiProtocol = (typeof AI_PROTOCOLS)[number];

/** 协议展示名（可用于用户界面）。 */
export const AI_PROTOCOL_LABELS: Readonly<Record<AiProtocol, string>> = {
  openai_chat: 'OpenAI 兼容',
  anthropic_messages: 'Anthropic',
  gemini_generate: 'Google Gemini',
};

export {
  normalizeAiReasoningEffort,
  resolveAiReasoningCapability,
  type AiReasoningCapability,
  type AiReasoningCapabilityInput,
  type AiReasoningEffortOption,
} from '../services/aiReasoning.js';

/** 凭据来源。 */
export const AI_GENERATION_SOURCES = ['personal', 'platform'] as const;

/** 凭据来源标识。 */
export type AiGenerationSource = (typeof AI_GENERATION_SOURCES)[number];

/** 输出与输入规模上限（服务端与界面共用）。 */
export const AI_GENERATION_LIMITS = {
  maxDays: 30,
  maxPlaces: 300,
  maxSegments: 500,
  maxBudgetItems: 300,
  maxMeals: 200,
  maxExtraRequirements: 2000,
  maxOutputChars: 600_000,
} as const;

/** 生成提示词所需的计划快照（只含计划资料，不含账目与成员身份）。 */
export interface PlatformPromptPlan {
  title: string;
  origin: string;
  destinations: string[];
  date_from: string | null;
  date_to: string | null;
  days: number;
  travelers: number;
  budget_min_yuan: number | null;
  budget_max_yuan: number | null;
  preferences: string[];
  member_roles: string[];
  accommodation_standard: string;
  must_visit: string[];
  avoid: string[];
  special_needs: string;
  notes: string;
}

/** 生成提示词入参。 */
export interface PlatformPromptInput {
  plan: PlatformPromptPlan;
  extra_requirements: string;
}

/** 基于当前行程整份改写的提示词入参。 */
export interface PlatformEditPromptInput {
  plan: PlatformPromptPlan;
  /** 基准版本号（仅用于提示词展示）。 */
  version_no: number;
  current_trip: Record<string, unknown>;
  extra_requirements: string;
}

/** 生成输出中的提示项（形状与草稿 issues 对齐）。 */
export interface AiOutputIssue {
  code: string;
  message: string;
  fields?: string[];
}

/** 输出校验结果。 */
export type AiOutputValidation =
  | { ok: true; payload: TripData; issues: AiOutputIssue[] }
  | { ok: false; message: string };

/** 生成提示词（只要求 JSON 数据块，不要求模型重写页面）。 */
export function buildPlatformGenerationPrompt(input: PlatformPromptInput): string {
  const { plan } = input;
  const dates =
    plan.date_from && plan.date_to
      ? `${plan.date_from} 至 ${plan.date_to}`
      : `日期待定（共 ${plan.days} 天）`;
  const budget =
    plan.budget_min_yuan !== null || plan.budget_max_yuan !== null
      ? `${plan.budget_min_yuan ?? '未填'}–${plan.budget_max_yuan ?? '未填'} 元`
      : '未填';
  const lines: string[] = [];

  lines.push('你是资深旅行规划师。请只输出一份符合下方数据契约的 JSON 行程数据，不要输出 HTML、CSS、Markdown 代码围栏或解释。');
  lines.push('');
  lines.push('【计划资料】');
  lines.push(`- 计划名称：${plan.title}`);
  lines.push(`- 出发地：${plan.origin || '（未填）'}`);
  lines.push(`- 目的地：${plan.destinations.join('、') || '（未填）'}`);
  lines.push(`- 行程日期：${dates}`);
  lines.push(`- 行程天数：${plan.days} 天（必须正好输出 ${plan.days} 个行程日：day_no 从 1 到 ${plan.days}）`);
  lines.push(`- 出行人数：${plan.travelers} 人`);
  lines.push(`- 预算区间：${budget}`);
  lines.push(`- 偏好标签：${plan.preferences.join('、') || '（无）'}`);
  lines.push(`- 角色构成：${plan.member_roles.join(' + ') || '（无）'}`);
  lines.push(`- 住宿标准：${plan.accommodation_standard || '（未填）'}`);
  lines.push(`- 必去：${plan.must_visit.join('、') || '（无）'}`);
  lines.push(`- 避开：${plan.avoid.join('、') || '（无）'}`);
  if (plan.special_needs) lines.push(`- 特殊需求：${plan.special_needs}`);
  if (plan.notes) lines.push(`- 备注：${plan.notes}`);
  if (input.extra_requirements.trim()) {
    lines.push('');
    lines.push('【补充要求】');
    lines.push(input.extra_requirements.trim());
  }
  lines.push('');
  lines.push('【输出格式】');
  lines.push('只输出一个 JSON 对象：{"trip": { ...TripData... }}。不要用代码围栏，不要写任何额外说明。');
  lines.push(buildTripDataGuide());
  return lines.join('\n');
}

/**
 * TripData 的数据格式与字段口径说明（平台 AI 与外部 MCP 共用）。
 *
 * 只描述数据结构与口径，不规定输出形态（平台 AI 直接回 JSON、MCP 走 create_draft / create_version / adopt_draft）。
 */
export function buildTripDataGuide(): string {
  const lines: string[] = [];
  lines.push(`contract_version 写 "${CONTRACT_VERSION}"，renderer_version 写 "${RENDERER_VERSION}"。`);
  lines.push('TripData 顶层字段必须齐全：contract_version、renderer_version、title、meta、overview、stays、reminders、days、places、place_infos、ratings、meals、segments、transit_details、budget_items。');
  lines.push('不要包含任何账单、费用流水、结算、成员名单或账目字段；预算只放 budget_items（行程估算）。');
  lines.push('');
  lines.push('【字段与口径】');
  lines.push('- meta：travelers / origin / destinations / date_from / date_to / days / nights；日期未知时留空字符串。');
  lines.push('- overview：kpis（label/value/hint 三字段，value 用可读文本）、route（name/kind=origin|city|home）、decisions（字符串数组）。');
  lines.push('- stays[]：city（住宿城市）、nights（晚数，非负整数）、area（住宿区域）、price_range（价格区间文本）、reason（选址理由）、hotels（酒店名数组，可空）。');
  lines.push('- reminders[]：category（只用 订票时机 / 避寒 / 穿衣 / 关键节点 / 风险 / 吃食）、content。');
  lines.push('- days[]：day_no、date（日期确定时 YYYY-MM-DD）、title（当天主题，不要重复日期）、place_keys、slots（morning/afternoon/evening 三段都必须是非空字符串，按发生顺序写清交通与景点）、meal_ids、note。');
  lines.push('- places[]：key（行程内唯一）、name、type（spot|hotel|air|city|road|food）、address、open_note；有把握时才给 lat/lng，且必须显式写 crs（gcj02 或 wgs84），不确定就省略经纬度，禁止猜测坐标。');
  lines.push('- place_infos{}：以地点 key 为键，值含 desc / food / guide_url / ticket_note / dress_note。');
  lines.push('- ratings{}：以地点 key 为键，值含 place_key / score / platform / ticket / duration / verdict（只用 必去 / 值得去 / 可跳过）/ evidence / risk_flag。');
  lines.push('- meals{}：以唯一 id 为键，值含 id / day_no / slot（breakfast|lunch|dinner）/ text；每天尽量三餐齐全。');
  lines.push('- segments[]：id（行程内唯一）、day_no、mode（air|road|city|walk|within）、from_key、to_key、how、duration、cost_text、alert；地点 key 必须存在，线路标题由起点 → 终点自动生成。');
  lines.push('- transit_details{}：ref 形如 `{day_no}|{from_key}>{to_key}`，值含 line / first_last / ticket_channel；城市交通与长途段（city/air/road）应给出可查班线明细，walk/within 可省略。');
  lines.push('- budget_items[]：id（必填，行程内唯一，如 b1、b2）、day_no、category（城际交通|住宿|当地交通|门票|餐饮）、item、low、high（单位元，非负整数且 low <= high）、note、count_basis（per_person|per_group|per_item）、node_key（必填，必须是当天实际行程节点 key：d{day_no}-meal-{breakfast|lunch|dinner} / d{day_no}-slot-{morning|afternoon|evening} / d{day_no}-seg-{segment.id} / d{day_no}-spot-{place_key}）。');
  lines.push('- budget_items 按实际行程节点拆分（每个景点、每段交通、每餐、住宿等可分别成项），禁止按“天 + 类别”合并粗条目；按 day_no 升序、同一天内按当天节点时间轴顺序排列；住宿按 per_group，其余通常按 per_person。');
  lines.push('- 班次、票价、开放时间等不确定信息写入 note 或 alert 标注「需现场确认」，不要编造精确到分的价格。');
  return lines.join('\n');
}

/**
 * 基于当前行程的整份改写提示词。
 *
 * 以当前版本为基准，要求模型返回完整同结构 TripData；未要求改动的天数尽量保留，
 * 避免模型只返回局部片段导致整份草稿缺少行程日。
 */
export function buildPlatformEditPrompt(input: PlatformEditPromptInput): string {
  const { plan } = input;
  const base = buildPlatformGenerationPrompt({ plan, extra_requirements: '' });
  const formatIndex = base.indexOf('【输出格式】');
  const formatSpec = formatIndex >= 0 ? base.slice(formatIndex) : '';
  const dates =
    plan.date_from && plan.date_to
      ? `${plan.date_from} 至 ${plan.date_to}`
      : `日期待定（共 ${plan.days} 天）`;
  const requirement = input.extra_requirements.trim() || '在不改变整体结构的前提下优化行程安排。';
  const lines: string[] = [];
  lines.push(
    '你是资深旅行规划师，正在修改一份已有行程。请以【当前行程】为基准，按【修改要求】调整，未要求修改的内容尽量保持原样。只输出完整的 JSON 行程数据，不要输出 HTML、Markdown 代码围栏或解释。',
  );
  lines.push('');
  lines.push('【计划资料】');
  lines.push(`- 计划名称：${plan.title}`);
  lines.push(`- 出发地：${plan.origin || '（未填）'}`);
  lines.push(`- 目的地：${plan.destinations.join('、') || '（未填）'}`);
  lines.push(`- 行程日期：${dates}`);
  lines.push(`- 行程天数：${plan.days} 天`);
  lines.push(`- 出行人数：${plan.travelers} 人`);
  lines.push('');
  lines.push(`【当前行程（基准版本 v${input.version_no}）】`);
  lines.push(JSON.stringify(input.current_trip));
  lines.push('');
  lines.push('【修改要求】');
  lines.push(requirement);
  lines.push('');
  lines.push('【改写约束】');
  lines.push(`- 必须以基准版本为基础整份返回完整 TripData，包含全部 ${plan.days} 个行程日（day_no 1 到 ${plan.days}），不得只返回改动部分。`);
  lines.push('- 未在修改要求中提及的行程日、地点、交通、餐食、住宿、预算与提醒尽量保留原内容与 key；已有预算项保留原 id，新增预算项分配未占用的新 id。');
  lines.push('- 如果修改导致地点或交通引用变化，必须同步维护 days / places / segments / meals / ratings / transit_details 的引用完整性。');
  lines.push('- 不要包含任何账单、费用流水、结算、成员名单或账目字段。');
  lines.push('');
  if (formatSpec) lines.push(formatSpec);
  return lines.join('\n');
}

/** 取对象（非数组）。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 从任意文本中扫描出第一个完整 JSON 对象（跳过字符串内的花括号）。 */
function extractFirstJsonObject(text: string): string | null {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (start < 0) {
      if (ch === '{') {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 解析模型返回的候选 JSON（允许代码围栏与前后说明）。 */
function parseCandidate(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  const candidates: string[] = [cleaned];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const scanned = extractFirstJsonObject(cleaned);
  if (scanned) candidates.push(scanned);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const record = asRecord(parsed);
      if (record) return record;
    } catch {
      // 尝试下一种包裹形式。
    }
  }
  return null;
}

const ALLOWED_TRIP_KEYS = new Set([
  'contract_version',
  'renderer_version',
  'title',
  'meta',
  'overview',
  'stays',
  'reminders',
  'days',
  'places',
  'place_infos',
  'ratings',
  'meals',
  'segments',
  'transit_details',
  'budget_items',
]);

const LEDGER_KEYS = new Set([
  'amount',
  'amount_cny',
  'balances',
  'due',
  'expenses',
  'members',
  'net',
  'paid',
  'payer',
  'payer_id',
  'participants',
  'receipts',
  'settlement',
  'settlements',
  'shares',
  'split_mode',
  'transfers',
]);

/** 解析并校验模型输出；不合法时返回可展示的失败原因。 */
export function parseGenerationOutput(
  raw: string,
  options: { plan: PlatformPromptPlan },
): AiOutputValidation {
  const { plan } = options;
  if (raw.length > AI_GENERATION_LIMITS.maxOutputChars) {
    return { ok: false, message: '模型返回内容过长，未生成草稿。' };
  }
  const wrapper = parseCandidate(raw);
  if (!wrapper) return { ok: false, message: '模型返回的内容不是合法 JSON，未生成草稿。' };
  const rawTrip = asRecord(wrapper['trip']) ?? wrapper;
  const issues: AiOutputIssue[] = [];

  // 先做顶层白名单清洗：未知字段与记账域字段不进入契约；记账字段保留给草稿域统一剥离并提示。
  const trip: Record<string, unknown> = {};
  const droppedUnknown: string[] = [];
  for (const [key, value] of Object.entries(rawTrip)) {
    if (ALLOWED_TRIP_KEYS.has(key) || LEDGER_KEYS.has(key)) trip[key] = value;
    else droppedUnknown.push(key);
  }
  if (droppedUnknown.length > 0) {
    issues.push({
      code: 'UNKNOWN_FIELDS_DROPPED',
      message: `已忽略契约外字段：${droppedUnknown.slice(0, 8).join('、')}`,
      fields: droppedUnknown,
    });
  }

  const days = trip['days'];
  if (!Array.isArray(days) || days.length === 0) {
    return { ok: false, message: '模型返回的行程日列表为空，未生成草稿。' };
  }
  if (days.length !== plan.days) {
    return { ok: false, message: `模型返回的行程天数为 ${days.length} 天，与计划的 ${plan.days} 天不一致。` };
  }
  if (days.length > AI_GENERATION_LIMITS.maxDays) {
    return { ok: false, message: `行程天数超过上限（${AI_GENERATION_LIMITS.maxDays} 天）。` };
  }

  const seenDays = new Set<number>();
  for (const rawDay of days) {
    const day = asRecord(rawDay);
    if (!day) return { ok: false, message: '行程日格式不正确。' };
    const dayNo = day['day_no'];
    if (typeof dayNo !== 'number' || !Number.isInteger(dayNo) || dayNo < 1 || dayNo > plan.days) {
      return { ok: false, message: '行程日的 day_no 不连续或越界。' };
    }
    if (seenDays.has(dayNo)) return { ok: false, message: `行程日 day_no=${dayNo} 重复。` };
    seenDays.add(dayNo);
    if (typeof day['title'] !== 'string' || !day['title'].trim()) {
      return { ok: false, message: `第 ${dayNo} 天缺少标题。` };
    }
    const slots = asRecord(day['slots']);
    if (
      !slots ||
      typeof slots['morning'] !== 'string' ||
      !slots['morning'].trim() ||
      typeof slots['afternoon'] !== 'string' ||
      !slots['afternoon'].trim() ||
      typeof slots['evening'] !== 'string' ||
      !slots['evening'].trim()
    ) {
      return { ok: false, message: `第 ${dayNo} 天缺少完整的上午 / 下午 / 晚上安排。` };
    }
    if (!Array.isArray(day['place_keys'])) {
      return { ok: false, message: `第 ${dayNo} 天的地点列表格式不正确。` };
    }
  }
  for (let n = 1; n <= plan.days; n += 1) {
    if (!seenDays.has(n)) return { ok: false, message: `行程日编号不完整：缺少第 ${n} 天。` };
  }

  // 坐标：必须有显式 crs；缺标记或非法值直接移除坐标，杜绝“按 GCJ-02 原样接收”的偏移风险。
  const places = Array.isArray(trip['places']) ? trip['places'] : [];
  if (places.length > AI_GENERATION_LIMITS.maxPlaces) {
    return { ok: false, message: `地点数量超过上限（${AI_GENERATION_LIMITS.maxPlaces} 个）。` };
  }
  let droppedCoordinates = 0;
  const cleanedPlaces: unknown[] = [];
  for (const rawPlace of places) {
    const place = asRecord(rawPlace);
    if (!place) return { ok: false, message: '地点格式不正确。' };
    if (typeof place['key'] !== 'string' || !place['key'].trim()) {
      return { ok: false, message: '地点缺少 key。' };
    }
    if (typeof place['name'] !== 'string' || !place['name'].trim()) {
      return { ok: false, message: `地点 ${place['key']} 缺少名称。` };
    }
    if (!isPlaceType(place['type'])) {
      return { ok: false, message: `地点「${String(place['name'])}」的类型不合法。` };
    }
    const copy = { ...place };
    const hasLat = copy['lat'] !== undefined && copy['lat'] !== null;
    const hasLng = copy['lng'] !== undefined && copy['lng'] !== null;
    if (hasLat || hasLng) {
      const lat = copy['lat'];
      const lng = copy['lng'];
      const crs = typeof copy['crs'] === 'string' ? copy['crs'].toLowerCase().replace(/[-_\s]/g, '') : '';
      const validCrs = crs === 'gcj02' || crs === 'wgs84';
      const validNumbers =
        typeof lat === 'number' &&
        typeof lng === 'number' &&
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180;
      if (validCrs && validNumbers) {
        copy['crs'] = crs;
      } else {
        delete copy['lat'];
        delete copy['lng'];
        delete copy['crs'];
        droppedCoordinates += 1;
      }
    } else if (copy['crs'] !== undefined) {
      delete copy['crs'];
    }
    cleanedPlaces.push(copy);
  }
  if (droppedCoordinates > 0) {
    issues.push({
      code: 'COORDINATES_DROPPED',
      message: `有 ${droppedCoordinates} 个地点缺少合法坐标系或经纬度，已移除坐标，仅保留地点信息`,
      fields: ['places'],
    });
  }
  trip['places'] = cleanedPlaces;

  // 模型偶尔会引用未在 places 中定义的地点键；生成阶段自动忽略这些悬空引用，
  // 而不是让整次生成因为交叉引用校验失败。
  const definedPlaceKeys = new Set<string>();
  for (const rawPlace of cleanedPlaces) {
    const place = asRecord(rawPlace);
    const key = place?.['key'];
    if (typeof key === 'string' && key !== '') definedPlaceKeys.add(key);
  }
  const removedPlaceRefs: string[] = [];
  const normalizedDays = days.map((rawDay) => {
    const day = rawDay as Record<string, unknown>;
    const refs = Array.isArray(day['place_keys']) ? day['place_keys'] : [];
    const kept: string[] = [];
    for (const ref of refs) {
      if (typeof ref === 'string' && definedPlaceKeys.has(ref)) kept.push(ref);
      else removedPlaceRefs.push(String(ref));
    }
    return { ...day, place_keys: kept };
  });
  if (removedPlaceRefs.length > 0) {
    issues.push({
      code: 'XREF_UNKNOWN_PLACE_REMOVED',
      message: `已忽略未定义的地点引用：${removedPlaceRefs.slice(0, 8).join('、')}`,
      fields: ['days.place_keys'],
    });
  }

  const segments = Array.isArray(trip['segments']) ? trip['segments'] : [];
  if (segments.length > AI_GENERATION_LIMITS.maxSegments) {
    return { ok: false, message: `交通段数量超过上限（${AI_GENERATION_LIMITS.maxSegments} 条）。` };
  }
  for (const rawSegment of segments) {
    const seg = asRecord(rawSegment);
    if (!seg) return { ok: false, message: '交通段格式不正确。' };
    if (!isSegmentMode(seg['mode'])) return { ok: false, message: '交通段的交通方式不合法。' };
    if (typeof seg['day_no'] !== 'number' || !Number.isInteger(seg['day_no'])) {
      return { ok: false, message: '交通段缺少合法归属日。' };
    }
  }
  const keptSegments: unknown[] = [];
  const droppedSegments: string[] = [];
  for (const rawSegment of segments) {
    const seg = rawSegment as Record<string, unknown>;
    const fromKey = seg['from_key'];
    const toKey = seg['to_key'];
    if (
      typeof fromKey === 'string' &&
      typeof toKey === 'string' &&
      definedPlaceKeys.has(fromKey) &&
      definedPlaceKeys.has(toKey)
    ) {
      keptSegments.push(rawSegment);
    } else {
      droppedSegments.push(`${String(fromKey ?? '')} → ${String(toKey ?? '')}`);
    }
  }
  if (droppedSegments.length > 0) {
    issues.push({
      code: 'XREF_UNKNOWN_SEGMENT_REMOVED',
      message: `已忽略起终点未定义的交通段：${droppedSegments.slice(0, 6).join('、')}`,
      fields: ['segments'],
    });
  }
  trip['segments'] = keptSegments;

  const budgetItems = Array.isArray(trip['budget_items']) ? trip['budget_items'] : [];
  if (budgetItems.length > AI_GENERATION_LIMITS.maxBudgetItems) {
    return { ok: false, message: `预算项数量超过上限（${AI_GENERATION_LIMITS.maxBudgetItems} 条）。` };
  }
  const seenBudgetIds = new Set<string>();
  for (const rawItem of budgetItems) {
    const item = asRecord(rawItem);
    if (!item) return { ok: false, message: '预算项格式不正确。' };
    const budgetId = typeof item['id'] === 'string' ? item['id'].trim() : '';
    if (budgetId === '') return { ok: false, message: '预算项缺少必填 id。' };
    if (seenBudgetIds.has(budgetId)) return { ok: false, message: `预算项 id「${budgetId}」重复。` };
    seenBudgetIds.add(budgetId);
    if (typeof item['node_key'] !== 'string' || item['node_key'].trim() === '') {
      return { ok: false, message: `预算项「${budgetId}」缺少必填 node_key。` };
    }
    if (!isBudgetCategory(item['category'])) return { ok: false, message: '预算类别不合法。' };
    const low = item['low'];
    const high = item['high'];
    if (
      typeof low !== 'number' ||
      typeof high !== 'number' ||
      !Number.isInteger(low) ||
      !Number.isInteger(high) ||
      low < 0 ||
      high < low
    ) {
      return { ok: false, message: '预算金额必须是非负整数（元），且节俭价不高于舒适价。' };
    }
    if (typeof item['day_no'] !== 'number' || !Number.isInteger(item['day_no'])) {
      return { ok: false, message: '预算项缺少合法归属日。' };
    }
  }
  trip['budget_items'] = budgetItems;

  const meals = asRecord(trip['meals']);
  if (meals) {
    const mealEntries = Object.entries(meals);
    if (mealEntries.length > AI_GENERATION_LIMITS.maxMeals) {
      return { ok: false, message: `餐食数量超过上限（${AI_GENERATION_LIMITS.maxMeals} 条）。` };
    }
    for (const [id, rawMeal] of mealEntries) {
      const meal = asRecord(rawMeal);
      if (!meal || !isMealSlot(meal['slot'])) return { ok: false, message: `餐食 ${id} 的时段不合法。` };
    }
  }
  const ratings = asRecord(trip['ratings']);
  if (ratings) {
    for (const [key, rawRating] of Object.entries(ratings)) {
      const rating = asRecord(rawRating);
      if (!rating) return { ok: false, message: `口碑 ${key} 格式不正确。` };
      if (rating['verdict'] !== undefined && !isVerdict(rating['verdict'])) {
        return { ok: false, message: `口碑 ${key} 的取舍必须是 必去 / 值得去 / 可跳过。` };
      }
    }
  }

  const reminders = Array.isArray(trip['reminders']) ? trip['reminders'] : [];
  const normalizedRatings: Record<string, unknown> = {};
  const removedRatings: string[] = [];
  if (ratings) {
    for (const [key, rawRating] of Object.entries(ratings)) {
      const rating = rawRating as Record<string, unknown>;
      const placeRef =
        typeof rating['place_key'] === 'string' && rating['place_key'] !== '' ? rating['place_key'] : key;
      if (definedPlaceKeys.has(placeRef)) normalizedRatings[key] = rawRating;
      else removedRatings.push(key);
    }
  }
  if (removedRatings.length > 0) {
    issues.push({
      code: 'XREF_ORPHAN_RATING_REMOVED',
      message: `已忽略未关联有效地点的口碑：${removedRatings.slice(0, 8).join('、')}`,
      fields: ['ratings'],
    });
  }
  for (const rawReminder of reminders) {
    const reminder = asRecord(rawReminder);
    if (!reminder) return { ok: false, message: '提醒格式不正确。' };
    if (
      typeof reminder['category'] !== 'string' ||
      !(REMINDER_CATEGORIES as readonly string[]).includes(reminder['category'])
    ) {
      return { ok: false, message: `提醒分类不合法：${String(reminder['category'] ?? '')}` };
    }
    if (typeof reminder['content'] !== 'string') {
      return { ok: false, message: '提醒必须包含 content。' };
    }
  }

  const overview = asRecord(trip['overview']);
  const metaInput = asRecord(trip['meta']) ?? {};
  const nights = Math.max(0, plan.days - 1);
  const meta = {
    ...metaInput,
    travelers: plan.travelers,
    origin: plan.origin,
    destinations: plan.destinations,
    date_from: plan.date_from ?? '',
    date_to: plan.date_to ?? '',
    days: plan.days,
    nights,
  };
  const title = typeof trip['title'] === 'string' && trip['title'].trim() ? trip['title'].trim() : plan.title;

  const candidate: Record<string, unknown> = {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title,
    meta,
    overview: overview ?? { kpis: [], route: [], decisions: [] },
    stays: Array.isArray(trip['stays']) ? trip['stays'] : [],
    reminders,
    days: normalizedDays,
    places: cleanedPlaces,
    place_infos: asRecord(trip['place_infos']) ?? {},
    ratings: normalizedRatings,
    meals: meals ?? {},
    segments: keptSegments,
    transit_details: asRecord(trip['transit_details']) ?? {},
    budget_items: budgetItems,
  };
  // 记账域字段若被模型塞进行程，交给草稿域的净化入口统一剥离并产生提示。
  for (const key of LEDGER_KEYS) {
    if (key in trip) candidate[key] = trip[key];
  }

  // 预算项的归属日或节点键可能指向不存在的行程节点；清理后再进入导入校验。
  const validDayNos = new Set<number>();
  const nodeKeysByDay = new Map<number, Set<string>>();
  for (const rawDay of normalizedDays) {
    const day = rawDay as Record<string, unknown>;
    const dayNo = day['day_no'];
    if (typeof dayNo !== 'number' || !Number.isInteger(dayNo)) continue;
    validDayNos.add(dayNo);
    const nodes = planDayNodes(
      candidate as unknown as Parameters<typeof planDayNodes>[0],
      rawDay as unknown as Parameters<typeof planDayNodes>[1],
    );
    nodeKeysByDay.set(dayNo, new Set(nodes.map((node) => node.key)));
  }
  const sanitizedBudgetItems: unknown[] = [];
  const droppedBudgetIds: string[] = [];
  const clearedBudgetNodes: string[] = [];
  for (const rawItem of budgetItems) {
    const item = rawItem as Record<string, unknown>;
    const dayNo = item['day_no'] as number;
    if (!validDayNos.has(dayNo)) {
      droppedBudgetIds.push(String(item['id'] ?? ''));
      continue;
    }
    const nodeKey = item['node_key'] as string;
    if (!nodeKeysByDay.get(dayNo)?.has(nodeKey)) {
      sanitizedBudgetItems.push({ ...item, node_key: '' });
      clearedBudgetNodes.push(`${String(item['id'] ?? '')}（${nodeKey}）`);
    } else {
      sanitizedBudgetItems.push(rawItem);
    }
  }
  if (droppedBudgetIds.length > 0) {
    issues.push({
      code: 'XREF_INVALID_BUDGET_DAY_REMOVED',
      message: `已忽略归属日无效的预算项：${droppedBudgetIds.slice(0, 8).join('、')}`,
      fields: ['budget_items.day_no'],
    });
  }
  if (clearedBudgetNodes.length > 0) {
    issues.push({
      code: 'XREF_UNKNOWN_BUDGET_NODE_CLEARED',
      message: `已清除预算项的无效节点引用：${clearedBudgetNodes.slice(0, 8).join('、')}`,
      fields: ['budget_items.node_key'],
    });
  }
  candidate['budget_items'] = sanitizedBudgetItems;
  trip['budget_items'] = sanitizedBudgetItems;

  const parsed = parseImport(JSON.stringify({ trip: candidate }));
  if (!parsed.recognizable || parsed.level === 'L3' || parsed.level === 'L2' || !parsed.payload?.trip) {
    const firstBlocking = parsed.issues.find((issue) => issue.severity === 'blocking');
    return { ok: false, message: firstBlocking?.message ?? '模型返回的行程未通过结构校验。' };
  }
  const payload = parsed.payload.trip;
  return { ok: true, payload, issues };
}
