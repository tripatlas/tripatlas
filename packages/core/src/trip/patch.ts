/**
 * Trip v1 局部编辑：AI 不再回吐整份行程，而是只输出一组 `TripOp`（JSON 补丁）。
 * 输入侧只发送与修改要求相关的「切片」（涉及天 + 相关地点 + 全量住宿/预算摘要），
 * 由 `applyTripOps` + `validateTrip` + `compileTrip` 确定性应用并校验。
 */
import { compileTrip, type CompileTripResult } from './compile.js';
import { applyTripOps, TripOpError, type TripOp } from './ops.js';
import { extractJsonObject, formatTripIssues, type ParseTripFailure } from './parse.js';
import { planLines, type TripPromptInput } from './prompt.js';
import type { Trip, TripDay, TripPlace } from './types.js';
import { validateTrip } from './validate.js';
import { validateTripData } from '../parser/validate.js';
import type { TripIssue } from './validate.js';

export interface TripPatchPromptInput {
  plan: TripPromptInput['plan'];
  version_no: number;
  current_trip: Trip;
  extra_requirements?: string;
}

export interface TripEditSlice {
  title: string;
  /** 决策要点（overview 摘要）；没有时省略。 */
  summary?: string[];
  /** 全部提醒；追加提醒请用 addReminder，不要覆盖整组。 */
  reminders?: Trip['reminders'];
  /** 本次随提示词发送给模型的天数（1 起）。 */
  related_days: number[];
  days: TripDay[];
  places: Record<string, TripPlace>;
  /** 全部晚次的住宿摘要，保证模型知道跨天链条。 */
  nights: Array<{ day_no: number; area: string; area_name: string; hotel?: string; hotel_name?: string }>;
  budget: { low: number; high: number; status: string; message: string };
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

/** 按修改要求挑选相关天与地点，构建精简编辑切片。 */
export function sliceTripForEdit(trip: Trip, plan: TripPromptInput['plan'], requirements: string): TripEditSlice {
  const text = requirements ?? '';
  const selected = new Set<number>(mentionedDays(text, trip.days.length));
  if (text.trim()) {
    trip.days.forEach((day, index) => {
      const ids = new Set<string>();
      for (const step of day.steps) ids.add(step.place);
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
  // 没有任何线索时给全部天（仍只给必要字段）
  if (selected.size === 0) for (let d = 1; d <= trip.days.length; d += 1) selected.add(d);
  const related = [...selected].sort((a, b) => a - b);
  const placeIds = new Set<string>();
  for (const dayNo of related) {
    const day = trip.days[dayNo - 1];
    if (!day) continue;
    for (const step of day.steps) placeIds.add(step.place);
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
    related_days: related,
    days: related.map((n) => trip.days[n - 1]).filter((d): d is TripDay => Boolean(d)),
    places,
    nights,
    budget: {
      low: compiled.summary.low,
      high: compiled.summary.high,
      status: compiled.budget.status,
      message: compiled.budget.message,
    },
  };
}

const OPS_GUIDE = `可用操作（ops 数组按顺序执行，未涉及的内容保持原样）：
- {"op":"setTitle","title":"新标题"}
- {"op":"setSummary","summary":["决策要点…"]}（整组替换；只新增要点请用 addSummary）
- {"op":"addSummary","items":["新增的决策要点…"]}
- {"op":"setDayTitle","day_no":2,"title":"新标题"}
- {"op":"setSlotText","day_no":2,"slot":"morning|afternoon|evening","text":"该时段各步骤正文，用中文分号「；」分隔"}
- {"op":"setMeal","day_no":2,"slot":"breakfast|lunch|dinner","text":"吃什么；留空删除","cost":{"low":20,"high":35}}
- {"op":"setDayNote","day_no":2,"note":"备注；null 删除"}
- {"op":"setStepDo","step_id":"d2-1","do":"新正文"}
- {"op":"setStepSlot","step_id":"d2-1","slot":"morning|afternoon|evening|null"}
- {"op":"addStep","day_no":2,"after_step_id":"d2-1","step":{"place":"地点 id","do":"做什么","slot":"afternoon","move":{"mode":"rail","how":"…","duration_min":60,"cost":{"low":50,"high":80}}}}
- {"op":"removeStep","step_id":"d2-3"}
- {"op":"moveStep","step_id":"d2-3","to_day_no":3,"to_index":1}
- {"op":"setStepMove","step_id":"d2-1","move":{…与生成结构相同…} 或 null}
- {"op":"setStepMoveMode","step_id":"d2-1","mode":"rail"}
- {"op":"updatePlace","place_id":"tianmen","patch":{"name":"…","type":"spot","city":"…","address":null,"open_note":"…","ticket":{"low":200,"high":240},"rating":{"verdict":"必去","duration":"半天","evidence":"…","risk":"…"},"tips":{"note":"…","food":"…","dress":"…","getting_there":"…"}}}
- {"op":"upsertPlace","place_id":"new-place","place":{"name":"新地点","type":"spot","city":"张家界"}}
- {"op":"setNight","day_no":2,"night":{"area":"片区地点 id","cost":{"low":120,"high":200,"basis":"per_group"},"reason":"…"}}
- {"op":"setReminders","reminders":[{"category":"订票时机|避寒|穿衣|关键节点|风险|吃食","text":"…"}]}（整组替换，仅在用户明确要求重写/清空全部提醒时使用）
- {"op":"addReminder","reminder":{"category":"订票时机|避寒|穿衣|关键节点|风险|吃食","text":"…"}}（在现有提醒后追加一条；要求「加一条提醒」时必须用它，不要用 setReminders 覆盖已有提醒）
- {"op":"setExtras","extras":[{"day":2,"label":"…","low":0,"high":0}]}
金额为人民币元整数、low ≤ high；move/ticket/meal 默认按人，night 默认按组。步骤 id 必须全局唯一（新增步骤可省略 id，由程序生成）。`;

/** AI 编辑提示词：只发相关切片，要求只回补丁。 */
export function buildTripPatchPrompt(input: TripPatchPromptInput): string {
  const slice = sliceTripForEdit(input.current_trip, input.plan, input.extra_requirements ?? '');
  const payload = {
    version_no: input.version_no,
    slice,
  };
  return [
    '你是一位旅行规划师。请对当前 Trip v1 行程按修改要求输出局部补丁（一组 ops），不要回吐整份行程。',
    '',
    '【旅行需求】',
    ...planLines(input.plan),
    '',
    '【相关切片（包含标题、决策要点、全部提醒、可能与修改相关的天与地点、全部住宿安排；budget 为程序按当前行程算出的合计）】',
    JSON.stringify(payload),
    '',
    '【修改要求】',
    input.extra_requirements?.trim() || '（未提供具体修改要求）',
    '',
    OPS_GUIDE,
    '',
    '约束：只改与要求相关的部分；修改后仍必须满足：每天 steps 有序且首尾交通合理、最后一天有 rail/air 返程到出发地、非最后一天有 night、住宿与预算自洽；不输出经纬度、不编造酒店名/评分/链接；新增地点先用 upsertPlace。若要求只是询问信息、无需改动，返回空 ops 并在 reply 中回答。',
    '',
    '只输出一个 JSON 对象，格式：{"reply":"一句话说明改了什么","ops":[…]}（不要解释、不要代码围栏）。',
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
}

export interface ParseTripPatchSuccess extends CompileTripResult {
  ok: true;
  reply: string;
  ops: TripOp[];
}

export type ParseTripPatchResult = ParseTripPatchSuccess | ParseTripFailure;

/** 解析模型返回的补丁 JSON，应用到基准 v1，做语义校验与编译。 */
export function parseTripPatchValue(value: unknown, options: ParseTripPatchOptions): ParseTripPatchResult {
  let root = value;
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    const record = root as Record<string, unknown>;
    if (record['ops'] === undefined && record['patch'] && typeof record['patch'] === 'object') root = record['patch'];
    else if (record['ops'] === undefined && record['trip'] && typeof record['trip'] === 'object') {
      // 模型误回整份行程：不接受（编辑必须走补丁）
      return {
        ok: false,
        message: '编辑结果必须是补丁 {"reply","ops"}，不能回吐整份行程',
        issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SHAPE', path: '/', message: '缺少 ops 数组' }],
        parsed: true,
      };
    }
  }
  const patch = root && typeof root === 'object' && !Array.isArray(root) ? (root as Record<string, unknown>) : null;
  if (!patch || !Array.isArray(patch['ops'])) {
    return {
      ok: false,
      message: '补丁缺少 ops 数组',
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SHAPE', path: 'ops', message: 'ops 必须是数组' }],
      parsed: true,
    };
  }
  const ops = patch['ops'] as TripOp[];
  const reply = typeof patch['reply'] === 'string' ? patch['reply'].trim() : '';
  let updated: Trip;
  try {
    updated = applyTripOps(options.base_trip, ops);
  } catch (error) {
    const message = error instanceof TripOpError ? error.message : error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `补丁无法应用：${message}`,
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_INVALID', path: 'ops', message }],
      parsed: true,
    };
  }
  const validationIssues = validateTrip(updated, options.plan);
  const blocking = validationIssues.filter((issue) => issue.severity === 'blocking');
  if (blocking.length > 0) {
    return {
      ok: false,
      message: `修改后校验未通过：${formatTripIssues(blocking)}`,
      issues: validationIssues,
      parsed: true,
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
    };
  }
  return {
    ok: true,
    ...compiled,
    reply,
    ops,
    issues: [...compiled.issues, ...validationIssues.filter((i) => i.severity === 'warn')],
  };
}

/** 解析模型输出的补丁文本。 */
export function parseTripPatchOutput(raw: string, options: ParseTripPatchOptions): ParseTripPatchResult {
  const extracted = extractJsonObject(raw);
  if (!extracted) {
    return {
      ok: false,
      message: '模型输出中没有找到可解析的 JSON 补丁对象',
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_NO_JSON', path: '/', message: '未找到 JSON 对象' }],
      parsed: false,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(extracted);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `补丁 JSON 语法错误：${message}`,
      issues: [{ severity: 'blocking', code: 'TRIP_PATCH_SYNTAX', path: '/', message }],
      parsed: true,
    };
  }
  return parseTripPatchValue(value, options);
}
