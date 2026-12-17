/**
 * 导入解析器统一入口（导入解析器总体流程）。
 * ---------------------------------------------------------------
 * 流程：通道检测 → 数据区提取 → 7 维校验 → 四级判定（L0/L1/L2/L3）。
 *
 * 【重要口径】
 * - **默认不自动应用修复**：解析结果保持原样，保证「导出 → 解析 → 再导出」的**往返无损**；
 * 是否应用某条修复由用户在导入预检面板逐条选择（`options.applyFixes`）。
 * - **导入只覆盖行程域**：解析产物只有 `TripData` 与派生阶段，绝不触碰账单域。
 */

import type { Phase, TripData } from '../types/index.js';
import { extractDataRegion, repairJson } from '../contract/markers.js';
import { derivePhases, deriveStayBases } from '../phase/index.js';
import { detectChannel, looksLikeTripData } from './detect.js';
import { parseFreeHtml } from './heuristics.js';
import { validateTripData, type ValidateOptions } from './validate.js';
import { buildDegradationReport } from './degradation.js';
import { actionCanFix, applyAutoFixes, applyIssueFixes, issueKey } from './autofix.js';
import { buildSandboxPreview } from './sandbox.js';
import { ISSUE_CODES, locate, makeIssue } from './issues.js';
import type { AutoFixActionId, ImportIssue, ParseResult, TripPayload } from './types.js';

/** 解析选项。 */
export interface ParseOptions extends ValidateOptions {
  /** 需要应用自动修复的问题码（`['*']` = 全部）。默认不应用。 */
  applyFixes?: string[];
  /** 按问题逐条选择修复动作（键为 `issueKey(issue)`）。优先于 `applyFixes`。 */
  fixDecisions?: Record<string, AutoFixActionId>;
  /** 是否生成 沙箱预览（默认 true）。 */
  includeSandboxPreview?: boolean;
}

/** 修复后重新校验得到的结果（导入页实时预检用）。 */
export interface ResolvedImport {
  trip: TripData;
  phases: Phase[];
  issues: ImportIssue[];
  level: 'L0' | 'L1' | 'L2';
  summary: ParseResult['summary'];
}

/**
 * 应用逐条修复选择并重新校验。
 *
 * @param trip 原始行程数据（修复前）
 * @param issues 原始问题列表（修复前校验得到）
 * @param decisions 逐条修复选择，键为 `issueKey(issue)`
 * @param validateOptions 与初次解析一致的校验选项（如 HTML 指纹校验所需字段）
 */
export function resolveImportIssues(
  trip: TripData,
  issues: ImportIssue[],
  decisions: Record<string, AutoFixActionId>,
  validateOptions: ValidateOptions = {},
): ResolvedImport {
  const fixed = applyIssueFixes(trip, issues, decisions);
  const remaining = validateTripData(fixed, validateOptions);
  const phases = derivePhasesForTrip(fixed);
  return {
    trip: fixed,
    phases,
    issues: remaining,
    level: grade(remaining),
    summary: buildSummary(fixed, phases),
  };
}

/** L3 的三条下一步（导入解析器总体流程 / AI 产出质量不可控时的容错与校验策略）。 */
const L3_NEXT_STEPS: readonly string[] = [
  '重新让 AI 生成 HTML，并确认数据区标记 <!--TRIP-DATA:BEGIN--> 与其中的 JSON 完整无缺',
  '改用「粘贴 JSON」通道（P3）直接导入结构化数据',
  '先用 iframe 沙箱预览模式看看内容，再决定是否手工补录',
];

/** 由行程数据派生阶段（阶段不写回 TripData）。 */
export function derivePhasesForTrip(trip: TripData): Phase[] {
  const bases = deriveStayBases(trip);
  return derivePhases(bases, trip.days);
}

/** 统计摘要。 */
function buildSummary(trip: TripData | undefined, phases: Phase[]): ParseResult['summary'] {
  return {
    days: trip?.days.length ?? 0,
    places: trip?.places.length ?? 0,
    segments: trip?.segments.length ?? 0,
    budget_items: trip?.budget_items.length ?? 0,
    phases: phases.length,
    meals: Object.keys(trip?.meals ?? {}).length,
    ratings: Object.keys(trip?.ratings ?? {}).length,
  };
}

/** 四级判定（导入的 7 个校验维度与定级规则 定级算法）。 */
function grade(issues: ImportIssue[]): 'L0' | 'L1' | 'L2' {
  if (issues.some((issue) => issue.severity === 'blocking')) return 'L2';
  if (issues.some((issue) => issue.severity === 'warn')) return 'L1';
  return 'L0';
}

/**
 * 解析导入内容。
 *
 * @param input 用户粘贴 / 上传的文本（HTML 或 JSON）
 * @param options 解析选项
 */
export function parseImport(input: string, options: ParseOptions = {}): ParseResult {
  const detection = detectChannel(input);

  /* ── 完全无法识别 → L3 ─────────────────────────────── */
  if (!detection.recognizable) {
    const issues: ImportIssue[] = [
      makeIssue({
        code: ISSUE_CODES.DATA_NOT_RECOGNIZABLE,
        severity: 'blocking',
        category: 'structure',
        message: detection.reason,
        location: locate('/', '输入内容', { entity: 'trip' }),
        impact: '无法提取任何结构化行程数据',
      }),
    ];
    return {
      channel: detection.channel,
      level: 'L3',
      recognizable: false,
      issues,
      summary: buildSummary(undefined, []),
      rejection: {
        level: 'L3',
        reason: detection.reason,
        nextSteps: [...L3_NEXT_STEPS],
      },
    };
  }

  /* ── 纯 JSON ───────────────────────────────────── */
  if (detection.channel === 'P3') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(repairJson(input.trim()));
    } catch (error) {
      return buildL3(
        'P3',
        `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!looksLikeTripData(parsed)) {
      return buildL3('P3', 'JSON 结构不是行程契约（缺少 trip / title+days）');
    }
    const trip = extractTrip(parsed);
    return finish(trip, input, options, null, []);
  }

  /* ── 标准单文件 HTML ───────────────────────────── */
  if (detection.channel === 'P1') {
    const region = extractDataRegion(input);
    if (!region.found || region.raw === null) {
      return buildL3('P1', '检测到数据区标记，但数据区内容为空');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(repairJson(region.raw));
    } catch (error) {
      return buildL3(
        'P1',
        `数据区 JSON 语法错误：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!looksLikeTripData(parsed)) {
      return buildL3('P1', '数据区 JSON 结构不是行程契约（缺少 trip / title+days）');
    }
    const trip = extractTrip(parsed);
    return finish(trip, input, options, region.markerParams['fingerprint'] ?? null, []);
  }

  /* ── 自由 HTML，尽力解析 ───────────────────────── */
  const heuristic = parseFreeHtml(input);
  if (!heuristic.trip) {
    return buildL3('P2', '自由 HTML 中没有识别出任何可用的行程内容');
  }
  // 「无任何可识别内容」→ L3（AI 产出质量不可控时的容错与校验策略 L3 行：完全无法识别 → 拒绝 + 3 条下一步）
  const draft = heuristic.trip;
  const recognizable =
    draft.places.length > 0 ||
    draft.days.length > 0 ||
    draft.segments.length > 0 ||
    draft.budget_items.length > 0;
  if (!recognizable) {
    return buildL3('P2', '自由 HTML 中没有识别出任何可用的行程内容');
  }
  const warnings = [...heuristic.warnings];
  if (heuristic.issues.length > 0) warnings.push(`启发式解析产生 ${heuristic.issues.length} 条提示`);
  return finish(heuristic.trip, input, options, null, heuristic.issues, {
    confidence: heuristic.confidence,
    warnings,
  });
}

/** 构造 L3 结果。 */
function buildL3(channel: 'P1' | 'P2' | 'P3', reason: string): ParseResult {
  const issues: ImportIssue[] = [
    makeIssue({
      code: ISSUE_CODES.DATA_JSON_SYNTAX_ERROR,
      severity: 'blocking',
      category: 'structure',
      message: reason,
      location: locate('/', '输入内容', { entity: 'trip' }),
      impact: '无法提取任何结构化行程数据，原数据保持不变',
    }),
  ];
  return {
    channel,
    level: 'L3',
    recognizable: false,
    issues,
    summary: buildSummary(undefined, []),
    rejection: { level: 'L3', reason, nextSteps: [...L3_NEXT_STEPS] },
  };
}

/** 从载荷里取出 `TripData`。 */
function extractTrip(parsed: unknown): TripData {
  if (parsed && typeof parsed === 'object' && 'trip' in (parsed as Record<string, unknown>)) {
    return (parsed as { trip: TripData }).trip;
  }
  return parsed as TripData;
}

/** 收尾：校验 → 定级 → 组装结果。 */
function finish(
  trip: TripData,
  html: string,
  options: ParseOptions,
  declaredFingerprint: string | null,
  extraIssues: ImportIssue[],
  extra?: { confidence: string; warnings: string[] },
): ParseResult {
  const issues = [...extraIssues];

  issues.push(
    ...validateTripData(trip, {
      ...options,
      html,
      declaredFingerprint: options.declaredFingerprint ?? declaredFingerprint ?? null,
    }),
  );

  const validateOptions: ValidateOptions = {
    ...options,
    html,
    declaredFingerprint: options.declaredFingerprint ?? declaredFingerprint ?? null,
  };

  const decisionEntries = Object.entries(options.fixDecisions ?? {});
  const hasDecisionFix = decisionEntries.some(([key]) => {
    const target = issues.find((issue) => issueKey(issue) === key);
    const action = options.fixDecisions?.[key];
    return target !== undefined && action !== undefined && actionCanFix(target, action);
  });

  let fixed = trip;
  let finalIssues = issues;
  if (hasDecisionFix) {
    fixed = applyIssueFixes(trip, issues, options.fixDecisions ?? {});
    finalIssues = [...extraIssues, ...validateTripData(fixed, validateOptions)];
  } else if (options.applyFixes && options.applyFixes.length > 0) {
    fixed = applyAutoFixes(trip, issues, options.applyFixes);
    finalIssues = [...extraIssues, ...validateTripData(fixed, validateOptions)];
  }

  const phases = derivePhasesForTrip(fixed);
  const level = grade(finalIssues);
  const payload: TripPayload = { trip: fixed, phases };

  const result: ParseResult = {
    channel: detectChannel(html).channel,
    level,
    recognizable: true,
    payload,
    issues: finalIssues,
    summary: buildSummary(fixed, phases),
  };

  if (level === 'L1') {
    result.degradation = buildDegradationReport(fixed, finalIssues);
  }
  if (options.includeSandboxPreview !== false && detectChannel(html).channel === 'P2') {
    result.preview = {
      html: buildSandboxPreview(html, extra?.warnings ?? []),
      warnings: extra?.warnings ?? [],
    };
  }
  if (options.declaredFingerprint && options.declaredFingerprint !== undefined) {
    result.skeletonMismatch = issues.some(
      (issue) =>
        issue.code === ISSUE_CODES.SKELETON_TAMPERED ||
        issue.code === ISSUE_CODES.SKELETON_FOREIGN,
    );
  }

  return result;
}

export * from './types.js';
export * from './issues.js';
export { detectChannel, looksLikeTripData } from './detect.js';
export type { ImportChannel, ChannelDetection } from './detect.js';
export { validateTripData, CONTENT_DIMENSIONS, CONTENT_DIMENSION_LABELS } from './validate.js';
export { buildDegradationReport } from './degradation.js';
export { applyAutoFixes, applyIssueFixes, issueKey, isFixableIssue, actionCanFix } from './autofix.js';
export { parseFreeHtml, detectSegmentMode } from './heuristics.js';
export type { HeuristicResult } from './heuristics.js';
export { buildSandboxPreview, buildSandboxFrame, SANDBOX_ATTRS, SANDBOX_CSP } from './sandbox.js';
// 收件箱分层识别：只判断「是哪一类」，解析与校验仍走上面的 parseImport。
// 注意：`inbox.ts` 反向引用本文件的 `parseImport`，是**运行期**调用（不是模块初始化期），
// 因此这里的循环依赖是安全的。
export {
  classifyInbox,
  extractFencedBlocks,
  extractNaturalSchedule,
  htmlToPlainText,
  matchJsonBraces,
  scanJsonInText,
  INBOX_ISSUE_CODES,
} from './inbox.js';
export type { InboxIssue, InboxResult, InboxTier } from './inbox.js';
export { analyzeImport } from './analysis.js';
export type {
  ImportAnalysis,
  ImportFormat,
  ImportSourceChannel,
  IssueDecisions,
} from './analysis.js';
