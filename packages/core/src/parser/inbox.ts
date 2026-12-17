/**
 * 收件箱分层识别。
 * ---------------------------------------------------------------
 * 目标：**任意文本都能尽力提取，失败不丢弃**。
 *
 * 与 `parseImport` 的关系：本模块只负责「**这份东西是哪一类**」，
 * 真正的契约解析与 7 维校验**全部复用** `parseImport`，不写第二套口径。
 * 命中即停，按下面的优先级从高到低尝试：
 *
 * | 输入形态 | 处理 |
 * |---|---|---|
 * | 1 | 契约包 HTML（含 `<!--TRIP-DATA:BEGIN-->`） | 数据区提取（壳整体丢弃） |
 * | 2 | 纯 JSON（含 `trip` 或 `title`+`days`） | 直接解析 |
 * | 3 | Markdown 围栏代码块里的 JSON | 取围栏内文本再解析 |
 * | 4 | 长文本里夹着的 JSON 对象 | 从 `{` 起做**转义感知的括号配平**扫描 |
 * | 5 | 结构化 HTML 但无数据区标记 | 去标签后按 6 的路子试；提不出数据 → 要确认 |
 * | 6 | 自然语言日程（D3 / 第 3 天 / 上午 / 下午） | 结构化抽取成**待补全**的行程 |
 * | 7 | 无法识别 | `unknown`，原文保留可下载 |
 *
 * 【三档口径】界面只说 **能采纳 / 要确认 / 认不出**（`InboxTier`），
 * 优先级编号 `matched` 只给内部与测试用，**不得**出现在界面上。
 *
 * 【零框架】与 parser 其余模块一致：不碰 `window` / `document`。
 */

import type { TripData } from '../types/index.js';
import { CONTRACT_VERSION, RENDERER_VERSION } from '../contract/version.js';
import { detectChannel, looksLikeTripData } from './detect.js';
import { parseImport } from './index.js';
import type { ImportIssue, ImportSummary } from './types.js';

/** 界面可说的三档。 */
export type InboxTier = 'adoptable' | 'needs_confirm' | 'unknown';

/** 一条面向用户的提示（已去掉内部术语）。 */
export interface InboxIssue {
  /** 机器可读码（`InboxIssueCode` 或 `parseImport` 的问题码）。 */
  code: string;
  /** 中文说明。 */
  message: string;
  /** 涉及的字段（可选，便于界面高亮）。 */
  fields?: string[];
}

/** 识别结果。 */
export interface InboxResult {
  /** 三档判定。 */
  tier: InboxTier;
  /** 命中的优先级 1–7（**内部用，界面不显示**）。 */
  matched: number;
  /** 归一化后的行程；`unknown` 时为 `null`。 */
  trip: TripData | null;
  /** 面向用户的提示（缺项、剥离项等）。 */
  issues: InboxIssue[];
  /** 原始文本（失败不丢弃，界面可下载）。 */
  raw: string;
  /** 解析摘要（`unknown` 时为 `null`）。 */
  summary: ImportSummary | null;
}

/** 内部提示码。 */
export const INBOX_ISSUE_CODES = {
  /** 只认出了自然语言日程，地点/日期等还缺。 */
  SCHEDULE_PARTIAL: 'SCHEDULE_PARTIAL',
  /** 只有 HTML 外壳，没有可识别的数据。 */
  HTML_WITHOUT_DATA: 'HTML_WITHOUT_DATA',
  /** 从长文本里捞到了 JSON。 */
  JSON_FOUND_IN_TEXT: 'JSON_FOUND_IN_TEXT',
  /** 从代码围栏里捞到了 JSON。 */
  JSON_FOUND_IN_FENCE: 'JSON_FOUND_IN_FENCE',
  /** 解析出内容但不完整（校验有告警/阻塞项）。 */
  NEEDS_CONFIRM: 'NEEDS_CONFIRM',
  /** 完全认不出。 */
  NOT_RECOGNIZED: 'NOT_RECOGNIZED',
} as const;

/** 单个候选 JSON 的最大长度（防止在大段散文上做无意义的配平扫描）。 */
const MAX_JSON_SCAN = 2_000_000;

/** 从第 `start`（必须是 `{`）起做转义感知的括号配平，返回闭合下标；失败返回 -1。 */
export function matchJsonBraces(text: string, start: number): number {
  if (text[start] !== '{') return -1;
  const limit = Math.min(text.length, start + MAX_JSON_SCAN);
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let index = start; index < limit; index += 1) {
    const char = text[index] as string;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 尝试把一段文本当 JSON 解析成行程载荷；不是行程则返回 `null`。 */
function tryParseJsonTrip(source: string): TripData | null {
  const text = source.trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!looksLikeTripData(parsed)) return null;
  if (!hasTripShape(parsed)) return null;
  const result = parseImport(text);
  return result.recognizable && result.payload ? result.payload.trip : null;
}

/**
 * 粗查结构完整性（只查**会参与汇总的数组字段**）。
 *
 * 【为什么需要】`parseImport` 假定载荷已经是 `TripData` 形状，缺 `segments` 这类字段时
 * 会在汇总阶段直接抛 `TypeError`。收件箱面对的是任意文本，必须在进门处先挡一道 ——
 * 挡下来的交给后续优先级继续尝试，而不是让整条流程炸掉。
 */
function hasTripShape(parsed: unknown): boolean {
  const source =
    parsed && typeof parsed === 'object' && 'trip' in (parsed as Record<string, unknown>)
      ? (parsed as { trip: unknown }).trip
      : parsed;
  if (!source || typeof source !== 'object') return false;
  const trip = source as Record<string, unknown>;
  if (typeof trip['title'] !== 'string') return false;
  for (const field of ['days', 'places', 'segments', 'budget_items', 'stays', 'reminders']) {
    if (!Array.isArray(trip[field])) return false;
  }
  for (const field of ['place_infos', 'ratings', 'meals', 'transit_details']) {
    const value = trip[field];
    if (value !== undefined && (value === null || typeof value !== 'object')) return false;
  }
  return true;
}

/** 提取 Markdown 围栏代码块里的内容（```json … ``` 或 ``` … ```）。 */
export function extractFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const re = /```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const body = match[1];
    if (typeof body === 'string' && body.trim() !== '') blocks.push(body);
    match = re.exec(text);
  }
  return blocks;
}

/** 在长文本里扫描夹带的 JSON 对象（返回第一个能解析成行程的原文）。 */
export function scanJsonInText(text: string): string | null {
  let index = text.indexOf('{');
  let guard = 0;
  while (index >= 0 && guard < 200) {
    guard += 1;
    const end = matchJsonBraces(text, index);
    if (end > index) {
      const candidate = text.slice(index, end + 1);
      if (tryParseJsonTrip(candidate) !== null) return candidate;
      // 从下一个 `{` 继续找（嵌套对象也算候选）
      index = text.indexOf('{', index + 1);
      continue;
    }
    index = text.indexOf('{', index + 1);
  }
  return null;
}

/** 去掉 HTML 标签，保留纯文本（含块级换行）。 */
export function htmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 时段关键词 → `TripData` 的时段键。 */
const SLOT_KEYWORDS: ReadonlyArray<{ pattern: RegExp; key: 'morning' | 'afternoon' | 'evening' }> = [
  { pattern: /(上午|早上|早晨|清晨)/, key: 'morning' },
  { pattern: /(中午|下午|午后)/, key: 'afternoon' },
  { pattern: /(傍晚|晚上|夜里|夜间|晚餐)/, key: 'evening' },
];

/** 一天的自然语言抽取中间态。 */
interface ParsedDay {
  day_no: number;
  title: string;
  slots: { morning: string; afternoon: string; evening: string };
  /** 原文里出现的先后顺序，用于稳定排序。 */
  order: number;
}

/** 构造一份空行程骨架（与 Web 的「空白模板」同构，只在本模块内部用）。 */
function emptyTrip(title: string): TripData {
  return {
    contract_version: CONTRACT_VERSION,
    renderer_version: RENDERER_VERSION,
    title,
    subtitle: '',
    meta: {
      travelers: 1,
      origin: '',
      destinations: [],
      date_from: '',
      date_to: '',
      days: 0,
      nights: 0,
    },
    overview: { kpis: [], route: [], decisions: [] },
    stays: [],
    reminders: [],
    days: [],
    places: [],
    place_infos: {},
    ratings: {},
    meals: {},
    segments: [],
    transit_details: {},
    budget_items: [],
  };
}

/** 从一行里抽时段文本：按关键词位置切片，落在关键词后面的文字归该时段。 */
function splitBySlot(line: string): { slots: ParsedDay['slots']; rest: string } {
  const slots = { morning: '', afternoon: '', evening: '' };
  const hits: Array<{ index: number; length: number; key: 'morning' | 'afternoon' | 'evening' }> = [];
  for (const rule of SLOT_KEYWORDS) {
    const match = rule.pattern.exec(line);
    if (match && match.index >= 0) {
      hits.push({ index: match.index, length: match[0].length, key: rule.key });
    }
  }
  if (hits.length === 0) return { slots, rest: line.trim() };
  hits.sort((left, right) => left.index - right.index);
  const rest = line.slice(0, hits[0]!.index).trim();
  for (let index = 0; index < hits.length; index += 1) {
    const hit = hits[index]!;
    const from = hit.index + hit.length;
    const to = index + 1 < hits.length ? hits[index + 1]!.index : line.length;
    const text = line
      .slice(from, to)
      .replace(/^[：:，,、\s]+/, '')
      .replace(/[；;。\s]+$/, '')
      .trim();
    if (text === '') continue;
    const existing = slots[hit.key];
    // 同一天同一时段出现两次：并起来，别丢后一句。
    slots[hit.key] = existing === '' ? text : `${existing}；${text}`;
  }
  return { slots, rest };
}

/** 抽自然语言日程（优先级 6）。识别不出任何一天时返回 `null`。 */
export function extractNaturalSchedule(text: string): { trip: TripData; issues: InboxIssue[] } | null {
  const lines = text
    .split(/\n|。|；|;/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const byDay = new Map<number, ParsedDay>();
  const dayMarker = /(?:^|[^A-Za-z0-9])(?:[Dd]\s*(\d{1,2})|第\s*(\d{1,2})\s*[天日])/;
  let order = 0;

  for (const line of lines) {
    const match = dayMarker.exec(line);
    if (!match) continue;
    const dayNo = Number(match[1] ?? match[2]);
    if (!Number.isInteger(dayNo) || dayNo < 1 || dayNo > 60) continue;
    const afterMarker = line.slice((match.index ?? 0) + match[0].length);
    const { slots, rest } = splitBySlot(afterMarker);
    const title = rest.replace(/^[：:，,、\s]+/, '').trim();
    order += 1;
    const existing = byDay.get(dayNo);
    if (existing) {
      existing.title = existing.title === '' ? title : existing.title;
      for (const key of ['morning', 'afternoon', 'evening'] as const) {
        if (slots[key] === '') continue;
        existing.slots[key] = existing.slots[key] === '' ? slots[key] : `${existing.slots[key]}；${slots[key]}`;
      }
      continue;
    }
    byDay.set(dayNo, { day_no: dayNo, title, slots, order });
  }

  if (byDay.size === 0) return null;

  const maxDay = Math.max(...[...byDay.keys()]);
  const titleMatch = /^#\s*(.+)$/m.exec(text);
  const trip = emptyTrip(titleMatch?.[1]?.trim() || '导入的行程');
  const sorted = [...byDay.values()].sort((left, right) => left.day_no - right.day_no);

  let lastDayNo = 0;
  for (const day of sorted) {
    // 中间缺的天补占位：日程是「D1 … D4」，用户看到的是 4 天，不该只剩两条。
    for (let gap = lastDayNo + 1; gap < day.day_no; gap += 1) {
      trip.days.push({
        day_no: gap,
        title: `第 ${gap} 天`,
        place_keys: [],
        slots: { morning: '', afternoon: '', evening: '' },
      });
    }
    trip.days.push({
      day_no: day.day_no,
      title: day.title === '' ? `第 ${day.day_no} 天` : day.title.slice(0, 60),
      place_keys: [],
      slots: day.slots,
    });
    lastDayNo = day.day_no;
  }

  trip.meta.days = maxDay;
  trip.meta.nights = Math.max(0, maxDay - 1);
  trip.subtitle = `共 ${maxDay} 天 · 由文字日程整理`;

  const issues: InboxIssue[] = [
    {
      code: INBOX_ISSUE_CODES.SCHEDULE_PARTIAL,
      message: '只认出了日程文字，地点、日期、交通和预算还没识别到，可以先用这版再慢慢补。',
      fields: ['places', 'segments', 'budget_items', 'meta.date_from', 'meta.date_to'],
    },
  ];

  return { trip, issues };
}

/** 把 `parseImport` 的问题压成用户能看懂的一条条提示（去掉内部术语）。 */
function toInboxIssues(issues: readonly ImportIssue[]): InboxIssue[] {
  return issues.map((issue) => ({
    code: issue.code,
    message: issue.message,
    ...(issue.location.day_no !== undefined
      ? { fields: [`days.${issue.location.day_no}`] }
      : issue.location.place_key
        ? { fields: [`places.${issue.location.place_key}`] }
        : {}),
  }));
}

/** 一次「按契约解析」的收尾：把 `parseImport` 结果映射成三档。 */
function fromParse(input: string, matched: number, extraIssues: InboxIssue[] = []): InboxResult {
  const result = parseImport(input);
  if (!result.recognizable || !result.payload) {
    return {
      tier: 'unknown',
      matched,
      trip: null,
      issues: [
        ...extraIssues,
        {
          code: INBOX_ISSUE_CODES.NOT_RECOGNIZED,
          message:
            result.rejection?.reason ?? '认不出这份内容里的行程数据。原文已保留，可以下载下来换个方式再试。',
        },
      ],
      raw: input,
      summary: null,
    };
  }
  const issues = [...extraIssues, ...toInboxIssues(result.issues)];
  /**
   * 【三档映射口径】
   * - `L0`（无问题）/ `L1`（只有告警，如「交通段缺班线明细」）→ **能采纳**：
   * 这类缺失不影响行程主体，用户直接用了也不会出错；
   * - `L2`（有阻塞项，如孤儿口碑、跨天引用断裂）→ **要确认**：必须先看一眼；
   * - `L3`（认不出）→ **认不出**。
   *
   * 【为什么不把 L1 也算「要确认」】参考样例本身就会产生若干「交通段缺班线明细」告警，
   * 若把告警也算要确认，等于把所有 AI 产出都推到「要确认」，三档就退化成两档。
   */
  const tier: InboxTier = result.level === 'L2' || result.level === 'L3' ? 'needs_confirm' : 'adoptable';
  if (tier === 'needs_confirm' && issues.length === 0) {
    issues.push({
      code: INBOX_ISSUE_CODES.NEEDS_CONFIRM,
      message: '这份内容有几处需要你确认，建议先看一眼再决定。',
    });
  }
  return {
    tier,
    matched,
    trip: result.payload.trip,
    issues,
    raw: input,
    summary: result.summary,
  };
}

/**
 * 收件箱分层识别（的唯一入口）。
 *
 * @param input 用户粘贴 / 拖入 / 上传得到的原始文本
 */
export function classifyInbox(input: string): InboxResult {
  const text = input ?? '';
  if (text.trim() === '') {
    return {
      tier: 'unknown',
      matched: 7,
      trip: null,
      issues: [{ code: INBOX_ISSUE_CODES.NOT_RECOGNIZED, message: '没有收到任何内容。' }],
      raw: text,
      summary: null,
    };
  }

  /* ── 1 契约包 HTML：只取数据块，壳整体丢弃 ────────────── */
  if (text.includes('<!--TRIP-DATA:BEGIN')) {
    return fromParse(text, 1);
  }

  /* ── 2 纯 JSON ──────────────────────────────────────── */
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (tryParseJsonTrip(trimmed) !== null) return fromParse(trimmed, 2);
    // 结构像 JSON 但不是行程：继续往下试（可能是「JSON + 解释」的混合体）。
  }

  /* ── 3 Markdown 围栏代码块 ───────────────────────────── */
  for (const block of extractFencedBlocks(text)) {
    if (tryParseJsonTrip(block) === null) continue;
    return fromParse(block, 3, [
      { code: INBOX_ISSUE_CODES.JSON_FOUND_IN_FENCE, message: '从代码块里取到了行程数据，代码块外的说明文字已忽略。' },
    ]);
  }

  /* ── 4 长文本里夹带的 JSON ───────────────────────────── */
  const scanned = scanJsonInText(text);
  if (scanned !== null) {
    return fromParse(scanned, 4, [
      { code: INBOX_ISSUE_CODES.JSON_FOUND_IN_TEXT, message: '从长文本里取到了行程数据，其余文字已忽略。' },
    ]);
  }

  /* ── 5 结构化 HTML 但没有数据区标记 ───────────────────── */
  if (detectChannel(text).channel === 'P2' && /<[a-zA-Z][^>]*>/.test(text)) {
    const parsed = fromParse(text, 5);
    if (parsed.tier !== 'unknown') return parsed;
    const plain = htmlToPlainText(text);
    const schedule = extractNaturalSchedule(plain);
    if (schedule) {
      return {
        tier: 'needs_confirm',
        matched: 5,
        trip: schedule.trip,
        issues: [
          {
            code: INBOX_ISSUE_CODES.HTML_WITHOUT_DATA,
            message: '这份网页里没有找到行程数据块，只能按页面上的文字尽量整理，可能会缺项。',
          },
          ...schedule.issues,
        ],
        raw: text,
        summary: null,
      };
    }
    return {
      tier: 'needs_confirm',
      matched: 5,
      trip: null,
      issues: [
        {
          code: INBOX_ISSUE_CODES.HTML_WITHOUT_DATA,
          message: '这份网页里没有找到行程数据块，认不出行程。原文已保留，可以下载下来再试。',
        },
      ],
      raw: text,
      summary: null,
    };
  }

  /* ── 6 自然语言日程 ──────────────────────────────────── */
  const schedule = extractNaturalSchedule(text);
  if (schedule) {
    return {
      tier: 'needs_confirm',
      matched: 6,
      trip: schedule.trip,
      issues: schedule.issues,
      raw: text,
      summary: null,
    };
  }

  /* ── 7 认不出 ───────────────────────────────────────── */
  return {
    tier: 'unknown',
    matched: 7,
    trip: null,
    issues: [
      {
        code: INBOX_ISSUE_CODES.NOT_RECOGNIZED,
        message:
          '认不出这份内容里的行程数据。原文已保留，可以下载下来，或让 AI 按「行程文件」的格式重新给一份。',
      },
    ],
    raw: text,
    summary: null,
  };
}
