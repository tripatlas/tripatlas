/**
 * 导入页 = 识别 → 确认 → 生效（或存为草稿）。
 * ---------------------------------------------------------------
 * - 粘贴 / 选文件后自动识别（防抖 + 请求序号，过期结果不会覆盖新输入）；
 * - 单次分析：`analyzeImport` 同时产出三档判断、摘要、逐条可修复问题；
 * - 阻塞问题给单选卡片（默认推荐处理方式），实时重算剩余问题；
 * - 全部处理完 →「确认导入」：建草稿并立即采纳；
 *   仍有阻塞项或只认出日程文字 →「保存草稿，稍后确认」：建草稿后进入确认页；
 * - 解析全部在浏览器端完成，后端不接收原始 HTML；界面不出现内部术语与错误码。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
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
import {
  defaultDecisionFor,
  fieldsForIssue,
  friendlyIssueMessage,
  sanitizeImportCopy,
  uniqueBlockingIssues,
} from '../lib/importIssueCopy.js';
import { mergeImportedTrip } from '../lib/importMerge.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useOnlineServices } from '../services.js';

/** 识别阶段。 */
type Phase = 'idle' | 'recognizing' | 'done';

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

/** 导入页。 */
export function ImportPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const permissions = usePermissions(planId ?? null);
  const canWrite = permissions.can('itinerary:write');
  const fileRef = useRef<HTMLInputElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);

  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [analysis, setAnalysis] = useState<ImportAnalysis | null>(null);
  const [decisions, setDecisions] = useState<Record<string, AutoFixActionId>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** 已建好但采纳失败的草稿 id（再次点击只重试采纳，不重复建草稿）。 */
  const [pendingDraftId, setPendingDraftId] = useState<string | null>(null);

  const recognizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);
  const fileReadSeqRef = useRef(0);
  /** 幂等建草稿尝试：同一份输入与选择只复用同一个幂等键。 */
  const attemptRef = useRef<{ mutationId: string; draftId: string | null; mode: 'adopt' | 'review' } | null>(null);

  const clearRecognizeTimer = useCallback((): void => {
    if (recognizeTimerRef.current !== null) {
      clearTimeout(recognizeTimerRef.current);
      recognizeTimerRef.current = null;
    }
  }, []);

  /** 输入或选择变了：之前那一次建草稿尝试作废。 */
  const resetAttempt = useCallback((): void => {
    attemptRef.current = null;
    setPendingDraftId(null);
  }, []);

  /** 清空全部输入与结果。 */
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
    if (fileRef.current) fileRef.current.value = '';
  }, [clearRecognizeTimer]);

  /* 输入变化 → 防抖识别；只认最新一次输入的结果。 */
  useEffect(() => {
    clearRecognizeTimer();
    const raw = text;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    if (raw.trim() === '') {
      setPhase((prev) => (prev === 'recognizing' ? 'idle' : prev));
      if (analysis) {
        setAnalysis(null);
        setDecisions({});
        setError(null);
        attemptRef.current = null;
        setPendingDraftId(null);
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
        setAnalysis(next);
        setDecisions(defaultDecisions(next.issues));
        setError(null);
        attemptRef.current = null;
        setPendingDraftId(null);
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
  }, [text, clearRecognizeTimer]);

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

  /** 对某条问题改选处理方式。 */
  const handleDecide = (issue: ImportIssue, actionId: AutoFixActionId): void => {
    setDecisions((prev) => ({ ...prev, [issueKey(issue)]: actionId }));
    setError(null);
    resetAttempt();
  };

  /** 按当前选择实时重算：修复后的行程、剩余问题与摘要。 */
  const resolved = useMemo<(ResolvedImport & { summary: NonNullable<ImportAnalysis['summary']> }) | null>(() => {
    if (!analysis?.trip) return null;
    if (!analysis.parsed) {
      return {
        trip: analysis.trip,
        phases: [],
        issues: [],
        level: 'L2',
        summary: analysis.summary ?? {
          days: analysis.trip.days.length,
          places: analysis.trip.places.length,
          segments: analysis.trip.segments.length,
          budget_items: analysis.trip.budget_items.length,
          phases: 0,
          meals: Object.keys(analysis.trip.meals ?? {}).length,
          ratings: Object.keys(analysis.trip.ratings ?? {}).length,
        },
      };
    }
    return resolveImportIssues(
      analysis.trip,
      analysis.issues,
      decisions,
      analysis.validateOptions,
    ) as ResolvedImport & { summary: NonNullable<ImportAnalysis['summary']> };
  }, [analysis, decisions]);

  const remainingBlocking = useMemo(
    () => (resolved?.issues ?? []).filter((issue) => issue.severity === 'blocking'),
    [resolved],
  );
  const originalBlockingCount = analysis ? uniqueBlockingIssues(analysis.issues).length : 0;
  const unresolvedCount = remainingBlocking.length;
  const hasTrip = Boolean(analysis?.trip && resolved);
  /** 是否只能先存草稿：还有未处理的阻塞项，或只认出了自然语言日程。 */
  const needsDraftOnly = hasTrip && (!analysis?.parsed || unresolvedCount > 0);

  /** 主按钮：确认导入（直通）或保存草稿（转确认页）。 */
  const handlePrimary = async (): Promise<void> => {
    if (!planId || !analysis || !resolved || !hasTrip || busy || !canWrite) return;
    const mode: 'adopt' | 'review' = needsDraftOnly ? 'review' : 'adopt';
    setBusy(true);
    setError(null);
    try {
      let attempt = attemptRef.current;
      if (!attempt) {
        attempt = { mutationId: makeMutationId(), draftId: null, mode };
        attemptRef.current = attempt;
      }

      if (!attempt.draftId) {
        const plan = await services.plans.getPlan(planId);
        if (!plan) throw new Error('计划不存在');
        // 名称 / 出发地 / 目的地 / 人数 / 日期以计划为准，文件里只取行程内容。
        const trip = mergeImportedTrip(plan, resolved.trip).trip;

        const issuePayload: Array<{ code: string; message: string; fields?: string[] }> = [];
        const seen = new Set<string>();
        const pushIssue = (code: string, message: string, fields?: string[]): void => {
          const dedupe = `${code}|${message}`;
          if (seen.has(dedupe)) return;
          seen.add(dedupe);
          issuePayload.push({ code, message, ...(fields && fields.length > 0 ? { fields } : {}) });
        };
        for (const note of analysis.notes) pushIssue(note.code, sanitizeImportCopy(note.message), note.fields);
        for (const issue of resolved.issues) {
          if (issue.severity === 'info') continue;
          pushIssue(issue.code, friendlyIssueMessage(issue), fieldsForIssue(issue));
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

      if (attempt.mode === 'review') {
        const draftId = attempt.draftId;
        resetAll();
        navigate(`/plans/${planId}/drafts/${draftId}`);
        return;
      }

      await services.drafts.adoptDraft(attempt.draftId);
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
      : !analysis.parsed || unresolvedCount > 0
        ? 'needs_confirm'
        : 'adoptable'
    : null;

  const tierLabel = tier === 'adoptable' ? '能采纳' : tier === 'needs_confirm' ? '要确认' : '认不出';
  const tierHint = !analysis
    ? ''
    : tier === 'unknown'
      ? '认不出里面的行程数据，可以换一份完整内容再试。'
      : !analysis.parsed
        ? '只认出了日程文字，地点、日期、交通和预算还没识别到，可以先存为草稿再补全。'
        : unresolvedCount > 0
          ? '有几处需要你看一下，选好处理方式后就能导入，也可以先存为草稿。'
          : originalBlockingCount > 0
            ? `已按推荐方式处理好 ${originalBlockingCount} 处问题，确认后即可生效。`
            : '内容完整，可以直接用。';

  const summary = resolved?.summary ?? analysis?.summary ?? null;
  const errorNotice = error ? (
    <div className="ta-notice ta-notice--danger" data-testid="import-error">
      {error}
    </div>
  ) : null;

  return (
    <div className="ta-import-page" data-testid="import-page">
      <h1 className="ta-import-title">导入行程</h1>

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
              <Button size="small" variant="outlined" onClick={() => fileRef.current?.click()}>
                选文件
              </Button>
              <input
                ref={fileRef}
                type="file"
                accept=".html,.htm,.json,.txt,.md"
                style={{ display: 'none' }}
                onChange={(event) => void handleFile(event.target.files?.[0])}
                data-testid="import-file"
              />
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
                onClick={resetAll}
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

            {analysis.notes.length > 0 ? (
              <ul className="ta-import-notes ta-small" data-testid="inbox-notes">
                {analysis.notes.map((note, index) => (
                  <li key={`${note.code}-${index}`}>{sanitizeImportCopy(note.message)}</li>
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

            {hasTrip ? (
              <div className="ta-import-actions" data-testid="import-action-bar">
                <div className="ta-import-actions__text">
                  {!canWrite ? (
                    <span className="ta-small ta-muted">只有拥有者或管理可以导入行程。</span>
                  ) : needsDraftOnly ? (
                    <span className="ta-small ta-muted">
                      {!analysis?.parsed
                        ? '先保存为草稿，确认内容完整后再采纳。'
                        : `还有 ${unresolvedCount} 处未处理，先保存为草稿，稍后继续确认。`}
                    </span>
                  ) : (
                    <span className="ta-small ta-muted">
                      导入后立即成为新的行程版本，之前版本仍可在历史里找回。
                    </span>
                  )}
                </div>
                <div className="ta-import-actions__buttons">
                  {needsDraftOnly ? (
                    <Button
                      variant="contained"
                      onClick={() => void handlePrimary()}
                      disabled={busy || !canWrite}
                      data-testid="inbox-save-draft"
                    >
                      {busy ? '正在保存…' : '保存草稿，稍后确认'}
                    </Button>
                  ) : (
                    <Button
                      variant="contained"
                      onClick={() => void handlePrimary()}
                      disabled={busy || !canWrite}
                      data-testid="inbox-adopt"
                    >
                      {busy ? '正在导入…' : pendingDraftId ? '重试采纳' : '确认导入'}
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <p className="ta-small ta-muted" style={{ marginTop: 12 }}>
                没有可导入的行程内容，换一份完整内容再试即可。
              </p>
            )}

            {errorNotice ? <div style={{ marginTop: 10 }}>{errorNotice}</div> : null}
          </Paper>
        </div>
      ) : null}
    </div>
  );
}

export default ImportPage;
