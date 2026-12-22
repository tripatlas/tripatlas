/**
 * 行程输出解析：提取 JSON → 语义校验 → 编译器编译 → 用只读导入校验兜底。
 * 任何 blocking 问题都返回带路径的 issue，供上层做「带错修复」重试或展示给用户。
 */
import { validateTripData } from './validation/validate.js';
import { coerceReminderCategories, compileTrip, normalizeTrip, type CompileTripResult } from './compile.js';
import { mergeTripIssues } from './diagnostics.js';
import { normalizeTripCoords, validateTrip, type TripIssue, type TripPlanContext } from './validate.js';
import type { Trip } from './types.js';

export interface ParseTripOptions {
  plan: TripPlanContext;
  /** 仅生成（新建行程）路径使用：要求模型返回的天数等于目标天数；编辑/导入不传。 */
  expectedDays?: number;
}

/** 输出解析失败类型（用于界面提示与后续失败统计）。 */
export type TripParseFailureKind =
  | 'no_json'
  | 'syntax'
  | 'shape'
  | 'invalid_op'
  | 'validation'
  | 'compile'
  | 'view_invalid';

export interface ParseTripFailure {
  ok: false;
  /** 给用户/修复调用看的第一条主错误。 */
  message: string;
  issues: TripIssue[];
  /** 是否拿到了可解析的 JSON（用于判断能否带 issue 修复）。 */
  parsed: boolean;
  /** 失败类型分类（供排障与统计）。 */
  failure_kind?: TripParseFailureKind;
}

export interface ParseTripSuccess extends CompileTripResult {
  ok: true;
  issues: TripIssue[];
}

export type ParseTripResult = ParseTripSuccess | ParseTripFailure;

/** 从模型输出文本中提取第一个平衡的 JSON 对象（容忍 Markdown 围栏与前后说明文字）。 */
export function extractJsonObject(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = fenced?.[1] ? [fenced[1].trim(), text] : [text];
  for (const candidate of candidates) {
    const start = candidate.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i += 1) {
      const ch = candidate[i];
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
        if (depth === 0) return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}

/** 从模型输出文本中提取第一个平衡的 JSON 数组（容忍 Markdown 围栏与前后说明文字）。 */
export function extractJsonArray(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = fenced?.[1] ? [fenced[1].trim(), text] : [text];
  for (const candidate of candidates) {
    const start = candidate.indexOf('[');
    if (start < 0) continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < candidate.length; i += 1) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}

function blockingOf(issues: readonly TripIssue[]): TripIssue[] {
  return issues.filter((issue) => issue.severity === 'blocking');
}

export function formatTripIssues(issues: readonly TripIssue[]): string {
  const list = issues.slice(0, 4).map((issue) => `${issue.path}：${issue.message}`);
  return list.join('；');
}

/**
 * 解析模型输出的行程文本。
 */
export function parseTripOutput(raw: string, options: ParseTripOptions): ParseTripResult {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) {
    const issues: TripIssue[] = [
      { severity: 'blocking', code: 'TRIP_NO_JSON', path: '/', message: '输出中没有找到 JSON 对象' },
    ];
    return {
      ok: false,
      message: '模型输出不是合法 JSON 对象',
      issues,
      parsed: false,
      failure_kind: 'no_json',
    };
  }
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(jsonText);
  } catch (error) {
    const issues: TripIssue[] = [
      {
        severity: 'blocking',
        code: 'TRIP_JSON_SYNTAX',
        path: '/',
        message: `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
      },
    ];
    return { ok: false, message: '模型输出的 JSON 无法解析', issues, parsed: false, failure_kind: 'syntax' };
  }
  return parseTripValue(parsedValue, options);
}

/**
 * AI 输出的坐标作为模型坐标保留：入口归一为 GCJ-02 并标记 source:'ai'（缺省精度 approximate）；
 * 非法坐标直接丢弃，避免模型幻觉阻断整份行程解析。
 */
function sanitizeModelCoords(root: unknown): unknown {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return root;
  const record = root as Record<string, unknown>;
  const places = record['places'];
  if (!places || typeof places !== 'object' || Array.isArray(places)) return root;
  const nextPlaces: Record<string, unknown> = {};
  for (const [id, rawPlace] of Object.entries(places as Record<string, unknown>)) {
    if (!rawPlace || typeof rawPlace !== 'object' || Array.isArray(rawPlace)) {
      nextPlaces[id] = rawPlace;
      continue;
    }
    const rawRecord = rawPlace as Record<string, unknown>;
    const place: Record<string, unknown> = { ...rawRecord };
    delete place['lat'];
    delete place['lng'];
    delete place['crs'];
    delete place['precision'];
    delete place['source'];
    if ('coords' in rawRecord) {
      const normalized = normalizeTripCoords(rawRecord['coords'], 'ai');
      if (normalized) place['coords'] = normalized;
      else delete place['coords'];
    }
    nextPlaces[id] = place;
  }
  return { ...record, places: nextPlaces };
}

/** 解析已经解析成 JS 值的 v1（也供服务端/编辑场景复用）。 */
export function parseTripValue(value: unknown, options: ParseTripOptions): ParseTripResult {
  const { plan } = options;
  // 轻量兼容：模型若包了一层 {trip:{...}}，剥掉
  let root = value;
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    const record = root as Record<string, unknown>;
    if (record['v'] === undefined && record['trip'] && typeof record['trip'] === 'object') {
      root = record['trip'];
    }
  }
  // 模型坐标按模型坐标入口归一（source:'ai'），缺失或非法时由统一坐标管线按需解析。
  root = sanitizeModelCoords(root);
  // 完整行程允许模型自造提醒分类：校验前先归一到允许分类（补丁 addReminder 不走这里）。
  const prepared = coerceReminderCategories(root);
  const validationIssues = validateTrip(prepared, plan, options.expectedDays !== undefined ? { expectedDays: options.expectedDays } : undefined);
  const blocking = blockingOf(validationIssues);
  if (blocking.length > 0) {
    return {
      ok: false,
      message: `行程校验未通过：${formatTripIssues(blocking)}`,
      issues: validationIssues,
      parsed: true,
      failure_kind: 'validation',
    };
  }
  const normalized = normalizeTrip(prepared as Trip, plan);
  const compiled = compileTrip(normalized, plan);
  // 用只读渲染视图再走一遍视图契约校验兜底（结构/引用/节点 key 等硬约束）
  const viewIssues = validateTripData(compiled.view);
  const firstViewBlocking = viewIssues.find((issue) => issue.severity === 'blocking');
  if (firstViewBlocking) {
    const first = firstViewBlocking;
    const issues: TripIssue[] = [
      ...compiled.issues,
      {
        severity: 'blocking',
        code: 'TRIP_VIEW_INVALID',
        path: '/',
        message: `编译视图未通过结构校验：${first?.message ?? '未知错误'}`,
      },
    ];
    return {
      ok: false,
      message: `行程视图未通过结构校验：${first?.message ?? '未知错误'}`,
      issues,
      parsed: true,
      failure_kind: 'view_invalid',
    };
  }
  return { ok: true, ...compiled, issues: mergeTripIssues(validationIssues, compiled.issues) };
}
