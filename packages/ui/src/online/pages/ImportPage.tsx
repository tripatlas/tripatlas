/**
 * 导入页 = 识别 → 确认 → 生效（或存为草稿）。
 * ---------------------------------------------------------------
 * - 粘贴 / 选文件后自动识别（防抖 + 请求序号，过期结果不会覆盖新输入）；
 * - 单次分析：`analyzeImport` 同时产出三档判断、摘要、逐条可修复问题；
 * - 合并计划资料后再逐条修复 / 重新校验，展示与落库的是同一份行程；
 * - 阻塞项严格门禁：
 *   · 可修复项选好处理方式；允许原样保留的项需显式选择（计入“保留 N 项”）；
 *   · 硬性阻断项（没有可执行修法、空行程等）不能通过保存草稿绕过；
 *   · 只认出文字日程 / 没有每日安排 → 只能保存为不可采纳草稿；
 * - 首次导入且可采纳 →「确认导入」（一键生效）或「先存草稿」；
 * - 计划已有正式行程 → 一律先生成草稿、看改动再采纳；
 * - 解析全部在浏览器端完成，后端不接收原始 HTML；界面不出现内部术语与错误码。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pickHostFiles } from '../host.js';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import { IMPORT_DRAFT_NOT_ADOPTABLE_CODE } from '@tripatlas/core';
import { diffTrips } from '@tripatlas/core/edit';
import type { TripData } from '@tripatlas/core/types';
import {
  analyzeImport,
  issueKey,
  resolveImportIssues,
  type AutoFixActionId,
  type ImportAnalysis,
  type ImportIssue,
  type ResolvedImport,
} from '@tripatlas/core/parser';
import { ImportPrecheckPanel } from '../components/ImportPrecheckPanel.js';
import { Icon } from '../components/Icon.js';
import { buildOriginState, resolveBackTarget } from '../lib/navigation.js';
import {
  clearImportSession,
  peekImportSession,
  saveImportSession,
  type ImportSessionSnapshot,
} from '../lib/importSession.js';
import {
  allowsKeepAsIs,
  defaultDecisionFor,
  fieldsForIssue,
  friendlyIssueMessage,
  sanitizeImportCopy,
  uniqueBlockingIssues,
} from '../lib/importIssueCopy.js';
import { mergeImportedTrip, type ImportMergePlanBasics } from '../lib/importMerge.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useOnlineServices } from '../services.js';

/** 识别阶段。 */
type Phase = 'idle' | 'recognizing' | 'done';

/** 建草稿后的去向：直接采纳 / 去确认页 / 只保存为不可采纳草稿。 */
type ImportMode = 'adopt' | 'review' | 'reference';

/** 草稿提示项（与服务端 `DraftIssue` 同形，避免在 UI 侧再造一套类型）。 */
interface DraftIssuePayload {
  code: string;
  message: string;
  fields?: string[];
  kept?: boolean;
}

/** 生成幂等键（重试建草稿时复用同一个键，避免重复建草稿）。 */
function makeMutationId(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  return `import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 默认选中每条阻塞问题的推荐处理方式。 */
function defaultDecisions(issues: readonly ImportIssue[]): Record<string, AutoFixActionId> {
  const map: Record<string, AutoFixActionId> = {};
  for (const issue of uniqueBlockingIssues(issues)) {
    const action = defaultDecisionFor(issue);
    if (action) map[issueKey(issue)] = action;
  }
  return map;
}

/** 合并计划资料（浅拷贝一份，避免原地改动上一次分析结果）。 */
function mergeWithPlan(plan: ImportMergePlanBasics | null, trip: TripData): { trip: TripData; warnings: string[] } {
  const copy = { ...trip, meta: { ...(trip.meta ?? {}) } } as TripData;
  if (!plan) return { trip: copy, warnings: [] };
  return mergeImportedTrip(plan, copy);
}

/** 导入页。 */
export function ImportPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const permissions = usePermissions(planId ?? null);
  const canWrite = permissions.can('itinerary:write');
  const resultRef = useRef<HTMLDivElement | null>(null);
  /** 从确认页返回时恢复的导入表单快照（每个挂载周期只读一次）。 */
  const initialSessionRef = useRef<{
    planId: string | undefined;
    value: ImportSessionSnapshot | null;
  } | null>(null);
  if (initialSessionRef.current === null) {
    initialSessionRef.current = {
      planId,
      value: planId ? peekImportSession(planId) : null,
    };
  }
  const initialSession =
    initialSessionRef.current.planId === planId ? initialSessionRef.current.value : null;
  const restoredDecisionsRef = useRef<Record<string, AutoFixActionId> | null>(
    initialSession?.decisions ?? null,
  );

  const [text, setText] = useState(initialSession?.text ?? '');
  const [fileName, setFileName] = useState(initialSession?.fileName ?? '');
  const [phase, setPhase] = useState<Phase>('idle');
  const [analysis, setAnalysis] = useState<ImportAnalysis | null>(null);
  const [decisions, setDecisions] = useState<Record<string, AutoFixActionId>>(
    initialSession?.decisions ?? {},
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** 已建好但采纳失败的草稿 id（再次点击只重试采纳，不重复建草稿）。 */
  const [pendingDraftId, setPendingDraftId] = useState<string | null>(null);

  /** 计划资料 + 是否已有正式版本（决定“一键导入”还是“先草稿对比”）。 */
  const [planBasics, setPlanBasics] = useState<ImportMergePlanBasics | null>(null);
  const [hasExistingVersion, setHasExistingVersion] = useState<boolean | null>(null);
  const [activeTrip, setActiveTrip] = useState<TripData | null>(null);
  const [preloadError, setPreloadError] = useState<string | null>(null);

  const recognizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  const fileReadSeqRef = useRef(0);
  /** 幂等建草稿尝试：同一份输入与选择只复用同一个幂等键。 */
  const attemptRef = useRef<{ mutationId: string; draftId: string | null; mode: ImportMode } | null>(null);

  const clearRecognizeTimer = useCallback((): void => {
    if (recognizeTimerRef.current !== null) {
      clearTimeout(recognizeTimerRef.current);
      recognizeTimerRef.current = null;
    }
  }, []);

  /**
   * 丢弃“已建草稿但尚未采纳、随后又改主意”的临时草稿：
   * 只清理本页为直接采纳创建的草稿；已交给确认页的草稿不在这里处理。
   */
  const discardAttemptDraft = useCallback((): void => {
    const attempt = attemptRef.current;
    attemptRef.current = null;
    setPendingDraftId(null);
    if (attempt?.draftId && attempt.mode === 'adopt' && planId) {
      void services.drafts.discardDraft(attempt.draftId).catch(() => {
        /* 已被采纳 / 过期 / 放弃的草稿会返回冲突，忽略即可 */
      });
    }
  }, [planId, services]);

  /** 清空全部输入与结果（不处理草稿）。 */
  const resetAll = useCallback((): void => {
    requestSeqRef.current += 1;
    fileReadSeqRef.current += 1;
    clearRecognizeTimer();
    setText('');
    setFileName('');
    setPhase('idle');
    setAnalysis(null);
    setDecisions({});
    setError(null);
    setPendingDraftId(null);
    attemptRef.current = null;
  }, [clearRecognizeTimer]);

  /** 挂载后即消费快照：恢复完成，后续手动打开导入页不再回填旧内容。 */
  useEffect(() => {
    if (planId) clearImportSession(planId);
  }, [planId]);

  /** 清空按钮：同时清理临时孤儿草稿。 */
  const handleClear = useCallback((): void => {
    discardAttemptDraft();
    resetAll();
    clearImportSession(planId);
  }, [discardAttemptDraft, planId, resetAll]);

  /** 读取计划资料与版本列表（决定生效方式）。 */
  useEffect(() => {
    if (!planId) return;
    let alive = true;
    setPlanBasics(null);
    setHasExistingVersion(null);
    setActiveTrip(null);
    setPreloadError(null);
    void (async () => {
      try {
        const [plan, versions, active] = await Promise.all([
          services.plans.getPlan(planId),
          services.itinerary.listVersions(planId),
          services.itinerary.getActiveItinerary(planId),
        ]);
        if (!alive) return;
        if (!plan) throw new Error('计划不存在');
        setPlanBasics(plan);
        setHasExistingVersion(versions.length > 0);
        setActiveTrip(active?.data ?? null);
      } catch (cause) {
        if (alive) setPreloadError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => {
      alive = false;
    };
  }, [planId, services]);

  /* 输入变化 → 防抖识别；只认最新一次输入的结果。 */
  useEffect(() => {
    clearRecognizeTimer();
    discardAttemptDraft();
    const raw = text;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    if (raw.trim() === '') {
      setPhase((prev) => (prev === 'recognizing' ? 'idle' : prev));
      if (analysis) {
        setAnalysis(null);
        setDecisions({});
        setError(null);
      }
      return;
    }

    setPhase('recognizing');
    recognizeTimerRef.current = setTimeout(() => {
      recognizeTimerRef.current = null;
      if (seq !== requestSeqRef.current) return;
      try {
        const next = analyzeImport(raw);
        if (seq !== requestSeqRef.current) return;
        const restored = restoredDecisionsRef.current ?? {};
        restoredDecisionsRef.current = null;
        setAnalysis(next);
        setDecisions({ ...defaultDecisions(next.issues), ...restored });
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setAnalysis(null);
        setDecisions({});
      } finally {
        if (seq === requestSeqRef.current) setPhase('done');
      }
    }, 160);
    return () => clearRecognizeTimer();
    // analysis 只用于判断是否要清掉旧结果，不参与重新识别。
    // discardAttemptDraft 随 planId/services 稳定；不需要因它重跑识别。
  }, [text, clearRecognizeTimer, discardAttemptDraft]);

  /** 卸载时作废未完成的回调。 */
  useEffect(
    () => () => {
      clearRecognizeTimer();
      requestSeqRef.current += 1;
      fileReadSeqRef.current += 1;
    },
    [clearRecognizeTimer],
  );

  /** 识别完成后把结果滚进视野。 */
  useEffect(() => {
    if (phase !== 'done' || !analysis) return;
    resultRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [phase, analysis]);

  /** 读文件：同步亮出「识别中」，读完再交给自动识别。 */
  const handleFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      setError('所选文件超过 5MB 上限');
      return;
    }
    const readSeq = fileReadSeqRef.current + 1;
    fileReadSeqRef.current = readSeq;
    setFileName(file.name);
    setError(null);
    setPhase('recognizing');
    let raw: string;
    try {
      raw = await file.text();
    } catch (cause) {
      if (readSeq !== fileReadSeqRef.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      setPhase('idle');
      return;
    }
    if (readSeq !== fileReadSeqRef.current) return;
    setText(raw);
  };

  const chooseFile = async (): Promise<void> => {
    try {
      const files = await pickHostFiles({ accept: '.html,.htm,.json,.txt,.md', multiple: false, maxBytes: 5 * 1024 * 1024 });
      await handleFile(files[0]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '选择文件失败');
    }
  };

  /** 对某条问题改选处理方式（旧的临时草稿作废并清理）。 */
  const handleDecide = (issue: ImportIssue, actionId: AutoFixActionId): void => {
    setDecisions((prev) => ({ ...prev, [issueKey(issue)]: actionId }));
    setError(null);
    discardAttemptDraft();
  };

  /**
   * 合并计划资料后实时重算：修复后的行程、剩余问题与摘要。
   * 合并放在修复 / 校验之前，保证界面展示与最终落库是同一份行程。
   */
  const computed = useMemo<{
    resolved: ResolvedImport & { summary: NonNullable<ImportAnalysis['summary']> };
    mergeWarnings: string[];
  } | null>(() => {
    if (!analysis?.trip) return null;
    const merged = mergeWithPlan(planBasics, analysis.trip);
    if (!analysis.parsed) {
      const trip = merged.trip;
      const summary = {
        days: trip.days?.length ?? 0,
        places: trip.places?.length ?? 0,
        segments: trip.segments?.length ?? 0,
        budget_items: trip.budget_items?.length ?? 0,
        phases: 0,
        meals: Object.keys(trip.meals ?? {}).length,
        ratings: Object.keys(trip.ratings ?? {}).length,
      };
      return {
        resolved: { trip, phases: [], issues: [], level: 'L2', summary },
        mergeWarnings: merged.warnings,
      };
    }
    const resolved = resolveImportIssues(
      merged.trip,
      analysis.issues,
      decisions,
      analysis.validateOptions,
    ) as ResolvedImport & { summary: NonNullable<ImportAnalysis['summary']> };
    return { resolved, mergeWarnings: merged.warnings };
  }, [analysis, decisions, planBasics]);

  const resolved = computed?.resolved ?? null;
  const mergeWarnings = computed?.mergeWarnings ?? [];

  const originalBlockingIssues = useMemo(
    () => (analysis ? uniqueBlockingIssues(analysis.issues) : []),
    [analysis],
  );
  const originalBlockingByKey = useMemo(
    () => new Map(originalBlockingIssues.map((issue) => [issueKey(issue), issue])),
    [originalBlockingIssues],
  );

  const remainingBlocking = useMemo(
    () => (resolved?.issues ?? []).filter((issue) => issue.severity === 'blocking'),
    [resolved],
  );

  /** 仍存在、且用户明确选择“原样保留”的阻塞项。 */
  const isKeptIssue = useCallback(
    (issue: ImportIssue): boolean => {
      const original = originalBlockingByKey.get(issueKey(issue));
      return Boolean(
        original &&
          allowsKeepAsIs(original) &&
          decisions[issueKey(issue)] === 'keep_as_is',
      );
    },
    [decisions, originalBlockingByKey],
  );

  const keptBlocking = useMemo(
    () => remainingBlocking.filter((issue) => isKeptIssue(issue)),
    [isKeptIssue, remainingBlocking],
  );
  const unresolvedBlocking = useMemo(
    () => remainingBlocking.filter((issue) => !isKeptIssue(issue)),
    [isKeptIssue, remainingBlocking],
  );

  const originalBlockingCount = originalBlockingIssues.length;
  const keptCount = keptBlocking.length;
  const hasTrip = Boolean(analysis?.trip && resolved);
  const hasStructuredTrip = Boolean(analysis?.parsed && resolved && resolved.trip.days.length > 0);
  /** 是否只能保存为不可采纳草稿：只认出文字日程 / 没有每日安排。 */
  const canReferenceDraft = hasTrip && !hasStructuredTrip;
  /** 是否还有未解决的阻塞项（含硬性阻断）。 */
  const hasUnresolvedBlocking = unresolvedBlocking.length > 0;
  /** 可以进入采纳流程（可一键导入或先草稿对比）。 */
  const canAdoptable = hasStructuredTrip && !hasUnresolvedBlocking;
  /** 最终内容与当前生效版本完全一致：不生成草稿，也不升级版本。 */
  const noChanges = Boolean(
    hasStructuredTrip &&
      activeTrip &&
      resolved &&
      !diffTrips(activeTrip, resolved.trip).has_changes,
  );
  /** 计划信息尚未就绪。 */
  const preloadReady = Boolean(planBasics && hasExistingVersion !== null);

  /** 执行主操作：首次直通采纳 / 生成草稿查看 / 保存不可采纳草稿。 */
  const handleAction = async (mode: ImportMode): Promise<void> => {
    if (
      !planId ||
      !analysis ||
      !resolved ||
      !hasTrip ||
      !planBasics ||
      hasExistingVersion === null ||
      busy ||
      !canWrite
    ) {
      return;
    }
    if (mode !== 'reference' && noChanges) return;
    if (mode === 'adopt' && (hasExistingVersion || !canAdoptable)) return;
    if (mode === 'review' && !canAdoptable) return;
    if (mode === 'reference' && !canReferenceDraft) return;

    setBusy(true);
    setError(null);
    try {
      // 换了去向（例如采纳失败后改为先存草稿）：旧的临时草稿先清理，避免留下孤儿。
      if (attemptRef.current && attemptRef.current.mode !== mode) {
        const staleId = attemptRef.current.draftId;
        if (staleId) void services.drafts.discardDraft(staleId).catch(() => {});
        attemptRef.current = null;
        setPendingDraftId(null);
      }
      let attempt = attemptRef.current;
      if (!attempt) {
        attempt = { mutationId: makeMutationId(), draftId: null, mode };
        attemptRef.current = attempt;
      }

      if (!attempt.draftId) {
        // 当前 resolved 已经是“合并计划资料 → 修复 → 重新校验”的最终行程。
        const trip = { ...resolved.trip };

        const allIssues: DraftIssuePayload[] = [];
        const seen = new Set<string>();
        const pushIssue = (issue: DraftIssuePayload): void => {
          const dedupe = `${issue.code}|${issue.message}`;
          if (seen.has(dedupe)) return;
          seen.add(dedupe);
          allIssues.push(issue);
        };

        // 不可采纳标记必须排在最前，不能被下面的截断逻辑挤掉。
        if (mode === 'reference') {
          pushIssue({
            code: IMPORT_DRAFT_NOT_ADOPTABLE_CODE,
            message: analysis.parsed
              ? '这份草稿没有每日安排，只能查看，不能直接采纳为正式行程。请整理成完整行程后再导入。'
              : '只识别出日程文字，地点、日期、交通和预算还没有结构化；这份草稿只能查看，不能直接采纳为正式行程。请整理成完整行程后再导入。',
          });
        }
        for (const issue of resolved.issues) {
          if (issue.severity === 'info') continue;
          pushIssue({
            code: issue.code,
            message: friendlyIssueMessage(issue),
            ...(fieldsForIssue(issue) ? { fields: fieldsForIssue(issue) } : {}),
            ...(issue.severity === 'blocking' && isKeptIssue(issue) ? { kept: true } : {}),
          });
        }
        for (const note of analysis.notes) {
          pushIssue({ code: note.code, message: sanitizeImportCopy(note.message), ...(note.fields ? { fields: note.fields } : {}) });
        }

        // 服务端最多接收 100 条提示；超出部分汇总成一条，避免大导入直接建草稿失败。
        const MAX_DRAFT_ISSUES = 100;
        let issuePayload = allIssues;
        if (allIssues.length > MAX_DRAFT_ISSUES) {
          const keptFirst = allIssues.slice(0, MAX_DRAFT_ISSUES - 1);
          const omitted = allIssues.length - keptFirst.length;
          issuePayload = [
            ...keptFirst,
            { code: 'IMPORT_ISSUES_TRUNCATED', message: `另有 ${omitted} 条提示未逐条列出。` },
          ];
        }

        const created = await services.drafts.createDraft(planId, {
          payload: trip,
          source_channel: analysis.source,
          issues: issuePayload,
          client_mutation_id: attempt.mutationId,
        });
        attempt.draftId = created.id;
        if (mode === 'adopt') setPendingDraftId(created.id);
      }

      if (attempt.mode === 'review' || attempt.mode === 'reference') {
        const draftId = attempt.draftId;
        // 草稿交给确认页处理，不能在 resetAll 时被当成孤儿清理。
        attemptRef.current = null;
        // 快照表单，确认页返回时恢复到离开前的粘贴内容与逐条选择。
        saveImportSession(planId, { text, fileName, decisions });
        resetAll();
        navigate(`/plans/${planId}/drafts/${draftId}`, { state: buildOriginState(location) });
        return;
      }

      await services.drafts.adoptDraft(attempt.draftId);
      attemptRef.current = null;
      clearImportSession(planId);
      resetAll();
      navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!planId) return <div>缺少计划 id</div>;

  const tier: ImportAnalysis['tier'] | null = analysis
    ? !analysis.trip
      ? 'unknown'
      : canAdoptable
        ? 'adoptable'
        : 'needs_confirm'
    : null;

  const tierLabel = tier === 'adoptable' ? '能采纳' : tier === 'needs_confirm' ? '要确认' : '认不出';
  const tierHint = !analysis
    ? ''
    : tier === 'unknown'
      ? '认不出里面的行程数据，可以换一份完整内容再试。'
      : canAdoptable
        ? noChanges
          ? '内容与当前行程完全一致，不需要导入，也不会生成新版本。'
          : hasExistingVersion
            ? keptCount > 0
              ? `已处理完，并保留 ${keptCount} 项原样。下一步先看改动，再决定是否采纳。`
              : '内容完整。计划里已有行程，下一步先看改动，再决定是否采纳。'
            : keptCount > 0
              ? `已处理完，并保留 ${keptCount} 项原样，确认后即可生效。`
              : originalBlockingCount > 0
                ? `已按推荐方式处理好 ${originalBlockingCount} 处问题，确认后即可生效。`
                : '内容完整，可以直接用。'
        : canReferenceDraft
          ? analysis.parsed
            ? '导入内容里没有每日安排，只能先保存为不可采纳草稿查看。'
            : '只认出了日程文字，地点、日期、交通和预算还没识别到；只能保存为不可采纳草稿查看。'
          : `有 ${unresolvedBlocking.length} 处没法在导入时自动处理，请修改原文后重新导入。`;

  const summary = resolved?.summary ?? analysis?.summary ?? null;
  const errorNotice = error || preloadError ? (
    <div className="ta-notice ta-notice--danger" data-testid="import-error">
      {error ?? preloadError}
    </div>
  ) : null;

  const existingPlanNotice =
    analysis && tier && canAdoptable && hasExistingVersion && !noChanges ? (
      <div className="ta-small ta-muted" style={{ marginTop: 8 }} data-testid="import-existing-version-note">
        这个计划已经有正式行程，导入不会直接覆盖：先生成草稿，看完改动后再采纳。
      </div>
    ) : noChanges ? (
      <div className="ta-notice ta-notice--info" style={{ marginTop: 8 }} data-testid="import-no-changes">
        内容与当前行程完全一致，不需要导入，也不会生成新版本。
      </div>
    ) : null;

  const actionBar = hasTrip ? (
    <div className="ta-import-actions" data-testid="import-action-bar">
      <div className="ta-import-actions__text">
        {!canWrite ? (
          <span className="ta-small ta-muted">只有拥有者或管理可以导入行程。</span>
        ) : canReferenceDraft ? (
          <span className="ta-small ta-muted">
            这份草稿只能查看，不能直接成为正式行程；确认页不会提供采纳。
          </span>
        ) : hasUnresolvedBlocking ? (
          <span className="ta-small ta-muted">
            请修改原文后重新导入；已经处理完的内容不会被记住。
          </span>
        ) : !preloadReady ? (
          <span className="ta-small ta-muted">
            {preloadError ? '读取计划信息失败，请刷新页面重试。' : '正在读取计划信息…'}
          </span>
        ) : noChanges ? (
          <span className="ta-small ta-muted">
            没有检测到任何改动，不会生成草稿或新版本。
          </span>
        ) : hasExistingVersion ? (
          <span className="ta-small ta-muted">
            先生成草稿并查看改动，确认后才会成为新的正式版本。
          </span>
        ) : (
          <span className="ta-small ta-muted">
            导入后立即成为新的行程版本，之前版本仍可在历史里找回。
          </span>
        )}
      </div>
      <div className="ta-import-actions__buttons">
        {canReferenceDraft ? (
          <Button
            variant="contained"
            onClick={() => void handleAction('reference')}
            disabled={busy || !canWrite}
            data-testid="inbox-save-draft"
          >
            {busy ? '正在保存…' : '保存草稿（不可采纳）'}
          </Button>
        ) : hasUnresolvedBlocking ? null : !preloadReady ? null : noChanges ? (
          <Button
            variant="outlined"
            onClick={() => {
              const target = resolveBackTarget(location, `/plans/${planId}/itinerary`);
              navigate(target.to, { state: target.state });
            }}
            data-testid="inbox-back-itinerary"
          >
            返回
          </Button>
        ) : hasExistingVersion ? (
          <Button
            variant="contained"
            onClick={() => void handleAction('review')}
            disabled={busy || !canWrite}
            data-testid="inbox-review-draft"
          >
            {busy ? '正在生成…' : '生成草稿并查看改动'}
          </Button>
        ) : (
          <>
            <Button
              variant="outlined"
              onClick={() => void handleAction('review')}
              disabled={busy || !canWrite}
              data-testid="inbox-save-draft"
            >
              先存草稿
            </Button>
            <Button
              variant="contained"
              onClick={() => void handleAction('adopt')}
              disabled={busy || !canWrite}
              data-testid="inbox-adopt"
            >
              {busy ? '正在导入…' : pendingDraftId ? '重试采纳' : keptCount > 0 ? `确认导入（保留 ${keptCount} 项）` : '确认导入'}
            </Button>
          </>
        )}
      </div>
    </div>
  ) : (
    <p className="ta-small ta-muted" style={{ marginTop: 12 }}>
      没有可导入的行程内容，换一份完整内容再试即可。
    </p>
  );

  return (
    <div className="ta-import-page" data-testid="import-page">
      <header className="ta-import-head">
        <Button
          variant="outlined"
          size="small"
          className="ta-back-button"
          startIcon={<Icon name="arrow-left" size={16} />}
          data-testid="import-back"
          onClick={() => {
            const target = resolveBackTarget(location, `/plans/${planId}/itinerary`);
            navigate(target.to, { state: target.state });
          }}
        >
          返回
        </Button>
        <div>
          <h1 className="ta-import-title">导入行程</h1>
          <p className="ta-muted ta-small ta-review-subtitle">
            粘贴 AI 的回复或选择文件，先识别、看改动，确认后才会替换正式行程。
          </p>
        </div>
      </header>

      {/* 整页可拖拽：不要求精确拖到小方框 */}
      <div
        data-testid="inbox-drop"
        className={dragging ? 'ta-import-drop ta-import-drop--dragging' : 'ta-import-drop'}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void handleFile(event.dataTransfer.files?.[0]);
        }}
      >
        <Paper variant="outlined" className="ta-import-input-card">
          <div className="ta-import-input-head">
            <div className="ta-import-input-head__left">
              <Button size="small" variant="outlined" onClick={() => void chooseFile()} data-testid="import-file-pick">
                选文件
              </Button>
              <span className="ta-muted ta-small">把 AI 的整段回复粘进来，或把文件拖到这一页的任何位置。</span>
            </div>
            <div className="ta-import-input-head__right">
              {phase === 'recognizing' ? (
                <span className="ta-muted ta-small" data-testid="inbox-recognizing">
                  识别中…
                </span>
              ) : null}
              <Button
                size="small"
                variant="text"
                onClick={handleClear}
                disabled={busy || (!text && !analysis && !fileName)}
                data-testid="import-clear"
              >
                清空
              </Button>
            </div>
          </div>
          {fileName ? (
            <div className="ta-small ta-muted ta-import-file-name" data-testid="import-file-name">
              已选文件：{fileName}
            </div>
          ) : null}

          <TextField
            label="粘贴内容"
            value={text}
            onChange={(event) => {
              fileReadSeqRef.current += 1;
              setText(event.target.value);
            }}
            multiline
            minRows={6}
            maxRows={10}
            fullWidth
            placeholder="对话、代码块、网页源码、纯 JSON 都可以"
            inputProps={{
              style: { fontFamily: 'monospace', fontSize: 12 },
              'data-testid': 'import-textarea',
            }}
          />
          {!analysis ? errorNotice : null}
        </Paper>
      </div>

      {analysis && tier ? (
        <div ref={resultRef}>
          <Paper variant="outlined" className="ta-import-result" data-testid="import-result">
            <div className="ta-import-result__head">
              <b
                className={`ta-import-tier ta-import-tier--${tier}`}
                data-testid="inbox-tier"
              >
                {tierLabel}
              </b>
              <span className="ta-muted ta-small" data-testid="inbox-tier-hint">
                {tierHint}
              </span>
            </div>

            {summary ? (
              <div className="ta-small ta-import-summary" data-testid="import-summary">
                {summary.days} 天 · {summary.places} 个地点 · {summary.segments} 段交通 ·{' '}
                {summary.budget_items} 条预算 · {summary.phases} 个阶段 · {summary.meals} 条餐食 ·{' '}
                {summary.ratings} 条口碑
              </div>
            ) : null}

            {existingPlanNotice}

            {analysis.notes.length > 0 ? (
              <ul className="ta-import-notes ta-small" data-testid="inbox-notes">
                {analysis.notes.map((note, index) => (
                  <li key={`${note.code}-${index}`}>{sanitizeImportCopy(note.message)}</li>
                ))}
              </ul>
            ) : null}

            {mergeWarnings.length > 0 ? (
              <ul className="ta-import-notes ta-small" data-testid="import-merge-warnings">
                {mergeWarnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            ) : null}

            {analysis.issues.length > 0 ? (
              <ImportPrecheckPanel
                issues={analysis.issues}
                remainingIssues={resolved?.issues ?? []}
                decisions={decisions}
                onDecide={handleDecide}
              />
            ) : null}

            {actionBar}

            {errorNotice ? <div style={{ marginTop: 10 }}>{errorNotice}</div> : null}
          </Paper>
        </div>
      ) : null}
    </div>
  );
}

export default ImportPage;
