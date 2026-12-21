/**
 * Trip v1 输出解析：提取 JSON → 语义校验 → 编译器编译 → 用只读导入校验兜底。
 * 任何 blocking 问题都返回带路径的 issue，供上层做「带错修复」重试或展示给用户。
 */
import { validateTripData } from '../parser/validate.js';
import { compileTrip, normalizeTrip, type CompileTripResult } from './compile.js';
import { validateTrip, type TripIssue, type TripPlanContext } from './validate.js';
import type { Trip } from './types.js';

export interface ParseTripOptions {
  plan: TripPlanContext;
}

export interface ParseTripFailure {
  ok: false;
  /** 给用户/修复调用看的第一条主错误。 */
  message: string;
  issues: TripIssue[];
  /** 是否拿到了可解析的 JSON（用于判断能否带 issue 修复）。 */
  parsed: boolean;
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
 * 解析模型输出的 Trip v1 文本。
 */
export function parseTripOutput(raw: string, options: ParseTripOptions): ParseTripResult {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) {
    const issues: TripIssue[] = [
      { severity: 'blocking', code: 'TRIP_NO_JSON', path: '/', message: '输出中没有找到 JSON 对象' },
    ];
    return { ok: false, message: '模型输出不是合法 JSON 对象', issues, parsed: false };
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
    return { ok: false, message: '模型输出的 JSON 无法解析', issues, parsed: false };
  }
  return parseTripValue(parsedValue, options);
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
  const validationIssues = validateTrip(root, plan);
  const blocking = blockingOf(validationIssues);
  if (blocking.length > 0) {
    return {
      ok: false,
      message: `行程校验未通过：${formatTripIssues(blocking)}`,
      issues: validationIssues,
      parsed: true,
    };
  }
  const normalized = normalizeTrip(root as Trip, plan);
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
    };
  }
  return { ok: true, ...compiled, issues: [...compiled.issues, ...validationIssues.filter((i) => i.severity === 'warn')] };
}
