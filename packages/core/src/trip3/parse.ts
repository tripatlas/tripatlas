/**
 * Trip v3 输出解析：提取 JSON → 语义校验 → 编译器编译 → 用只读导入校验兜底。
 * 任何 blocking 问题都返回带路径的 issue，供上层做「带错修复」重试或展示给用户。
 */
import { parseImport } from '../parser/index.js';
import { compileTrip, normalizeTripV3, type CompileTripV3Result } from './compile.js';
import { validateTripV3, type TripV3Issue, type TripV3PlanContext } from './validate.js';
import type { TripV3 } from './types.js';

export interface ParseTripV3Options {
  plan: TripV3PlanContext;
}

export interface ParseTripV3Failure {
  ok: false;
  /** 给用户/修复调用看的第一条主错误。 */
  message: string;
  issues: TripV3Issue[];
  /** 是否拿到了可解析的 JSON（用于判断能否带 issue 修复）。 */
  parsed: boolean;
}

export interface ParseTripV3Success extends CompileTripV3Result {
  ok: true;
  issues: TripV3Issue[];
}

export type ParseTripV3Result = ParseTripV3Success | ParseTripV3Failure;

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

function blockingOf(issues: readonly TripV3Issue[]): TripV3Issue[] {
  return issues.filter((issue) => issue.severity === 'blocking');
}

export function formatTripV3Issues(issues: readonly TripV3Issue[]): string {
  const list = issues.slice(0, 4).map((issue) => `${issue.path}：${issue.message}`);
  return list.join('；');
}

/**
 * 解析模型输出的 Trip v3 文本。
 */
export function parseTripV3Output(raw: string, options: ParseTripV3Options): ParseTripV3Result {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) {
    const issues: TripV3Issue[] = [
      { severity: 'blocking', code: 'TRIP3_NO_JSON', path: '/', message: '输出中没有找到 JSON 对象' },
    ];
    return { ok: false, message: '模型输出不是合法 JSON 对象', issues, parsed: false };
  }
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(jsonText);
  } catch (error) {
    const issues: TripV3Issue[] = [
      {
        severity: 'blocking',
        code: 'TRIP3_JSON_SYNTAX',
        path: '/',
        message: `JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
      },
    ];
    return { ok: false, message: '模型输出的 JSON 无法解析', issues, parsed: false };
  }
  return parseTripV3Value(parsedValue, options);
}

/** 解析已经解析成 JS 值的 v3（也供服务端/编辑场景复用）。 */
export function parseTripV3Value(value: unknown, options: ParseTripV3Options): ParseTripV3Result {
  const { plan } = options;
  // 轻量兼容：模型若包了一层 {trip:{...}}，剥掉
  let root = value;
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    const record = root as Record<string, unknown>;
    if (record['v'] === undefined && record['trip'] && typeof record['trip'] === 'object') {
      root = record['trip'];
    }
  }
  const validationIssues = validateTripV3(root, plan);
  const blocking = blockingOf(validationIssues);
  if (blocking.length > 0) {
    return {
      ok: false,
      message: `Trip v3 校验未通过：${formatTripV3Issues(blocking)}`,
      issues: validationIssues,
      parsed: true,
    };
  }
  const normalized = normalizeTripV3(root as TripV3, plan);
  const compiled = compileTrip(normalized, plan);
  // 用只读渲染视图再走一遍旧导入校验兜底（结构/引用/节点 key 等硬约束）
  const imported = parseImport(JSON.stringify({ trip: compiled.view }), { includeSandboxPreview: false });
  if (!imported.recognizable || imported.level === 'L3' || imported.level === 'L2' || !imported.payload?.trip) {
    const first = imported.issues.find((issue) => issue.severity === 'blocking');
    const issues: TripV3Issue[] = [
      ...compiled.issues,
      {
        severity: 'blocking',
        code: 'TRIP3_VIEW_INVALID',
        path: '/',
        message: `编译视图未通过结构校验：${first?.message ?? '未知错误'}`,
      },
    ];
    return {
      ok: false,
      message: `Trip v3 编译视图未通过结构校验：${first?.message ?? '未知错误'}`,
      issues,
      parsed: true,
    };
  }
  return { ok: true, ...compiled, issues: [...compiled.issues, ...validationIssues.filter((i) => i.severity === 'warn')] };
}
