/**
 * 导入页（行程 JSON 唯一入口）。
 * ---------------------------------------------------------------
 * - 粘贴或选择 `.json` 文件，浏览器本地解析并做行程校验（带计划上下文编译预览）；
 * - 计划尚无行程：可直接「确认导入」生效，或「先存草稿」；
 * - 计划已有行程：一律先生成草稿，在草稿页对比后再采纳；
 * - 草稿与版本只保存行程作者态，展示使用编译器产出的只读视图。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import {
  prepareStoredTrip,
  type Trip,
  type TripData,
  type TripIssue,
} from '@tripatlas/core';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { ExternalAiSteps } from '../components/ExternalAiGuide.js';
import { Icon } from '../components/Icon.js';
import { PageHeader } from '../components/PageHeader.js';
import { pickHostFiles } from '../host.js';
import { parseTripV1Json } from '../lib/tripJson.js';
import { completeTo, navigateBackSafe, navigateWithReturn } from '../lib/navigation.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useBackRoute } from '../hooks/useBackRoute.js';
import { useOnlineServices } from '../services.js';

type ParsedImport =
  | {
      ok: true;
      trip: Trip;
      view: TripData;
      warnings: TripIssue[];
      days: number;
      places: number;
      geometry: { exact: number; approximate: number; unresolved: number; ambiguous: number };
      originState: 'exact' | 'approximate' | 'ambiguous' | 'unresolved';
    }
  | { ok: false; message: string };

function makeMutationId(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  return `import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function focusImportError(element: HTMLDivElement | null): void {
  element?.focus({ preventScroll: true });
  element?.scrollIntoView?.({ block: 'center' });
}

/** 导入页。 */
export function ImportPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [ownerUserId, setOwnerUserId] = useState<string | undefined>(undefined);
  const permissions = usePermissions(planId ?? null, ownerUserId);
  const canWrite = permissions.can('itinerary:write');
  const handleBack = useCallback((): void => {
    const fallbackPlanId = planId ?? '';
    navigateBackSafe(navigate, location, {
      fallback: `/templates?plan=${encodeURIComponent(fallbackPlanId)}`,
    });
  }, [location, navigate, planId]);
  useBackRoute(handleBack, Boolean(planId));

  // 手机端让粘贴内容把输入框撑高，由页面单一滚动；固定 maxRows 会形成输入框内滚动 + 页面滚动双层滚动。
  // 旋转后宽度可能越过桌面断点，触屏仍应只滚动页面而不是在文本框中嵌套滚动。
  const expandInput = useMediaQuery('(max-width: 768px), (any-pointer: coarse)');
  const [text, setText] = useState('');
  const validationError = useRef<HTMLDivElement>(null);
  const [fileName, setFileName] = useState('');
  const fileReadSequence = useRef(0);
  const [reading, setReading] = useState(false);
  const [planContext, setPlanContext] = useState<unknown | null>(null);
  const [activeVersionId, setActiveVersionId] = useState<string | null>(null);
  const [activeStatus, setActiveStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [activeError, setActiveError] = useState('');
  const [activeReloadKey, setActiveReloadKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string } | null>(null);
  const actionError = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (error) focusImportError(actionError.current);
  }, [error]);
  const [previewDay, setPreviewDay] = useState<number | null>(null);
  const mutationRef = useRef<{ key: string; id: string }>({ key: '', id: '' });
  const [pendingAdoption, setPendingAdoption] = useState<{
    key: string; draftId: string; state: 'unknown' | 'pending' | 'review';
  } | null>(null);
  const submission = useRef(0);
  useLayoutEffect(() => {
    setBusy(false);
    setReading(false);
    setError(null);
    setPendingAdoption(null);
    return () => {
      submission.current += 1;
      fileReadSequence.current += 1;
    };
  }, [planId]);

  useEffect(() => {
    if (!planId) {
      setActiveVersionId(null);
      setActiveError('缺少计划上下文');
      setActiveStatus('error');
      return undefined;
    }
    let alive = true;
    setActiveVersionId(null);
    setActiveError('');
    setActiveStatus('loading');
    void (async () => {
      try {
        const bundlePromise =
          typeof services.itinerary.getItineraryBundle === 'function'
            ? services.itinerary.getItineraryBundle(planId)
            : Promise.reject(new Error('当前服务不支持读取生效版本'));
        const [plan, bundle] = await Promise.all([
          services.plans.getPlan(planId).catch(() => undefined),
          bundlePromise,
        ]);
        if (!alive) return;
        setPlanContext(plan ?? null);
        setOwnerUserId(plan?.owner_user_id);
        setActiveVersionId(bundle?.active?.id ?? null);
        setActiveError('');
        setActiveStatus('ready');
      } catch (cause) {
        if (!alive) return;
        setActiveError(cause instanceof Error ? cause.message : '');
        setActiveStatus('error');
      }
    })();
    return () => {
      alive = false;
    };
  }, [planId, services, activeReloadKey]);

  const retryActiveVersion = useCallback((): void => {
    setActiveReloadKey((key) => key + 1);
  }, []);

  const parsed: ParsedImport | null = useMemo(() => {
    if (!text.trim()) return null;
    const base = parseTripV1Json(text);
    if (!base.ok) return base;
    try {
      const compiled = prepareStoredTrip(base.trip, planContext ?? { title: base.trip.title, origin: '', destinations: [], days: base.trip.days.length, travelers: 1 });
      return {
        ok: true,
        trip: compiled.trip,
        view: compiled.view,
        warnings: compiled.diagnostics.issues,
        days: compiled.trip.days.length,
        places: Object.keys(compiled.trip.places).length,
        geometry: compiled.diagnostics.geometry,
        originState: compiled.diagnostics.origin_state,
      };
    } catch (cause) {
      const rawMessage = cause instanceof Error ? cause.message : '';
      return {
        ok: false,
        message: rawMessage || '行程校验未通过，请检查内容后重试',
      };
    }
  }, [text, planContext]);

  const invalid = parsed?.ok === false;

  const handlePickFile = useCallback(async (): Promise<void> => {
    const sequence = ++fileReadSequence.current;
    setReading(true);
    setError(null);
    try {
      const files = await pickHostFiles({ accept: '.json,application/json', multiple: false });
      const file = files[0];
      if (!file || sequence !== fileReadSequence.current) return;
      const content = await file.text();
      if (sequence !== fileReadSequence.current) return;
      setFileName(file.name);
      setText(content);
    } catch (cause) {
      if (sequence !== fileReadSequence.current) return;
      setError({ message: cause instanceof Error ? cause.message : '读取文件失败' });
    } finally {
      if (sequence === fileReadSequence.current) setReading(false);
    }
  }, []);

  const draftRequest = useMemo(() => {
    if (!planId || !parsed?.ok || activeStatus !== 'ready') return null;
    const input = {
      trip: parsed.trip,
      source_channel: 'manual' as const,
      base_version_id: activeVersionId,
    };
    return { input, key: JSON.stringify([planId, input]), content: JSON.stringify([planId, input.trip]) };
  }, [activeStatus, activeVersionId, parsed, planId]);

  const saved = pendingAdoption?.key === draftRequest?.content ? pendingAdoption : null;
  const submit = useCallback(
    async (mode: 'adopt' | 'draft' | 'check'): Promise<void> => {
      // 未确认当前计划是否有生效版本前，不提交任何导入或草稿写入。
      if (!planId || !canWrite || !draftRequest || busy || reading) return;
      if (mode === 'adopt' && (activeVersionId !== null || (saved && saved.state !== 'pending'))) return;
      if (mode === 'check' && !saved) return;
      const request = ++submission.current;
      const { key, input } = draftRequest;
      if (mutationRef.current.key !== key) {
        mutationRef.current = { key, id: makeMutationId() };
      }
      setBusy(true);
      setError(null);
      try {
        const draftId = saved
          ? saved.draftId
          : (await services.drafts.createDraft(planId, {
              ...input,
              client_mutation_id: mutationRef.current.id,
            })).id;
        if (request !== submission.current) return;
        if (mode === 'draft') {
          navigateWithReturn(navigate, location, `/plans/${encodeURIComponent(planId)}/drafts/${draftId}`);
          return;
        }
        const finish = (): void => {
          setPendingAdoption(null);
          completeTo(navigate, location, `/plans/${encodeURIComponent(planId)}/itinerary`);
        };
        // 采用回包丢失或用户稍后重试时，不能把其他设备生成的版本当成本次成功。
        const reconcile = async (): Promise<boolean> => {
          const record = { key: draftRequest.content, draftId };
          setPendingAdoption({ ...record, state: 'unknown' });
          const [bundle, draft] = await Promise.all([
            services.itinerary.getItineraryBundle(planId), services.drafts.getDraft(draftId),
          ]);
          if (request !== submission.current) return false;
          if (draft.id !== draftId || draft.plan_id !== planId) throw new Error('草稿与当前计划不匹配');
          const active = bundle.active?.id ?? null;
          setActiveVersionId(active);
          if (active && draft.status === 'adopted' && draft.adopted_version_id === active) {
            finish();
            return false;
          }
          const pending = !active && draft.status === 'pending' && !draft.expired && !draft.adopted_version_id;
          setPendingAdoption({ ...record, state: pending ? 'pending' : 'review' });
          return pending;
        };
        if (saved && (!(await reconcile()) || mode === 'check')) return;
        try {
          await services.drafts.adoptDraft(draftId);
        } catch (cause) {
          if (request === submission.current && await reconcile()) throw cause;
          return;
        }
        if (request === submission.current) finish();
      } catch (cause) {
        if (request !== submission.current) return;
        setError({ message: cause instanceof Error ? cause.message : '导入失败，请稍后重试' });
      } finally {
        if (request === submission.current) setBusy(false);
      }
    },
    [activeVersionId, busy, canWrite, draftRequest, location, navigate, reading, saved, planId, services],
  );


  return (
    <div className="ta-import-page" data-testid="import-page">
      <PageHeader
        title="导入行程"
        onBack={handleBack}
        backTestId="import-back"
      />

      {/* 手机端本页是固定视口任务页：只有这一块内容区滚动，页头与底部操作条常驻。 */}
      <div className="ta-import-body">
        <div className="ta-generate-ext">
        <ExternalAiSteps
          steps={[
            '粘贴或选择 JSON 文件',
            '校验并预览行程',
            activeStatus === 'loading'
              ? '检查当前行程状态'
              : activeStatus === 'error'
                ? '重新检查当前行程后导入'
                : saved ? '核对草稿状态' : activeVersionId
                  ? '生成草稿并去确认'
                  : '确认导入或先存草稿',
          ]}
          active={busy ? 2 : parsed?.ok ? 1 : 0}
          testId="import-steps"
        />

        {activeStatus === 'error' ? (
          <Alert
            severity="error"
            role="alert"
            data-testid="import-active-error"
            action={
              planId ? (
                <Button
                  color="inherit"
                  size="small"
                  onClick={retryActiveVersion}
                  disabled={busy}
                  data-testid="import-active-retry"
                >
                  重试
                </Button>
              ) : undefined
            }
          >
            {activeError !== ''
              ? `读取当前行程状态失败：${activeError}。请重试后再确认导入。`
              : '读取当前行程状态失败，请重试后再确认导入。'}
          </Alert>
        ) : null}

        <Paper variant="outlined" className="ta-generate-block">
          <div className="ta-generate-block__head">
            <div>
              <div className="ta-generate-block__title">① 粘贴或选择行程 JSON</div>
              <p id="import-active-hint" className="ta-generate-block__hint" data-testid="import-active-hint">
                请提供包含标题、地点与每日安排的完整 JSON。校验通过后可预览，确认后才写入计划。
                {activeStatus === 'loading'
                  ? ' 正在检查当前计划是否已有行程，确认前请稍候。'
                  : activeStatus === 'error'
                    ? ' 暂时无法确认当前计划是否已有行程，请重试后再导入。'
                    : saved ? ' 已保存草稿，请核对采用结果。' : activeVersionId
                      ? ' 当前计划已有行程：导入会先生成草稿，确认后再生效。'
                      : ' 当前计划尚无行程：可直接确认导入。'}
              </p>
            </div>
          </div>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', mb: 1.5 }}>
            <Button
              variant="outlined"
              size="small"
              startIcon={<Icon name="upload" size={16} />}
              onClick={() => void handlePickFile()}
              disabled={busy}
            >
              选择 JSON 文件
            </Button>
            {reading ? <span role="status">正在读取文件…</span> : fileName ? (
              <span className="ta-meta-chip" data-testid="import-file-name">
                已选择：{fileName}
              </span>
            ) : null}
            {text ? (
              <Button
                variant="text"
                size="small"
                disabled={busy}
                data-testid="import-clear"
                onClick={() => {
                  fileReadSequence.current += 1;
                  setReading(false);
                  setText('');
                  setFileName('');
                  setError(null);
                  setPreviewDay(null);
                }}
              >
                清空内容
              </Button>
            ) : null}
          </Box>
          <TextField
            disabled={busy}
            multiline
            minRows={10}
            maxRows={expandInput ? undefined : 18}
            fullWidth
            value={text}
            onChange={(event) => {
              fileReadSequence.current += 1;
              setReading(false);
              setFileName('');
              setError(null);
              setText(event.target.value);
            }}
            placeholder="粘贴完整行程 JSON（包含标题、地点与每日安排）"
            error={invalid}
            inputProps={{
              'data-testid': 'import-input',
              'aria-label': '行程 JSON',
              'aria-describedby': invalid ? 'import-active-hint import-validation-error' : 'import-active-hint',
            }}
          />
        </Paper>

        {parsed ? (
          <Paper variant="outlined" className="ta-generate-block" data-testid="import-result">
            {parsed.ok ? (
              <>
                <div className="ta-generate-block__head">
                  <div>
                    <div className="ta-layer-card__title" data-testid="import-preview-title">
                      {parsed.trip.title}
                    </div>
                    <p className="ta-generate-block__hint">
                      行程校验通过：{parsed.days} 天 · {parsed.places} 个地点
                      {parsed.warnings.length > 0 ? ` · ${parsed.warnings.length} 条提示` : ''}
                    </p>
                    <p className="ta-generate-block__hint" data-testid="import-geometry-summary">
                      坐标解析：精确 {parsed.geometry.exact} · 近似 {parsed.geometry.approximate} · 待补全{' '}
                      {parsed.geometry.unresolved}
                      {parsed.geometry.ambiguous > 0 ? ` · 待确认 ${parsed.geometry.ambiguous}` : ''} · 出发地
                      {parsed.originState === 'exact'
                        ? '已定位'
                        : parsed.originState === 'approximate'
                          ? '近似定位'
                          : '待补全'}
                    </p>
                    <p className="ta-generate-block__hint" data-testid="import-geometry-hint">
                      本地预览不解析坐标；提交草稿时若服务端已配置坐标解析，会自动补全地点坐标。
                    </p>
                  </div>
                  <span className="ta-meta-chip ta-meta-chip--ok">校验通过</span>
                </div>
                {parsed.warnings.length > 0 ? (
                  <div className="ta-notice ta-notice--warn ta-notice--stack">
                    <div className="ta-notice__body">
                      <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {parsed.warnings.slice(0, 6).map((issue, index) => (
                          <li key={`${issue.code}-${index}`}>{issue.message}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              <Alert ref={validationError} id="import-validation-error" tabIndex={-1} severity="error" role="alert">
                {parsed.message}
              </Alert>
            )}
          </Paper>
        ) : null}

        {parsed?.ok ? (
          <Paper
            variant="outlined"
            className="ta-generate-block"
            data-testid="import-preview"
            aria-label="行程预览"
          >
            <div className="ta-generate-block__title" style={{ marginBottom: 4 }}>
              行程预览（确认导入前可完整查看）
            </div>
            <DraftItineraryView
              payload={parsed.view}
              beforePayload={null}
              beforeLabel=""
              showCompare={false}
              activeDay={previewDay}
              onActiveDayChange={setPreviewDay}
              resetKey={`${parsed.trip.title}:${parsed.trip.days.length}:${parsed.trip.days[0]?.title ?? ''}`}
            />
          </Paper>
        ) : null}

        {error ? (
          <Alert ref={actionError} tabIndex={-1} severity="error" role="alert">
            {error.message}
          </Alert>
        ) : null}

        {saved ? (
          <Alert
            severity="warning"
            role="alert"
            data-testid="import-pending-adoption"
            action={saved.state !== 'review' && (
              <Button
                color="inherit"
                size="small"
                disabled={!canWrite || busy || reading}
                onClick={() => void submit(saved.state === 'unknown' ? 'check' : 'adopt')}
                data-testid="import-adopt-retry"
              >
                {saved.state === 'unknown' ? '重新核对' : '继续采用'}
              </Button>
            )}
          >
            {saved.state === 'unknown' ? '草稿已保存，暂时无法确认是否生效。请重新核对。'
              : saved.state === 'review' ? '行程或草稿状态已变化，请查看草稿核对。'
                : '草稿已保存，但尚未生效。可以继续采用这份草稿。'}
          </Alert>
        ) : null}

        {!canWrite ? (
          <p className="ta-ai-muted-note">
            需要行程编辑权限才能导入或保存草稿。
          </p>
        ) : null}
        </div>
      </div>

      <div className="ta-import-actionbar">
        {invalid ? (
          <Button
            variant="outlined"
            color="error"
            aria-controls="import-validation-error"
            onClick={() => focusImportError(validationError.current)}
          >
            查看错误
          </Button>
        ) : !saved && (activeStatus !== 'ready' || activeVersionId === null) ? (
          <Button
            variant="contained"
            disabled={!canWrite || busy || reading || !parsed?.ok || activeStatus !== 'ready'}
            onClick={() => void submit('adopt')}
            data-testid="import-adopt"
          >
            {busy ? '正在导入…' : '确认导入'}
          </Button>
        ) : null}
        {!invalid ? (
          <Button
            variant={activeVersionId ? 'contained' : 'outlined'}
            disabled={!canWrite || busy || reading || !parsed?.ok || activeStatus !== 'ready'}
            onClick={() => void submit('draft')}
            data-testid="import-save-draft"
          >
            {busy
              ? '正在保存…'
              : saved
                ? '查看草稿'
                : activeVersionId
                  ? '生成草稿并去确认'
                  : '先存草稿'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export default ImportPage;
