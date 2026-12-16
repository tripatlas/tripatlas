/**
 * 导入页 = **检查站**。
 * ---------------------------------------------------------------
 * 【它现在只做三件事】
 * 1. **认**：把任意文本丢进收件箱分层识别（`classifyInbox`），只给三档结论
 * —— 能采纳 / 要确认 / 认不出；
 * 2. **看**：`要确认` 时把「缺什么、哪里不对」列成人话（复用预检面板，只显示阻塞项）；
 * 3. **落**：先建**草稿**，再由用户点「用这版」采纳成版本（统一走草稿，无本地保存分支）。
 *
 * 【红线】
 * - 解析全部在浏览器端完成，后端**不接收原始 HTML**；
 * - 预检面板只显示阻塞项，其余缺失只给一行汇总（不刷屏）；
 * - 导入只覆盖行程域，账单永不受影响；
 * - 界面**只说三档**，不出现、L0–L3、指纹、降级通道等内部术语。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import { classifyInbox, parseImport, type InboxResult, type ParseResult } from '@tripatlas/shared/parser';
import type { AutoFixActionId } from '@tripatlas/shared/parser';
import { ImportPrecheckPanel, issueKey } from '../components/ImportPrecheckPanel.js';
import { mergeImportedTrip } from '../lib/importMerge.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useOnlineServices } from '../services.js';

/** 三档的用户文案（**唯一**允许出现在界面上的判定词）。 */
const TIER_LABEL: Record<InboxResult['tier'], string> = {
  adoptable: '能采纳',
  needs_confirm: '要确认',
  unknown: '认不出',
};

/** 三档的一句解释。 */
const TIER_HINT: Record<InboxResult['tier'], string> = {
  adoptable: '内容完整，可以直接用。',
  needs_confirm: '有几处需要你看一眼再决定，不影响先存下来。',
  unknown: '认不出里面的行程数据；原文已保留，可以下载下来换个方式再试。',
};

/** 识别阶段。 */
type Phase = 'idle' | 'recognizing' | 'done';

/** 下载一段文本（失败不丢弃原文的出口）。 */
function downloadRaw(text: string, fileName = '导入原文.txt'): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const anchor = document.createElement('a');
  anchor.download = fileName;
  /*
   * 【能力判断】并非所有环境都提供 `URL.createObjectURL`
   * （如 jsdom / 受限 WebView）。没有就退回 `data:` URL，
   * 保证「下载原文」在无该能力时仍可用，而不是抛错中断。
   */
  const supportsObjectUrl =
    typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
  let objectUrl: string | null = null;
  if (supportsObjectUrl) {
    objectUrl = URL.createObjectURL(blob);
    anchor.href = objectUrl;
  } else {
    anchor.href = `data:text/plain;charset=utf-8,${encodeURIComponent(text)}`;
  }
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (objectUrl !== null && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(objectUrl);
  }
}

/** 导入页（检查站）。 */
export function ImportPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const permissions = usePermissions(planId ?? null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [inbox, setInbox] = useState<InboxResult | null>(null);
  const [parsed, setParsed] = useState<ParseResult | null>(null);
  const [decisions, setDecisions] = useState<Record<string, AutoFixActionId>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  /** 识别定时器句柄（用于在识别前/卸载时清理，避免悬挂回调）。 */
  const recognizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 清理识别定时器。 */
  const clearRecognizeTimer = useCallback((): void => {
    if (recognizeTimerRef.current !== null) {
      clearTimeout(recognizeTimerRef.current);
      recognizeTimerRef.current = null;
    }
  }, []);

  /** 识别（先亮「识别中」再算，保证拖入后立刻有反馈）。 */
  const recognize = useCallback(
    (raw: string): void => {
      setError(null);
      setDecisions({});
      clearRecognizeTimer();
      if (raw.trim() === '') {
        setPhase('idle');
        setInbox(null);
        setParsed(null);
        return;
      }
      setPhase('recognizing');
      /*
       * 用宏任务（`setTimeout 0`）让「识别中」先上屏：解析本身是同步的，
       * 这里不做假延时。相比 microtask，宏任务能保证在 `fireEvent` 的
       * 同步断言里「识别中」确实已渲染出一帧，随后再由 `waitFor` 等结果。
       */
      recognizeTimerRef.current = setTimeout(() => {
        recognizeTimerRef.current = null;
        try {
          const result = classifyInbox(raw);
          setInbox(result);
          setParsed(parseImport(raw));
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setInbox(null);
          setParsed(null);
        } finally {
          setPhase('done');
        }
      }, 0);
    },
    [clearRecognizeTimer],
  );

  /** 组件卸载时清理未触发的识别定时器。 */
  useEffect(() => clearRecognizeTimer, [clearRecognizeTimer]);

  /** 粘贴变化：马上给结论（不等用户点按钮）。 */
  useEffect(() => {
    if (text.trim() === '') return;
    const timer = setTimeout(() => recognize(text), 120);
    return () => clearTimeout(timer);
  }, [text, recognize]);

  /** 读文件。 */
  const handleFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setFileName(file.name);
    /*
     * 【同步亮出「识别中」】读文件是异步的（`file.text` 返回 Promise），
     * 若等读完再置状态，拖入后到出结论之间会有一段「没反应」的空白。
     * 这里在 `await` 之前同步切到识别中，保证拖入即时有反馈。
     */
    setError(null);
    setDecisions({});
    setPhase('recognizing');
    let raw: string;
    try {
      raw = await file.text();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setPhase('idle');
      return;
    }
    setText(raw);
    recognize(raw);
  };

  /** 记录对每条阻塞项的处理选择。 */
  const handleDecide = (issue: ParseResult['issues'][number], actionId: AutoFixActionId): void => {
    setDecisions((prev) => ({ ...prev, [issueKey(issue)]: actionId }));
  };

  const selectedActions = useMemo(() => [...new Set(Object.values(decisions))], [decisions]);

  /** 采纳：统一走草稿（先建草稿，能采纳的直接采纳，要确认的进评审页）。 */
  const handleAdopt = async (): Promise<void> => {
    if (!planId || !inbox) return;
    setBusy(true);
    setError(null);
    try {
      const final = parseImport(text, { applyFixes: selectedActions });
      const parsedTrip = final.payload?.trip ?? inbox.trip;
      if (!parsedTrip) throw new Error('没有可用的行程内容');

      /*
       * 【导入不覆盖计划基础资料】
       * 名称 / 出发地 / 目的地 / 人数 / 日期以计划为准，文件里只取「行程内容」。
       */
      const plan = await services.plans.getPlan(planId);
      if (!plan) throw new Error('计划不存在');
      const trip = mergeImportedTrip(plan, parsedTrip).trip;

      const draft = await services.drafts.createDraft(planId, {
        payload: trip,
        source_channel: fileName ? 'inbox_html' : 'inbox_text',
        issues: inbox.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          ...(issue.fields ? { fields: issue.fields } : {}),
        })),
      });
      /*
       * 【两条路】
       * - 能采纳：建草稿 + 立即采纳 → 直接进行程页（直通）；
       * - 要确认：先建草稿但**不立刻采纳**，跳评审页逐项看清楚再决定。
       */
      if (inbox.tier === 'needs_confirm') {
        navigate(`/plans/${planId}/drafts/${draft.id}`);
        return;
      }
      await services.drafts.adoptDraft(draft.id);
      navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!planId) return <div>缺少计划 id</div>;

  const tier = inbox?.tier ?? null;
  const blockingCount = parsed
    ? parsed.issues.filter((issue) => issue.severity === 'blocking').length
    : 0;

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }} data-testid="import-page">
      <h1 style={{ fontSize: 20, marginTop: 0 }}>导入行程</h1>

      {/* 整页可拖拽：不要求精确拖到小方框 */}
      <div
        data-testid="inbox-drop"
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
        style={{
          outline: dragging ? '2px dashed var(--accent)' : '2px dashed transparent',
          outlineOffset: 4,
          borderRadius: 12,
        }}
      >
        <Paper variant="outlined" sx={{ p: 2 }}>
          <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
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
            <span className="ta-muted ta-small" style={{ alignSelf: 'center' }}>
              把 AI 的整段回复粘进来，或直接把文件拖到这一页的任何位置。{fileName ? ` 当前：${fileName}` : ''}
            </span>
          </div>

          <TextField
            label="粘贴内容"
            value={text}
            onChange={(event) => setText(event.target.value)}
            multiline
            minRows={9}
            fullWidth
            placeholder="对话、代码块、网页源码、纯 JSON 都可以"
            inputProps={{
              style: { fontFamily: 'monospace', fontSize: 12 },
              'data-testid': 'import-textarea',
            }}
          />

          <div style={{ display: 'flex', gap: 8, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <Button
              variant="contained"
              onClick={() => recognize(text)}
              disabled={!text.trim()}
              data-testid="import-parse"
            >
              看看能不能用
            </Button>
            <Button
              variant="outlined"
              onClick={() => {
                setText('');
                setInbox(null);
                setParsed(null);
                setFileName('');
                setPhase('idle');
              }}
            >
              清空
            </Button>
            {phase === 'recognizing' ? (
              <span className="ta-muted ta-small" data-testid="inbox-recognizing">
                识别中…
              </span>
            ) : null}
          </div>

          {error ? (
            <div className="ta-notice ta-notice--danger" style={{ marginTop: 12 }} data-testid="import-error">
              {error}
            </div>
          ) : null}
        </Paper>
      </div>

      {inbox && tier ? (
        <Paper variant="outlined" sx={{ p: 2, marginTop: 14 }} data-testid="import-result">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <b
              style={{
                fontSize: 15,
                color:
                  tier === 'adoptable'
                    ? 'var(--accent)'
                    : tier === 'needs_confirm'
                      ? 'var(--city)'
                      : 'var(--warn-ink)',
              }}
              data-testid="inbox-tier"
            >
              {TIER_LABEL[tier]}
            </b>
            <span className="ta-muted ta-small" data-testid="inbox-tier-hint">
              {TIER_HINT[tier]}
            </span>
          </div>

          {parsed ? (
            <div className="ta-small" style={{ marginTop: 6 }} data-testid="import-summary">
              {parsed.summary.days} 天 · {parsed.summary.places} 个地点 · {parsed.summary.segments} 段交通 ·{' '}
              {parsed.summary.budget_items} 条预算 · {parsed.summary.phases} 个阶段 ·{' '}
              {parsed.summary.meals} 条餐食 · {parsed.summary.ratings} 条口碑
            </div>
          ) : null}

          {/* 要确认：把「缺什么」列成人话（最多列 6 条，避免刷屏） */}
          {tier === 'needs_confirm' && inbox.issues.length > 0 ? (
            <ul className="ta-small" style={{ marginTop: 10, paddingLeft: 18 }} data-testid="inbox-issues">
              {inbox.issues.slice(0, 6).map((issue, index) => (
                <li key={`${issue.code}-${index}`}>{issue.message}</li>
              ))}
              {inbox.issues.length > 6 ? <li>还有 {inbox.issues.length - 6} 条，处理完再看。</li> : null}
            </ul>
          ) : null}

          {/* 阻塞项：预检面板（只显示阻塞项，其余缺失只给一行汇总） */}
          {parsed ? (
            <ImportPrecheckPanel
              issues={parsed.issues}
              decisions={decisions}
              onDecide={handleDecide}
              onCancel={() => navigate(`/plans/${planId}/itinerary`)}
              onConfirm={() => void handleAdopt()}
              busy={busy || !permissions.can('itinerary:write')}
            />
          ) : null}

          <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
            {tier === 'needs_confirm' ? (
              /*
               * 要确认：**不**直接采纳，先建草稿再进评审页逐项看清楚。
               * 这样「建草稿 → 立即采纳」的直通只留给能采纳档。
               */
              <Button
                variant="contained"
                onClick={() => void handleAdopt()}
                disabled={busy || !permissions.can('itinerary:write')}
                data-testid="inbox-review"
              >
                逐项看看
              </Button>
            ) : tier !== 'unknown' ? (
              <Button
                variant="contained"
                onClick={() => void handleAdopt()}
                disabled={busy || !permissions.can('itinerary:write')}
                data-testid="inbox-adopt"
              >
                {blockingCount > 0 ? '按这个用（仍有待确认项）' : '用这版'}
              </Button>
            ) : null}
            <Button variant="outlined" onClick={() => void downloadRaw(text, fileName ? `${fileName}.txt` : '导入原文.txt')} data-testid="inbox-download">
              下载原文
            </Button>
            <Button
              variant="text"
              onClick={() => {
                setText('');
                setInbox(null);
                setParsed(null);
                setFileName('');
                setPhase('idle');
              }}
              data-testid="inbox-discard"
            >
              不用
            </Button>
          </div>

          {!permissions.can('itinerary:write') ? (
            <p className="ta-small ta-muted" style={{ marginTop: 8 }}>
              只有拥有者或管理可以导入行程。
            </p>
          ) : null}
        </Paper>
      ) : null}
    </div>
  );
}

export default ImportPage;
