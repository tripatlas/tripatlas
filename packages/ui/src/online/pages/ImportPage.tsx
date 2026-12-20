/**
 * 导入页（Trip v1 JSON 唯一入口）。
 * ---------------------------------------------------------------
 * - 粘贴或选择 `.json` 文件，浏览器本地解析并做 Trip v1 校验（带计划上下文编译预览）；
 * - 计划尚无行程：可直接「确认导入」生效，或「先存草稿」；
 * - 计划已有行程：一律先生成草稿，在草稿页对比后再采纳；
 * - 草稿与版本只保存 Trip v1 作者态，展示使用编译器产出的只读视图。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Paper from '@mui/material/Paper';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import {
  isTripV1,
  prepareStoredTrip,
  type Trip,
  type TripData,
  type TripIssue,
} from '@tripatlas/core';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { PageHeader } from '../components/PageHeader.js';
import { pickHostFiles } from '../host.js';
import { buildOriginState, resolveBackTarget } from '../lib/navigation.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useOnlineServices } from '../services.js';

type ParsedImport =
  | { ok: true; trip: Trip; view: TripData; warnings: TripIssue[]; days: number; places: number }
  | { ok: false; message: string };

/** 解析 Trip v1 JSON（允许 ```json 围栏与 {trip:{...}} 包装）。 */
function parseTripV1Json(raw: string): { ok: true; trip: Trip } | { ok: false; message: string } {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence?.[1]) text = fence[1].trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: '不是合法的 JSON，请粘贴外部 AI 返回的完整行程 JSON' };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record['v'] !== 1 && record['trip'] && typeof record['trip'] === 'object') value = record['trip'];
  }
  if (!isTripV1(value)) {
    return { ok: false, message: '不是有效的行程数据：请粘贴外部 AI 按提示词生成的完整行程 JSON' };
  }
  return { ok: true, trip: value };
}

function makeMutationId(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  return `import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 导入页。 */
export function ImportPage(): JSX.Element {
  const services = useOnlineServices();
  const { planId } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const permissions = usePermissions(planId ?? null);
  const canWrite = permissions.can('itinerary:write');

  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [planContext, setPlanContext] = useState<unknown | null>(null);
  const [activeVersionId, setActiveVersionId] = useState<string | null>(null);
  const [activeLoaded, setActiveLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [previewDay, setPreviewDay] = useState<number | null>(null);
  const mutationRef = useRef<{ key: string; id: string }>({ key: '', id: '' });

  useEffect(() => {
    if (!planId) return undefined;
    let alive = true;
    void (async () => {
      const bundlePromise =
        typeof services.itinerary.getItineraryBundle === 'function'
          ? services.itinerary.getItineraryBundle(planId).catch(() => null)
          : Promise.resolve(null);
      const [plan, bundle] = await Promise.all([
        services.plans.getPlan(planId).catch(() => undefined),
        bundlePromise,
      ]);
      if (!alive) return;
      setPlanContext(plan ?? null);
      setActiveVersionId(bundle?.active?.id ?? null);
      setActiveLoaded(true);
    })();
    return () => {
      alive = false;
    };
  }, [planId, services]);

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
        warnings: compiled.validation.filter((issue) => issue.severity === 'warn'),
        days: compiled.trip.days.length,
        places: Object.keys(compiled.trip.places).length,
      };
    } catch (cause) {
      const rawMessage = cause instanceof Error ? cause.message : '';
      return {
        ok: false,
        message: rawMessage
          ? rawMessage.replace(/Trip v1\s*/g, '')
          : '行程校验未通过，请检查内容后重试',
      };
    }
  }, [text, planContext]);

  const handlePickFile = useCallback(async (): Promise<void> => {
    setError('');
    try {
      const files = await pickHostFiles({ accept: '.json,application/json', multiple: false });
      const file = files[0];
      if (!file) return;
      const content = await file.text();
      setFileName(file.name);
      setText(content);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取文件失败');
    }
  }, []);

  const submit = useCallback(
    async (mode: 'adopt' | 'draft'): Promise<void> => {
      if (!planId || !canWrite || !parsed?.ok) return;
      const key = `${planId}:${parsed.trip.title}:${text.length}:${text.slice(0, 64)}`;
      if (mutationRef.current.key !== key) {
        mutationRef.current = { key, id: makeMutationId() };
      }
      setBusy(true);
      setError('');
      try {
        const created = await services.drafts.createDraft(planId, {
          trip: parsed.trip,
          source_channel: 'manual',
          base_version_id: activeVersionId,
          client_mutation_id: mutationRef.current.id,
        });
        if (mode === 'adopt' && !activeVersionId) {
          await services.drafts.adoptDraft(created.id);
          navigate(`/plans/${planId}/itinerary`);
          return;
        }
        navigate(`/plans/${planId}/drafts/${created.id}`, { state: buildOriginState(location) });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '导入失败，请稍后重试');
      } finally {
        setBusy(false);
      }
    },
    [activeVersionId, canWrite, location, navigate, parsed, planId, services, text],
  );

  return (
    <div className="ta-import-page" data-testid="import-page">
      <PageHeader
        title="导入行程"
        subtitle="粘贴或选择行程 JSON 文件；确认前可在本页完整预览，校验通过后再写入计划。"
        onBack={() => {
          const target = resolveBackTarget(location, `/plans/${planId}/itinerary`);
          navigate(target.to, { state: target.state });
        }}
        backTestId="import-back"
      />

      <Paper variant="outlined" style={{ padding: 16, marginBottom: 16 }}>
        <Typography color="text.secondary" sx={{ mt: 0, mb: 1 }}>
          粘贴外部 AI 按提示词生成的完整行程 JSON，或选择一个 <code>.json</code> 文件。
          {activeLoaded && activeVersionId
            ? ' 当前计划已有行程：导入会先生成草稿，确认后再生效。'
            : ' 当前计划尚无行程：可直接确认导入。'}
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, mb: 1, alignItems: 'center' }}>
          <Button variant="outlined" size="small" onClick={() => void handlePickFile()} disabled={busy}>
            选择 JSON 文件
          </Button>
          {fileName ? (
            <Typography component="span" color="text.secondary" sx={{ fontSize: 13 }}>
              {fileName}
            </Typography>
          ) : null}
        </Box>
        <TextField
          multiline
          minRows={10}
          fullWidth
          value={text}
          onChange={(event) => {
            setError('');
            setText(event.target.value);
          }}
          placeholder="粘贴完整行程 JSON（包含标题、地点与每日安排）"
        />
      </Paper>

      {parsed ? (
        <Paper style={{ padding: 16, marginBottom: 16 }} data-testid="import-result">
          {parsed.ok ? (
            <>
              <Typography sx={{ fontWeight: 600, mb: 0.75 }} data-testid="import-preview-title">
                {parsed.trip.title}
              </Typography>
              <Typography color="text.secondary">
                行程校验通过：{parsed.days} 天 · {parsed.places} 个地点
                {parsed.warnings.length > 0 ? ` · ${parsed.warnings.length} 条提示` : ''}
              </Typography>
              {parsed.warnings.length > 0 ? (
                <Box component="ul" sx={{ mt: 1, mb: 0, pl: 2.5 }}>
                  {parsed.warnings.slice(0, 6).map((issue, index) => (
                    <li key={`${issue.code}-${index}`}>{issue.message}</li>
                  ))}
                </Box>
              ) : null}
            </>
          ) : (
            <Alert severity="error" role="alert">
              {parsed.message}
            </Alert>
          )}
        </Paper>
      ) : null}

      {parsed?.ok ? (
        <Paper
          variant="outlined"
          style={{ padding: 16, marginBottom: 16 }}
          data-testid="import-preview"
          aria-label="行程预览"
        >
          <Typography sx={{ fontWeight: 600, mb: 1 }}>行程预览（确认导入前可完整查看）</Typography>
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
        <Alert severity="error" role="alert" sx={{ mb: 1.5 }}>
          {error}
        </Alert>
      ) : null}

      <div style={{ display: 'flex', gap: 12 }}>
        {!activeVersionId ? (
          <Button
            variant="contained"
            disabled={!canWrite || busy || !parsed?.ok}
            onClick={() => void submit('adopt')}
          >
            {busy ? '正在导入…' : '确认导入'}
          </Button>
        ) : null}
        <Button
          variant={activeVersionId ? 'contained' : 'outlined'}
          disabled={!canWrite || busy || !parsed?.ok}
          onClick={() => void submit('draft')}
        >
          {busy
            ? '正在保存…'
            : activeVersionId
              ? '生成草稿并去确认'
              : '先存草稿'}
        </Button>
      </div>
    </div>
  );
}

export default ImportPage;
