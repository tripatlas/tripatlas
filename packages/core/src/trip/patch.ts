/**
 * 行程局部编辑：AI 不再回吐整份行程，而是只输出一组 `TripOp`（JSON 补丁）。
 * 输入侧只发送与修改要求相关的「切片」（涉及天 + 相关地点 + 全量住宿/预算摘要），
 * 由 `applyTripOps` + `validateTrip` + `compileTrip` 确定性应用并校验。
 */
import { flattenAiPrompt, type AiLayeredPrompt } from '../services/aiProtocol.js';
import { compileTrip, type CompileTripResult } from './compile.js';
import { applyTripOps, TripOpError, TripOpScopeError, type TripOp } from './ops.js';
import { checkTripInEditScope, normalizeTripEditScope } from './scope.js';
import { extractJsonArray, extractJsonObject, formatTripIssues, type ParseTripFailure } from './parse.js';
import { planLines, type TripPromptInput } from './prompt.js';
import type { Trip, TripCoords, TripDay, TripEditScope, TripPlace } from './types.js';
import { mergeTripIssues } from './diagnostics.js';
import { normalizeTripCoords, validateTrip } from './validate.js';
import { validateTripData } from './validation/validate.js';
import type { TripIssue } from './validate.js';

export interface TripPatchPromptInput {
  plan: TripPromptInput['plan'];
  version_no: number;
  current_trip: Trip;
  extra_requirements?: string;
  /** 本次修改范围；缺省按修改要求推断（兼容旧调用）。 */
  scope?: TripEditScope;
}

export interface TripEditSlice {
  title: string;
  /** 决策要点（overview 摘要）；没有时省略。 */
  summary?: string[];
  /** 全部提醒；追加提醒请用 addReminder，不要覆盖整组。 */
  reminders?: Trip['reminders'];
  /** 额外开销（预算项来源之一）；修改预算时需可见，缺省不输出。 */
  extras?: Trip['extras'];
  /** 本次修改范围（仅显式传入时输出）。 */
  scope?: TripEditScope;
  /** 本次随提示词发送给模型的天数（1 起）。 */
  related_days: number[];
  days: TripDay[];
  places: Record<string, TripPlace>;
  /** 全部晚次的住宿摘要，保证模型知道跨天链条。 */
  nights: Array<{ day_no: number; area: string; area_name: string; hotel?: string; hotel_name?: string }>;
  budget: {
    low: number;
    high: number;
    per_person: number;
    status: string;
    message: string;
    by_category: Array<{ category: string; count: number; low: number; high: number; avg: number }>;
  };
}

/** 把修改范围转成给模型看的中文说明。 */
export function describeTripEditScope(scope: TripEditScope | undefined, dayCount: number): string {
  const normalized = normalizeTripEditScope(scope);
  if (normalized.kind === 'days') {
    const days = normalized.day_nos.filter((n) => n >= 1 && n <= dayCount);
    if (days.length > 0) {
      return `只修改第 ${days.join('、')} 天（可在所选日期范围内按需重排、合并或拆分天数，具体以你返回的方案为准；其余天与全局字段保持不变）`;
    }
  }
  return '修改整份行程（可增删或重排天数）';
}

const CN_NUM: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function mentionedDays(text: string, dayCount: number): number[] {
  const found = new Set<number>();
  for (const m of text.matchAll(/(?:第\s*(\d+)\s*天|(?<![A-Za-z])[dD](\d+)(?!\d)|[Dd]ay\s*(\d+))/g)) {
    const n = Number(m[1] ?? m[2] ?? m[3]);
    if (Number.isInteger(n) && n >= 1 && n <= dayCount) found.add(n);
  }
  for (const m of text.matchAll(/第([一二两三四五六七八九十]{1,3})天/g)) {
    const raw = m[1] ?? '';
    let n = 0;
    if (raw === '十') n = 10;
    else if (raw.startsWith('十')) n = 10 + (CN_NUM[raw[1] ?? ''] ?? 0);
    else if (raw.includes('十')) {
      const [tens, ones] = raw.split('十');
      n = (CN_NUM[tens ?? ''] ?? 1) * 10 + (ones ? CN_NUM[ones] ?? 0 : 0);
    } else n = CN_NUM[raw] ?? 0;
    if (n >= 1 && n <= dayCount) found.add(n);
  }
  return [...found].sort((a, b) => a - b);
}

/** 按修改范围（或旧逻辑：按修改要求）挑选相关天与地点，构建精简编辑切片。 */
export function sliceTripForEdit(
  trip: Trip,
  plan: TripPromptInput['plan'],
  requirements: string,
  scope?: TripEditScope,
): TripEditSlice {
  const text = requirements ?? '';
  const normalizedScope = scope ? normalizeTripEditScope(scope) : null;
  const selected = new Set<number>();
  if (normalizedScope?.kind === 'days') {
    for (const dayNo of normalizedScope.day_nos) {
      if (dayNo >= 1 && dayNo <= trip.days.length) selected.add(dayNo);
    }
  } else if (normalizedScope?.kind === 'all') {
    for (let d = 1; d <= trip.days.length; d += 1) selected.add(d);
  } else {
    for (const dayNo of mentionedDays(text, trip.days.length)) selected.add(dayNo);
  }
  if (!normalizedScope && text.trim()) {
    trip.days.forEach((day, index) => {
      const ids = new Set<string>();
      for (const step of day.steps) {
        ids.add(step.place);
        if (step.move?.from) ids.add(step.move.from);
      }
      if (day.night) {
        ids.add(day.night.area);
        if (day.night.hotel) ids.add(day.night.hotel);
      }
      for (const id of ids) {
        const place = trip.places[id];
        if (!place) continue;
        const names = [place.name, id].filter((n) => n.length >= 2);
        if (names.some((n) => text.includes(n))) selected.add(index + 1);
      }
      if (day.title.length >= 4 && text.includes(day.title)) selected.add(index + 1);
    });
  }
  // 没有任何线索（或范围为空）时给全部天（仍只给必要字段）
  if (selected.size === 0) for (let d = 1; d <= trip.days.length; d += 1) selected.add(d);
  const related = [...selected].sort((a, b) => a - b);
  const placeIds = new Set<string>();
  for (const dayNo of related) {
    const day = trip.days[dayNo - 1];
    if (!day) continue;
    for (const step of day.steps) {
      placeIds.add(step.place);
      if (step.move?.from) placeIds.add(step.move.from);
    }
    if (day.night) {
      placeIds.add(day.night.area);
      if (day.night.hotel) placeIds.add(day.night.hotel);
    }
  }
  for (const [id, place] of Object.entries(trip.places)) {
    if (place.name.length >= 2 && text.includes(place.name)) placeIds.add(id);
  }
  const places: Record<string, TripPlace> = {};
  for (const id of placeIds) if (trip.places[id]) places[id] = trip.places[id] as TripPlace;
  const compiled = compileTrip(trip, plan);
  const nights = trip.days
    .map((day, index) => ({ day, day_no: index + 1 }))
    .filter(({ day }) => Boolean(day.night))
    .map(({ day, day_no }) => {
      const night = day.night!;
      const areaPlace = trip.places[night.area];
      return {
        day_no,
        area: night.area,
        area_name: areaPlace?.name ?? night.area,
        ...(night.hotel ? { hotel: night.hotel, hotel_name: trip.places[night.hotel]?.name ?? night.hotel } : {}),
      };
    });
  return {
    title: trip.title,
    ...(trip.summary && trip.summary.length > 0 ? { summary: trip.summary } : {}),
    ...(trip.reminders && trip.reminders.length > 0 ? { reminders: trip.reminders } : {}),
    ...(trip.extras && trip.extras.length > 0 ? { extras: trip.extras } : {}),
    ...(normalizedScope ? { scope: normalizedScope } : {}),
    related_days: related,
    days: related.map((n) => trip.days[n - 1]).filter((d): d is TripDay => Boolean(d)),
    places,
    nights,
    budget: {
      low: compiled.summary.low,
      high: compiled.summary.high,
      per_person: compiled.summary.per_person,
      status: compiled.budget.status,
      message: compiled.budget.message,
      by_category: compiled.summary.by_category,
    },
  };
}

const OPS_GUIDE = `可用操作（ops 数组按顺序执行，未涉及的内容保持原样）：
- {"op":"setTitle","title":"新标题"}
- {"op":"setSummary","summary":["决策要点…"]}（整组替换；只新增要点请用 addSummary）
- {"op":"addSummary","items":["新增的决策要点…"]}
- {"op":"setDayTitle","day_no":2,"title":"新标题"}
- {"op":"setSlotOverview","day_no":2,"slot":"morning|afternoon|evening","text":"该时段整体安排的一段总览描述；留空隐藏总览"}
- {"op":"setSlotText","day_no":2,"slot":"morning|afternoon|evening","text":"该时段各步骤正文，按步骤顺序每步一段、段数与该时段步骤数一致，用中文分号「；」分隔（改各步骤 do，不改总览）"}
- {"op":"setMeal","day_no":2,"slot":"breakfast|lunch|dinner","text":"吃什么；留空删除","cost":{"low":20,"high":35}}
- {"op":"setDayNote","day_no":2,"note":"备注；null 删除"}
- {"op":"setStepDo","step_id":"d2-1","do":"新正文"}
- {"op":"setStepSlot","step_id":"d2-1","slot":"morning|afternoon|evening|null"}
- {"op":"addStep","day_no":2,"after_step_id":"d2-1","step":{"place":"地点 id","do":"做什么","slot":"afternoon","move":{"mode":"rail","how":"…","duration_min":60,"cost":{"low":50,"high":80}}}}
- {"op":"removeStep","step_id":"d2-3"}
- {"op":"moveStep","step_id":"d2-3","to_day_no":3,"to_index":1}
- {"op":"setStepMove","step_id":"d2-1","move":{…与生成结构相同…} 或 null}
- {"op":"setStepMoveMode","step_id":"d2-1","mode":"rail"}
- {"op":"updatePlace","place_id":"tianmen","patch":{"name":"…","type":"spot","city":"…","address":null,"coords":{"lat":25.6789,"lng":113.2345,"crs":"gcj02"},"open_note":"…","ticket":{"low":200,"high":240},"rating":{"verdict":"必去","duration":"半天","evidence":"…","risk":"…"},"tips":{"note":"…","food":"…","dress":"…","getting_there":"…"}}}
- {"op":"upsertPlace","place_id":"new-place","place":{"name":"新地点","type":"spot","city":"张家界","coords":{"lat":29.117,"lng":110.479,"crs":"gcj02"}}}
- {"op":"setNight","day_no":2,"night":{"area":"片区地点 id","cost":{"low":120,"high":200,"basis":"per_group"},"reason":"…"}}
- {"op":"setReminders","reminders":[{"category":"订票时机|避寒|穿衣|关键节点|风险|吃食","text":"…"}]}（整组替换，仅在用户明确要求重写/清空全部提醒时使用）
- {"op":"addReminder","reminder":{"category":"订票时机|避寒|穿衣|关键节点|风险|吃食","text":"…"}}（在现有提醒后追加一条；要求「加一条提醒」时必须用它，不要用 setReminders 覆盖已有提醒）
- {"op":"setExtras","extras":[{"day":2,"label":"…","low":0,"high":0}]}
- {"op":"replaceDay","day_no":2,"day":{"title":"…","steps":[{"place":"地点 id","do":"…"}],"meals":{},"night":{"area":"片区地点 id","cost":{"low":120,"high":200}},"note":"…"}}（整日替换；只改选中日时可用，新天 steps 至少 1 步、步骤 id 全局唯一可省略由程序生成）
- {"op":"addDay","day_no":3,"day":{…同上结构…}}（在 day_no 位置插入一天，缺省追加到末尾；按天范围可插在所选日期内或紧邻所选日期之后，可多次使用把所选日期扩成更多天，新增天自动纳入范围）
- {"op":"removeDay","day_no":2}（至少保留 1 天；整份范围可删任意一天；按天范围只能删除所选日期中的天，可按需多次使用压缩所选日期；若删掉的是最后一天，可同步改写新的最后一天补上返程交通；删除后其余天自动前移、日期与预算重算）
- {"op":"reorderDay","from_day_no":2,"to_day_no":3}（整份范围任意重排；按天范围只能重排完全落在所选日期内的连续几天）
金额为人民币元整数、low ≤ high；move/ticket/meal 默认按人，night 默认按组。步骤 id 必须全局唯一（新增步骤可省略 id，由程序生成）；交通段的 move.from 可选，指向 places 中已有的出发地点 id（如出发站、机场或城市），缺省沿用上一节点；涉及出发/到达站时保留该真实地点与坐标。可选 start_time 为 24 小时 HH:MM；steps 的 slot 必须单调 morning→afternoon→evening，step 与餐食时间不得倒退，餐食按早餐→午餐→晚餐；每个地点尽量给出真实坐标 coords: {lat, lng, crs}，优先 gcj02，若只掌握 wgs84 或 bd09 也照实填写 crs（系统会转换），不确定就省略，不要编造；地点 name 用地图可搜索的真实名称，禁止编造「XX餐馆聚集区」「XX住宿片区」「XX镇本地餐馆」等聚合名，餐饮无具体店名时用真实街道 / 美食街 / 商圈名。`;

/**
 * 分层编辑提示词：稳定指令全部在 system（跨请求/跨计划复用前缀缓存），
 * 计划资料、相关切片与本次修改要求只出现在 user 消息中。
 */
export function buildTripPatchLayeredPrompt(input: TripPatchPromptInput): AiLayeredPrompt {
  const slice = sliceTripForEdit(input.current_trip, input.plan, input.extra_requirements ?? '', input.scope);
  const payload = {
    version_no: input.version_no,
    slice,
  };
  return {
    system: [
      '你是一位旅行规划师。请对用户给出的当前行程按修改要求输出局部补丁（一组 ops），不要回吐整份行程。',
      '',
      OPS_GUIDE,
      '',
      '【输出示例（内容仅示意格式）】',
      '{"reply":"第二天下午改走杨家界慢线","ops":[{"op":"setStepDo","step_id":"d2-3","do":"杨家界慢慢走，看天然长城"},{"op":"addReminder","reminder":{"category":"穿衣","text":"穿防滑徒步鞋"}}]}',
      '',
      '约束：只改与要求相关的部分；若用户消息给出【修改范围】，只允许修改该范围内的内容：按天范围可在所选日期范围内按需重排、合并或拆分天数（用 addDay 时插入位置须在所选日期内或紧邻所选日期之后，可多次 addDay 扩成更多天；用 removeDay 只能删除所选日期中的天，可多次 removeDay 压缩天数；删除最后一天时可同步改写新的最后一天补上返程交通），天数以你返回的方案为准，范围外的天、全局字段与重排范围外天会被程序拒绝；要改某天金额请改该天的餐食/住宿/交通或地点门票等真实载体，不要编造价格凑预算，增减天数时同步重排住宿、返程与预算。修改后仍必须满足：每天 steps 有序且首尾交通合理、steps 的 slot 单调 morning→afternoon→evening、已知时刻写 start_time（24 小时 HH:MM）且 step 与餐食时间不得倒退、餐食按早餐→午餐→晚餐顺序，最后一天有 rail/air 返程到出发地、非最后一天有 night、住宿与预算自洽；新增或修改地点时尽量给出真实坐标 coords: {lat, lng, crs}，优先 gcj02，若只掌握 wgs84 或 bd09 也照实填写 crs，不确定就省略、不要编造；不编造酒店名/评分/链接；地点 name 用地图可搜索的真实名称（禁止「XX餐馆聚集区」「XX住宿片区」等虚构聚合名，餐饮用真实街道 / 美食街 / 商圈名）；新增地点先用 upsertPlace。若要求只是询问信息、无需改动，返回空 ops 并在 reply 中回答。',
      '',
      '只输出一个 JSON 对象，格式：{"reply":"一句话说明改了什么","ops":[…]}（不要解释、不要代码围栏）。',
    ].join('\n'),
    messages: [
      {
        role: 'user',
        content: [
          '【旅行需求】',
          ...planLines({ ...input.plan, days: input.current_trip.days.length }),
          '',
          '【相关切片（包含标题、决策要点、全部提醒、可能与修改相关的天与地点、全部住宿安排、额外开销；budget 为程序按当前行程算出的合计与分类明细）】',
          JSON.stringify(payload),
          '',
          ...(input.scope
            ? ['【修改范围】', describeTripEditScope(input.scope, input.current_trip.days.length), '']
            : []),
          '【修改要求】',
          input.extra_requirements?.trim() || '（未提供具体修改要求）',
        ].join('\n'),
      },
    ],
  };
}

/** AI 编辑提示词：只发相关切片，要求只回补丁。 */
export function buildTripPatchPrompt(input: TripPatchPromptInput): string {
  return flattenAiPrompt(buildTripPatchLayeredPrompt(input));
}

/** 整份行程编辑提示词入参（AI 不擅长补丁协议时的兜底通道）。 */
export interface TripFullEditPromptInput {
  plan: TripPromptInput['plan'];
  version_no: number;
  current_trip: Trip;
  extra_requirements?: string;
  scope?: TripEditScope;
}

/** 整份行程修改提示词：发给外部 AI 要求返回完整行程 JSON。 */
export function buildTripFullEditPrompt(input: TripFullEditPromptInput): string {
  const scopeLine = input.scope ? describeTripEditScope(input.scope, input.current_trip.days.length) : '';
  const scopedDays = input.scope ? normalizeTripEditScope(input.scope).kind === 'days' : false;
  return [
    '你是一位旅行规划师。请在当前行程的基础上按修改要求调整，并输出修改后的完整行程 JSON。',
    '',
    '【旅行需求】',
    ...planLines({ ...input.plan, days: input.current_trip.days.length }),
    '',
    '【当前行程（作者态唯一真源）】',
    JSON.stringify({ version_no: input.version_no, trip: input.current_trip }),
    '',
    ...(input.scope ? ['【修改范围】', scopeLine, ''] : []),
    '【修改要求】',
    input.extra_requirements?.trim() || '（未提供具体修改要求）',
    '',
    `约束：保持 "v": 1 与行程结构；只改与要求相关的部分，未涉及的步骤 id、地点 id、住宿、餐食与价格尽量保持不变${scopedDays ? '；本次只允许改选中日期（可在选中日期范围内按需重排、合并或拆分天数，具体以你返回的方案为准；删掉最后一天时可同步改写新的最后一天补上返程交通；范围外天、标题/决策要点/提醒必须原样保留，额外开销的天数随增删同步调整）' : ''}；每天 steps 有序且首尾交通合理，steps 的 slot 单调 morning→afternoon→evening，已知时刻写 start_time（24 小时 HH:MM）且 step 与餐食时间不得倒退，餐食按早餐→午餐→晚餐顺序，最后一天有 rail/air 返程到出发地，非最后一天有 night；每个地点尽量给出真实坐标 coords: {lat, lng, crs}，优先 gcj02，若只掌握 wgs84 或 bd09 也照实填写 crs，不确定就省略、不要编造；不要编造酒店名/评分/链接；地点 name 用地图可搜索的真实名称（禁止「XX餐馆聚集区」「XX住宿片区」等虚构聚合名，餐饮用真实街道 / 美食街 / 商圈名）。`,
    '',
    '只输出一个完整行程 JSON 对象（以 {"v":1 开头），不要解释、不要 HTML、不要代码围栏。',
  ].join('\n');
}

/** 补丁改动摘要（界面预检与评审提示用）。 */
export interface TripPatchSummary {
  total: number;
  day_nos: number[];
  labels: string[];
  text: string;
}

const OP_KIND_LABELS: Readonly<Record<string, string>> = {
  setTitle: '标题',
  setSummary: '决策要点',
  addSummary: '决策要点',
  setDayTitle: '每日标题',
  setSlotText: '时段安排',
  setSlotOverview: '时段总览',
  setMeal: '餐食',
  setDayNote: '当天备注',
  setStepDo: '步骤正文',
  setStepSlot: '步骤时段',
  addStep: '新增步骤',
  removeStep: '删除步骤',
  moveStep: '调整步骤顺序',
  setStepMove: '交通安排',
  setStepMoveMode: '交通方式',
  setPlaceName: '地点名称',
  updatePlace: '地点信息',
  upsertPlace: '新增/更新地点',
  removePlace: '删除地点',
  setNight: '住宿安排',
  setReminders: '提醒',
  addReminder: '新增提醒',
  setExtras: '可选消费',
  replaceDay: '整日替换',
  addDay: '加一天',
  removeDay: '删一天',
  reorderDay: '调整天数顺序',
};

/** 查找步骤当前所在天（1 起）；找不到返回 null。 */
function dayNoOfStep(trip: Trip, stepId: string): number | null {
  for (let index = 0; index < trip.days.length; index += 1) {
    if (trip.days[index]?.steps.some((step) => step.id === stepId)) return index + 1;
  }
  return null;
}

/**
 * 汇总一组补丁 op 的改动范围与文案，供粘贴预检、应用前确认与评审说明复用。
 *
 * @param ops 已通过校验的 op 列表。
 * @param baseTrip 应用前的行程（用于把步骤 id 定位到天）。
 */
export function summarizeTripPatch(ops: readonly TripOp[], baseTrip?: Trip): TripPatchSummary {
  const dayNos = new Set<number>();
  const labels: string[] = [];
  for (const op of ops) {
    const label = OP_KIND_LABELS[op.op] ?? op.op;
    if (!labels.includes(label)) labels.push(label);
    if ('day_no' in op && typeof op.day_no === 'number' && Number.isInteger(op.day_no)) dayNos.add(op.day_no);
    if (op.op === 'moveStep') dayNos.add(op.to_day_no);
    if (op.op === 'reorderDay') {
      dayNos.add(op.from_day_no);
      dayNos.add(op.to_day_no);
    }
    if (
      baseTrip &&
      (op.op === 'setStepDo' ||
        op.op === 'setStepSlot' ||
        op.op === 'removeStep' ||
        op.op === 'moveStep' ||
        op.op === 'setStepMove' ||
        op.op === 'setStepMoveMode')
    ) {
      const located = dayNoOfStep(baseTrip, op.step_id);
      if (located !== null) dayNos.add(located);
    }
  }
  const sortedDays = [...dayNos].filter((dayNo) => dayNo >= 1).sort((a, b) => a - b);
  const summary: TripPatchSummary = {
    total: ops.length,
    day_nos: sortedDays,
    labels,
    text: '没有检测到需要应用的改动',
  };
  if (ops.length === 0) return summary;
  const scope = sortedDays.length > 0 ? `第 ${sortedDays.join('、')} 天` : '整体';
  const labelText = labels.length > 0 ? ` · 涉及${labels.slice(0, 4).join('、')}${labels.length > 4 ? '等' : ''}` : '';
  return { ...summary, text: `将改动${scope} · ${ops.length} 处${labelText}` };
}

/** 外部 AI 补丁纠错提示词入参。 */
export interface TripPatchRepairInput {
  /** 本次修改要求（场景指引 + 用户补充）。 */
  requirement?: string;
  /** 外部 AI 上一次的原始输出。 */
  raw_output?: string;
  /** 第一条错误文案（issues 为空时兜底）。 */
  message?: string;
  /** 解析 / 校验返回的 blocking 问题。 */
  issues?: ReadonlyArray<{ path?: string; message?: string }>;
}

/**
 * 生成可直接发给外部 AI 的纠错提示词：带上原要求、上一次输出和具体问题，
 * 让它只重新输出一个合法的 `{"reply","ops"}` JSON。
 */
export function buildTripPatchRepairPrompt(input: TripPatchRepairInput): string {
  const requirement = input.requirement?.trim() || '（未提供修改要求）';
  const raw = (input.raw_output ?? '').trim();
  const excerpt = raw ? (raw.length > 4000 ? `${raw.slice(0, 4000)}\n…（已截断）` : raw) : '（无）';
  const problems = (input.issues ?? [])
    .map((issue) => ({ path: issue.path, message: (issue.message ?? '').trim() }))
    .filter((issue) => issue.message !== '')
    .slice(0, 6)
    .map((issue) => `- ${issue.path ? `${issue.path}：` : ''}${issue.message}`);
  if (problems.length === 0) {
    problems.push(`- ${input.message?.trim() || '输出无法解析为补丁 JSON'}`);
  }
  return [
    '你上一次返回的修改结果无法应用到当前行程，请按下面的问题修正后只重新输出一个合法 JSON 对象。',
    '',
    '【本次修改要求】',
    requirement,
    '',
    '【你上一次的输出】',
    excerpt,
    '',
    '【存在的问题】',
    ...problems,
    '',
    '【输出格式要求】',
    '只输出一个 JSON 对象，不要 Markdown 代码围栏或额外解释：',
    '{"reply":"一句话说明改了什么","ops":[{"op":"...", ...}]}',
    '只能使用提示词中列出的 op 与字段；如果无需改动请返回 {"reply":"说明","ops":[]}。',
  ].join('\n');
}

export const TRIP_PATCH_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['ops'],
  properties: {
    reply: { type: 'string' },
    ops: { type: 'array', items: { type: 'object' } },
  },
};

type TripInputPlan = TripPromptInput['plan'];

export interface ParseTripPatchOptions {
  plan: TripInputPlan;
  base_trip: Trip;
  /** 本次修改范围；传入后越界操作会被拒绝（缺省不限制，兼容旧调用）。 */
  scope?: TripEditScope;
}

export interface ParseTripPatchSuccess extends CompileTripResult {
  ok: true;
  reply: string;
  ops: TripOp[];
}

export type ParseTripPatchResult = ParseTripPatchSuccess | ParseTripFailure;

/**
 * 模型补丁里的坐标按模型坐标保留：归一为 source:'ai'（缺省 precision approximate，
 * WGS-84 / BD-09 入口纠偏为 GCJ-02），非法坐标忽略而不阻断整份补丁。
 */
function normalizeModelCoordsFromOps(ops: TripOp[]): TripOp[] {
  const normalizeCoords = (value: unknown): TripCoords | null | undefined => {
    if (value === null) return null;
    if (value === undefined) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) return undefined;
    return normalizeTripCoords(value, 'ai') ?? undefined;
  };
  const out: TripOp[] = [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') {
      out.push(op);
      continue;
    }
    if (op.op === 'setPlaceCoords') {
      const coords = normalizeCoords(op.coords);
      if (coords === undefined) continue;
      out.push({ ...op, coords });
      continue;
    }
    if (op.op === 'updatePlace' && op.patch && typeof op.patch === 'object' && 'coords' in op.patch) {
      const { coords: rawCoords, ...patch } = op.patch;
      const coords = normalizeCoords(rawCoords);
      out.push({ ...op, patch: coords !== undefined ? { ...patch, coords } : patch });
      continue;
    }
    if (op.op === 'upsertPlace' && op.place && typeof op.place === 'object' && 'coords' in op.place) {
      const { coords: rawCoords, ...place } = op.place;
      const coords = normalizeCoords(rawCoords);
      out.push({ ...op, place: coords ? { ...place, coords } : place });
      continue;
    }
    out.push(op);
  }
  return out;
}

/** 解析模型返回的补丁 JSON，应用到基准 v1，做语义校验与编译。 */
export function parseTripPatchValue(value: unknown, options: ParseTripPatchOptions): ParseTripPatchResult {
  let root: unknown = value;
  // 模型把 ops 数组直接作为根返回时也接受。
  if (Array.isArray(root)) root = { ops: root };
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    const record = root as Record<string, unknown>;
    if (record['ops'] === undefined && record['patch'] && typeof record['patch'] === 'object') {
      root = record['patch'];
    } else if (record['ops'] === undefined && record['result'] && typeof record['result'] === 'object') {
      root = record['result'];
    } else if (record['ops'] === undefined && record['trip'] && typeof record['trip'] === 'object') {
      // 模型误回整份行程：不接受（编辑必须走补丁）
      return {
        ok: false,
        message: '编辑结果必须是补丁 {"reply","ops"}，不能回吐整份行程',
        issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SHAPE', path: '/', message: '缺少 ops 数组' }],
        parsed: true,
        failure_kind: 'shape',
      };
    }
  }
  const patch = root && typeof root === 'object' && !Array.isArray(root) ? (root as Record<string, unknown>) : null;
  if (!patch) {
    return {
      ok: false,
      message: '补丁缺少 ops 数组',
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SHAPE', path: 'ops', message: 'ops 必须是数组' }],
      parsed: true,
      failure_kind: 'shape',
    };
  }
  let rawOps: unknown = patch['ops'];
  // 宽容处理：ops 被写成 JSON 字符串，或只返回了单条 op 对象。
  if (typeof rawOps === 'string') {
    try {
      rawOps = JSON.parse(rawOps) as unknown;
    } catch {
      // 保留原值，由下面统一报错
    }
  }
  if (rawOps && typeof rawOps === 'object' && !Array.isArray(rawOps) && typeof (rawOps as Record<string, unknown>)['op'] === 'string') {
    rawOps = [rawOps];
  }
  if (!Array.isArray(rawOps)) {
    return {
      ok: false,
      message: '补丁缺少 ops 数组',
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SHAPE', path: 'ops', message: 'ops 必须是数组' }],
      parsed: true,
      failure_kind: 'shape',
    };
  }
  const ops = normalizeModelCoordsFromOps(rawOps as TripOp[]);
  const reply = typeof patch['reply'] === 'string' ? patch['reply'].trim() : '';
  const scope = options.scope ? normalizeTripEditScope(options.scope) : null;
  let updated: Trip;
  try {
    updated = applyTripOps(options.base_trip, ops, scope ? { scope } : undefined);
  } catch (error) {
    const isScopeError = error instanceof TripOpScopeError;
    const message = error instanceof TripOpError || error instanceof TripOpScopeError
      ? error.message
      : error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: isScopeError ? `补丁超出修改范围：${message}` : `补丁无法应用：${message}`,
      issues: [{ severity: 'blocking', code: isScopeError ? 'TRIP_SCOPE_VIOLATION' : 'TRIP_PATCH_INVALID', path: 'ops', message }],
      parsed: true,
      failure_kind: 'invalid_op',
    };
  }
  if (scope) {
    const scopeIssues = checkTripInEditScope(options.base_trip, updated, scope);
    if (scopeIssues.some((issue) => issue.severity === 'blocking')) {
      return {
        ok: false,
        message: `修改超出修改范围：${formatTripIssues(scopeIssues)}`,
        issues: scopeIssues,
        parsed: true,
        failure_kind: 'validation',
      };
    }
  }
  const validationIssues = validateTrip(updated, options.plan);
  const blocking = validationIssues.filter((issue) => issue.severity === 'blocking');
  if (blocking.length > 0) {
    return {
      ok: false,
      message: `修改后校验未通过：${formatTripIssues(blocking)}`,
      issues: validationIssues,
      parsed: true,
      failure_kind: 'validation',
    };
  }
  let compiled: CompileTripResult;
  try {
    compiled = compileTrip(updated, options.plan);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `修改后编译失败：${message}`,
      issues: [{ severity: 'blocking', code: 'TRIP_COMPILE_FAILED', path: '/', message }],
      parsed: true,
      failure_kind: 'compile',
    };
  }
  const firstViewBlocking = validateTripData(compiled.view).find((issue) => issue.severity === 'blocking');
  if (firstViewBlocking) {
    const issues: TripIssue[] = [
      ...compiled.issues,
      {
        severity: 'blocking',
        code: 'TRIP_VIEW_INVALID',
        path: '/',
        message: `编译视图未通过结构校验：${firstViewBlocking.message}`,
      },
    ];
    return {
      ok: false,
      message: `修改后编译视图未通过结构校验：${firstViewBlocking.message}`,
      issues,
      parsed: true,
      failure_kind: 'view_invalid',
    };
  }
  return {
    ok: true,
    ...compiled,
    reply,
    ops,
    issues: mergeTripIssues(validationIssues, compiled.issues),
  };
}

/** 解析模型输出的补丁文本。 */
export function parseTripPatchOutput(raw: string, options: ParseTripPatchOptions): ParseTripPatchResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: '模型输出中没有找到可解析的 JSON 补丁对象',
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_NO_JSON', path: '/', message: '未找到 JSON 对象' }],
      parsed: false,
      failure_kind: 'no_json',
    };
  }
  // 先尝试把围栏内容 / 整段文本当作完整 JSON 解析（避免说明文字里的 [xxx] 抢占容器选择）；
  // 失败时再回退到平衡提取器，兼容模型在 JSON 前后附带自然语言说明。
  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
    .map((match) => (match[1] ?? '').trim())
    .filter(Boolean);
  const candidates = [...fenced, trimmed].filter((text) => text.startsWith('{') || text.startsWith('['));
  for (const candidate of candidates) {
    try {
      return parseTripPatchValue(JSON.parse(candidate) as unknown, options);
    } catch {
      // 继续尝试下一个候选 / 回退到提取器
    }
  }
  const objectText = extractJsonObject(raw);
  const arrayText = extractJsonArray(raw);
  for (const extracted of [objectText, arrayText]) {
    if (!extracted) continue;
    try {
      return parseTripPatchValue(JSON.parse(extracted) as unknown, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: `补丁 JSON 语法错误：${message}`,
        issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SYNTAX', path: '/', message }],
        parsed: true,
        failure_kind: 'syntax',
      };
    }
  }
  return {
    ok: false,
    message: '模型输出中没有找到可解析的 JSON 补丁对象',
    issues: [{ severity: 'blocking', code: 'TRIP_PATCH_NO_JSON', path: '/', message: '未找到 JSON 对象' }],
    parsed: false,
    failure_kind: 'no_json',
  };
}
