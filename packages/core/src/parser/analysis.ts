/**
 * 导入分析（单次入口）。
 * ---------------------------------------------------------------
 * 把「收件箱分层识别 + 契约解析 + 校验」合成一次调用，供导入页使用：
 * - 只解析一次，返回可逐条修复的完整问题、摘要与原始行程；
 * - 提取过程说明（如忽略说明文字、自然语言日程缺项）单独放在 `notes`；
 * - 不依赖 window / document，原始文本不出浏览器。
 */

import type { TripData } from '../types/index.js';
import { extractDataRegion } from '../contract/markers.js';
import { detectChannel, looksLikeTripData } from './detect.js';
import { parseImport, type ParseOptions } from './index.js';
import { issueKey } from './autofix.js';
import {
  extractFencedBlocks,
  extractNaturalSchedule,
  htmlToPlainText,
  scanJsonInText,
  INBOX_ISSUE_CODES,
  type InboxIssue,
  type InboxTier,
} from './inbox.js';
import type { AutoFixActionId, ImportIssue, ImportSummary, ParseResult } from './types.js';
import type { ValidateOptions } from './validate.js';

/** 草稿来源通道（按实际识别出的格式归类）。 */
export type ImportSourceChannel = 'inbox_html' | 'inbox_json' | 'inbox_text';

/** 识别到的内容形态。 */
export type ImportFormat =
  | 'contract_html'
  | 'json'
  | 'fenced_json'
  | 'embedded_json'
  | 'free_html'
  | 'schedule'
  | 'unknown';

/** 一次导入分析的结果。 */
export interface ImportAnalysis {
  /** 来源通道（用于建草稿时标注来源）。 */
  source: ImportSourceChannel;
  /** 内容形态（内部用于文案与分支）。 */
  format: ImportFormat;
  /** 三档结论。 */
  tier: InboxTier;
  /** 命中的优先级 1–7（内部用）。 */
  matched: number;
  /** 归一化后的原始行程（修复前）；认不出时为 null。 */
  trip: TripData | null;
  /** 契约解析结果（自然语言日程 / 认不出时为 null）。 */
  parsed: ParseResult | null;
  /** 校验问题全文（含修复选项；修复前）。 */
  issues: ImportIssue[];
  /** 提取过程说明（已转成人话，不含内部术语）。 */
  notes: InboxIssue[];
  /** 契约解析级别；自然语言日程 / 认不出为 L3。 */
  level: ParseResult['level'];
  /** 摘要（认不出时为 null）。 */
  summary: ImportSummary | null;
  /** 原始文本（仅留在浏览器内）。 */
  raw: string;
  /** 重新校验时的选项（与初次解析保持一致）。 */
  validateOptions: ValidateOptions;
}

/** 粗查 JSON 是否具备可解析的行程形状（缺数组字段时跳过，避免后续抛错）。 */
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

/** 尝试把一段文本解析成 JSON 行程；不是行程时返回 null。 */
function parseJsonTripCandidate(text: string): TripData | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!looksLikeTripData(parsed) || !hasTripShape(parsed)) return null;
  const result = parseImport(trimmed, { includeSandboxPreview: false });
  return result.recognizable && result.payload ? result.payload.trip : null;
}

/** 自然语言日程的摘要。 */
function summaryOfTrip(trip: TripData): ImportSummary {
  return {
    days: trip.days?.length ?? 0,
    places: trip.places?.length ?? 0,
    segments: trip.segments?.length ?? 0,
    budget_items: trip.budget_items?.length ?? 0,
    phases: 0,
    meals: Object.keys(trip.meals ?? {}).length,
    ratings: Object.keys(trip.ratings ?? {}).length,
  };
}

/** 由契约解析结果构造分析。 */
function analysisFromParse(
  input: string,
  parsedText: string,
  matched: number,
  notes: InboxIssue[],
  format: ImportFormat,
  source: ImportSourceChannel,
  validateOptions: ValidateOptions,
): ImportAnalysis {
  const result = parseImport(parsedText, { includeSandboxPreview: false });
  const base = {
    source,
    format,
    matched,
    raw: input,
    validateOptions,
  } as const;

  if (!result.recognizable || !result.payload) {
    const reason = result.rejection?.reason ?? '认不出这份内容里的行程数据。';
    return {
      ...base,
      tier: 'unknown',
      trip: null,
      parsed: result,
      issues: result.issues,
      notes: [
        ...notes,
        {
          code: INBOX_ISSUE_CODES.NOT_RECOGNIZED,
          message: `认不出这份内容里的行程数据（${reason}）。请换一份完整的行程文件，或让 AI 按「行程文件」的格式重新给一份。`,
        },
      ],
      level: result.level,
      summary: null,
    };
  }

  const tier: InboxTier =
    result.level === 'L2' || result.level === 'L3' ? 'needs_confirm' : 'adoptable';
  return {
    ...base,
    tier,
    trip: result.payload.trip,
    parsed: result,
    issues: result.issues,
    notes,
    level: result.level,
    summary: result.summary,
  };
}

/** 构造「自然语言日程」分析（没有契约解析结果）。 */
function scheduleAnalysis(
  input: string,
  plainText: string,
  matched: number,
  source: ImportSourceChannel,
  preamble: InboxIssue[],
): ImportAnalysis | null {
  const schedule = extractNaturalSchedule(plainText);
  if (!schedule) return null;
  return {
    source,
    format: 'schedule',
    tier: 'needs_confirm',
    matched,
    trip: schedule.trip,
    parsed: null,
    issues: [],
    notes: [...preamble, ...schedule.issues],
    level: 'L3',
    summary: summaryOfTrip(schedule.trip),
    raw: input,
    validateOptions: {},
  };
}

/** 认不出时的分析。 */
function unknownAnalysis(
  input: string,
  matched: number,
  source: ImportSourceChannel,
  format: ImportFormat,
  message: string,
  parsed: ParseResult | null = null,
): ImportAnalysis {
  return {
    source,
    format,
    tier: 'unknown',
    matched,
    trip: null,
    parsed,
    issues: parsed?.issues ?? [],
    notes: [{ code: INBOX_ISSUE_CODES.NOT_RECOGNIZED, message }],
    level: 'L3',
    summary: null,
    raw: input,
    validateOptions: {},
  };
}

/** 单次导入分析（导入页唯一入口）。 */
export function analyzeImport(input: string): ImportAnalysis {
  const text = input ?? '';
  if (text.trim() === '') {
    return unknownAnalysis(text, 7, 'inbox_text', 'unknown', '没有收到任何内容。');
  }

  /* 1 契约包 HTML */
  if (text.includes('<!--TRIP-DATA:BEGIN')) {
    const region = extractDataRegion(text);
    const fingerprint = region.markerParams['fingerprint'] ?? null;
    return analysisFromParse(
      text,
      text,
      1,
      [],
      'contract_html',
      'inbox_html',
      { html: text, declaredFingerprint: fingerprint },
    );
  }

  /* 2 纯 JSON */
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && parseJsonTripCandidate(trimmed) !== null) {
    return analysisFromParse(text, trimmed, 2, [], 'json', 'inbox_json', {});
  }

  /* 3 Markdown 围栏 JSON */
  for (const block of extractFencedBlocks(text)) {
    if (parseJsonTripCandidate(block) === null) continue;
    return analysisFromParse(
      text,
      block,
      3,
      [{ code: INBOX_ISSUE_CODES.JSON_FOUND_IN_FENCE, message: '已从代码块里取出行程数据，代码块外的说明文字不会导入。' }],
      'fenced_json',
      'inbox_json',
      {},
    );
  }

  /* 4 长文本里夹带的 JSON */
  const scanned = scanJsonInText(text);
  if (scanned !== null) {
    return analysisFromParse(
      text,
      scanned,
      4,
      [{ code: INBOX_ISSUE_CODES.JSON_FOUND_IN_TEXT, message: '已从长文本里取出行程数据，其余文字不会导入。' }],
      'embedded_json',
      'inbox_json',
      {},
    );
  }

  /* 5 结构化 HTML 但没有数据区标记 */
  const looksHtml = detectChannel(text).channel === 'P2' && /<[a-zA-Z][^>]*>/.test(text);
  if (looksHtml) {
    const parsed = analysisFromParse(text, text, 5, [], 'free_html', 'inbox_html', { html: text });
    if (parsed.tier !== 'unknown' && parsed.trip) return parsed;
    const schedule = scheduleAnalysis(text, htmlToPlainText(text), 5, 'inbox_html', [
      {
        code: INBOX_ISSUE_CODES.HTML_WITHOUT_DATA,
        message: '这份网页里没有找到完整的行程数据，只能按页面上的文字尽量整理，可能会缺项。',
      },
    ]);
    if (schedule) return schedule;
    return unknownAnalysis(
      text,
      5,
      'inbox_html',
      'unknown',
      '这份网页里没有找到可用的行程内容，请换一份完整的行程文件再试。',
      parsed.parsed,
    );
  }

  /* 6 自然语言日程 */
  const schedule = scheduleAnalysis(text, text, 6, 'inbox_text', []);
  if (schedule) return schedule;

  /* 7 认不出 */
  return unknownAnalysis(
    text,
    7,
    'inbox_text',
    'unknown',
    '认不出这份内容里的行程数据。请换一份完整的行程文件，或让 AI 按「行程文件」的格式重新给一份。',
  );
}

/** 导入选项（供修复重算时复用解析口径）。 */
export type AnalysisParseOptions = ParseOptions;

/** 问题的稳定键（供界面与逐条修复共用同一口径）。 */
export { issueKey };

/** 修复重算需要的动作映射类型。 */
export type IssueDecisions = Record<string, AutoFixActionId>;
