/**
 * 应用草稿前预览：展示合并结果摘要、逐项冲突选择与显式覆盖入口。
 * 应用是单个事务：失败可重试，成功后由外层显示结果提示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Button from '@mui/material/Button';
import { AUTO_ARCHIVE_RECOVERY } from '../lib/versionNotice.js';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import { compileStoredTrip } from '@tripatlas/core/trip';
import type { TripData } from '@tripatlas/core/types';
import { diffTrips, summarizeTripDiff, type TripDiff } from '@tripatlas/core/edit';
import { useOnlineServices } from '../services.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import type {
  DraftApplyResult,
  DraftMergeChoice,
  DraftView,
} from '../types/drafts.js';
import type { ItineraryVersionDetail } from '../types/domain.js';

export interface DraftApplyDialogProps {
  draft: DraftView;
  planId: string;
  plan: unknown;
  open: boolean;
  onClose: () => void;
  onApplied: (result: DraftApplyResult, context: { diff: TripDiff | null }) => void;
}

function diffCounts(diff: TripDiff | null): { added: number; removed: number; changed: number } {
  const lines = [
    ...(diff?.days ?? []).flatMap((day) => day.lines),
    ...(diff?.sections ?? []).flatMap((section) => section.lines),
  ];
  return {
    added: lines.filter((line) => line.kind === 'added').length,
    removed: lines.filter((line) => line.kind === 'removed').length,
    changed: lines.filter((line) => line.kind === 'value').length,
  };
}

function previewSummary(diff: TripDiff | null): string {
  if (!diff) return '';
  if (!diff.has_changes) return '应用后与当前行程一致，没有可写入的变化';
  const text = summarizeTripDiff(diff).trim();
  return text || '将会更新当前行程';
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '（空）';
  if (typeof value === 'string') return value || '（空）';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function compileData(raw: unknown, plan: unknown): TripData | null {
  try {
    return compileStoredTrip(raw, plan).view;
  } catch {
    return null;
  }
}

export function DraftApplyDialog({
  draft,
  planId,
  plan,
  open,
  onClose,
  onApplied,
}: DraftApplyDialogProps): JSX.Element {
  const services = useOnlineServices();
  const narrow = useIsNarrowViewport();
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof services.drafts.previewDraftApply>> | null>(null);
  const [current, setCurrent] = useState<ItineraryVersionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [currentLoaded, setCurrentLoaded] = useState(false);
  const [currentFailed, setCurrentFailed] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [applyError, setApplyError] = useState('');
  const [applying, setApplying] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, DraftMergeChoice>>({});
  const [overwriteMode, setOverwriteMode] = useState(false);
  const [overwriteConfirmOpen, setOverwriteConfirmOpen] = useState(false);
  const [noBaseConfirmed, setNoBaseConfirmed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const seqRef = useRef(0);

  const actionable = draft.status === 'pending' && !draft.expired;

  // 关闭时重置，避免重新打开时在预览请求进行中再次改写 resolutions 导致重复请求。
  useEffect(() => {
    if (open) return;
    setResolutions({});
    setOverwriteMode(false);
    setNoBaseConfirmed(false);
    setApplyError('');
    setLoadError('');
    setPreview(null);
    setCurrent(null);
    setCurrentLoaded(false);
    setCurrentFailed(false);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setCurrentLoaded(false);
    setCurrentFailed(false);
    void services.itinerary
      .getActiveItinerary(planId)
      .then((detail) => {
        if (cancelled) return;
        setCurrent(detail);
        setCurrentLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setCurrent(null);
        setCurrentFailed(true);
        setCurrentLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, planId, services, draft.id]);

  useEffect(() => {
    if (!open) return undefined;
    const seq = ++seqRef.current;
    setLoading(true);
    setLoadError('');
    void services.drafts
      .previewDraftApply(draft.id, {
        ...(overwriteMode ? { overwrite: true } : {}),
        ...(Object.keys(resolutions).length > 0 ? { resolutions } : {}),
      })
      .then((next) => {
        if (seq !== seqRef.current) return;
        setPreview(next);
        if (next.no_base) setOverwriteMode(false);
      })
      .catch((cause: unknown) => {
        if (seq !== seqRef.current) return;
        setLoadError(cause instanceof Error ? cause.message : '读取应用预览失败，请重试');
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });
    return () => {
      if (seqRef.current === seq) seqRef.current += 1;
    };
  }, [open, draft.id, services, resolutions, overwriteMode, reloadNonce]);

  const diff = useMemo<TripDiff | null>(() => {
    if (!preview || !current) return null;
    const nextData = compileData(preview.merged_trip, plan);
    if (!nextData) return null;
    try {
      return diffTrips(current.data, nextData);
    } catch {
      return null;
    }
  }, [preview, current, plan]);

  const unresolved = preview?.unresolved_paths ?? [];
  const conflicts = preview?.conflicts ?? [];
  const identical = preview?.identical_to_current === true || (diff !== null && !diff.has_changes);
  // 当前行程还没有任何行程内容（首次生成/导入）时，不需要二次确认替换。
  // 注意新计划没有生效版本时 getActiveItinerary 返回 null；此时已成功读完且没有失败，才算“空的当前行程”。
  const currentEmpty = Boolean(
    currentLoaded &&
      !currentFailed &&
      (current === null ||
        (current.trip.days.length === 0 && Object.keys(current.trip.places ?? {}).length === 0)),
  );
  const noBaseNeedsConfirm = preview?.no_base === true && !currentEmpty;
  const effectiveOverwrite = overwriteMode || (preview?.no_base === true && (currentEmpty || noBaseConfirmed));
  const needsNoBaseConfirm = noBaseNeedsConfirm && !noBaseConfirmed;
  const canApply =
    actionable &&
    !loading &&
    !applying &&
    Boolean(preview) &&
    !loadError &&
    !identical &&
    unresolved.length === 0 &&
    !needsNoBaseConfirm;

  const choose = (path: string, choice: DraftMergeChoice): void => {
    setApplyError('');
    setResolutions((prev) => ({ ...prev, [path]: choice }));
  };

  const handleApply = useCallback(async (): Promise<void> => {
    if (!canApply || !preview) return;
    setApplying(true);
    setApplyError('');
    try {
      const result = await services.drafts.applyDraft(draft.id, {
        ...(effectiveOverwrite ? { overwrite: true } : {}),
        ...(Object.keys(resolutions).length > 0 ? { resolutions } : {}),
      });
      onApplied(result, { diff });
    } catch (cause) {
      setApplyError(cause instanceof Error ? cause.message : '应用草稿失败，请重试');
    } finally {
      setApplying(false);
    }
  }, [canApply, preview, services, draft.id, effectiveOverwrite, resolutions, onApplied, diff]);

  const requestClose = (): void => {
    if (applying) return;
    onClose();
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={requestClose}
        fullScreen={narrow}
        fullWidth
        maxWidth="md"
        className="ta-apply-dialog"
        data-testid="draft-apply-dialog"
        aria-labelledby="draft-apply-title"
      >
        <DialogTitle
          id="draft-apply-title"
          className="ta-apply-dialog__head"
          sx={{ display: 'flex', alignItems: 'center', gap: 1, pr: 1 }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>应用到当前行程</span>
          {narrow ? (
            <Button
              size="small"
              onClick={requestClose}
              disabled={applying}
              data-testid="draft-apply-top-close"
            >
              关闭
            </Button>
          ) : null}
        </DialogTitle>
        <DialogContent dividers className="ta-apply-dialog__content" sx={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {!actionable ? (
            <div className="ta-notice ta-notice--warn" data-testid="draft-apply-inactive">
              {draft.expired ? '草稿已过期，不能应用。' : '该草稿已处理，不能重复应用。'}
            </div>
          ) : null}

          {loading && !preview ? (
            <div className="ta-skeleton" style={{ height: 72 }} data-testid="draft-apply-preview-loading" />
          ) : loadError ? (
            <div className="ta-notice ta-notice--danger" role="alert" data-testid="draft-apply-load-error">
              <div style={{ marginBottom: 8 }}>{loadError}</div>
              <Button size="small" variant="outlined" onClick={() => setReloadNonce((n) => n + 1)} data-testid="draft-apply-load-retry">
                重试
              </Button>
            </div>
          ) : preview ? (
            <>
              {preview.no_base && currentEmpty ? (
                <div className="ta-notice" data-testid="draft-apply-first">
                  这是第一份行程：应用后草稿会直接成为当前行程，之后仍可继续修改。
                </div>
              ) : preview.no_base ? (
                <div className="ta-notice ta-notice--warn" data-testid="draft-apply-no-base">
                  这份草稿不是基于当前行程创建的，应用时会用草稿整份替换当前行程。
                  <FormControlLabel
                    sx={{ display: 'flex', mt: 1 }}
                    control={
                      <Checkbox
                        checked={noBaseConfirmed}
                        onChange={(event) => setNoBaseConfirmed(event.target.checked)}
                        inputProps={{ 'data-testid': 'draft-apply-no-base-confirm' } as object}
                      />
                    }
                    label="我确认用草稿替换当前行程"
                    componentsProps={{ typography: { variant: 'body2' } }}
                  />
                </div>
              ) : effectiveOverwrite ? (
                <div className="ta-notice ta-notice--warn" data-testid="draft-apply-overwrite-mode">
                  <div>
                    将忽略合并，用草稿整份覆盖当前行程；当前行程里不在草稿中的改动也会被替换。
                  </div>
                  {!preview.no_base ? (
                    <Button
                      size="small"
                      sx={{ mt: 1 }}
                      onClick={() => {
                        setOverwriteMode(false);
                        setApplyError('');
                      }}
                      data-testid="draft-apply-merge-mode"
                    >
                      改回按字段合并
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="ta-muted ta-small" data-testid="draft-apply-merge-hint">
                  将把草稿的改动与当前行程自动合并；同一处两边改得不一样时需要你选择保留哪一边。
                </div>
              )}

              {actionable && !identical && !currentEmpty ? (
                <div className="ta-muted ta-small">{AUTO_ARCHIVE_RECOVERY}</div>
              ) : null}

              <section
                className="ta-apply-summary"
                data-testid="draft-apply-summary"
                aria-live="polite"
              >
                <div className="ta-apply-summary__main">
                  <div className="ta-apply-summary__head">
                    <strong>应用后的变化</strong>
                    {diff && diff.has_changes ? (
                      <div className="ta-apply-summary__stats">
                        <span className="ta-diff-added">新增 {diffCounts(diff).added}</span>
                        <span className="ta-diff-removed">删除 {diffCounts(diff).removed}</span>
                        <span className="ta-diff-changed">修改 {diffCounts(diff).changed}</span>
                      </div>
                    ) : null}
                  </div>
                  {loading ? (
                    <div className="ta-muted ta-small" data-testid="draft-apply-refreshing">
                      正在重新计算合并结果…
                    </div>
                  ) : null}
                  {identical ? (
                    <div className="ta-apply-summary__text" data-testid="draft-apply-unchanged">
                      草稿与当前行程没有差异，无需应用。
                    </div>
                  ) : (
                    <div className="ta-apply-summary__text" data-testid="draft-apply-summary-text">
                      {diff ? previewSummary(diff) : '将用合并后的内容更新当前行程。'}
                    </div>
                  )}
                </div>
              </section>

              {!identical && diff && diff.has_changes ? (
                <details
                  data-testid="draft-apply-diff"
                  className="ta-apply-diff"
                  open
                >
                  <summary className="ta-apply-diff__summary">
                    <span>变更明细</span>
                    <span className="ta-apply-diff__hint">按天与分组查看全部改动</span>
                  </summary>
                  <div className="ta-apply-diff__body">
                    {diff.days
                      .filter((day) => day.lines.length > 0)
                      .map((day) => (
                        <div className="ta-apply-diff__group" key={`apply-day-${day.day_no}`}>
                          <div className="ta-apply-diff__title">
                            第 {day.day_no} 天{day.date ? ` · ${day.date}` : ''}
                          </div>
                          <ul className="ta-apply-diff__lines">
                            {day.lines.map((line, index) => (
                              <li
                                key={`apply-day-${day.day_no}-${index}`}
                                className={`ta-apply-diff__line ta-apply-diff__line--${line.kind}`}
                              >
                                <span className="ta-apply-diff__kind">
                                  {line.kind === 'added' ? '新增' : line.kind === 'removed' ? '删除' : '修改'}
                                </span>
                                <span className="ta-apply-diff__label">{line.label}</span>
                                {line.before && line.after && line.before !== line.after ? (
                                  <span className="ta-apply-diff__value">
                                    <span className="ta-apply-diff__before">{line.before}</span>
                                    <span aria-hidden="true"> → </span>
                                    <span className="ta-apply-diff__after">{line.after}</span>
                                  </span>
                                ) : (
                                  <span className="ta-apply-diff__value">{line.after || line.before || ''}</span>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    {diff.sections
                      .filter((section) => section.lines.length > 0)
                      .map((section) => (
                        <div className="ta-apply-diff__group" key={`apply-section-${section.key}`}>
                          <div className="ta-apply-diff__title">{section.label}</div>
                          <ul className="ta-apply-diff__lines">
                            {section.lines.map((line, index) => (
                              <li
                                key={`apply-section-${section.key}-${index}`}
                                className={`ta-apply-diff__line ta-apply-diff__line--${line.kind}`}
                              >
                                <span className="ta-apply-diff__kind">
                                  {line.kind === 'added' ? '新增' : line.kind === 'removed' ? '删除' : '修改'}
                                </span>
                                <span className="ta-apply-diff__label">{line.label}</span>
                                <span className="ta-apply-diff__value">
                                  {line.after || line.before || ''}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                  </div>
                </details>
              ) : null}

              {conflicts.length > 0 ? (
                <section className="ta-apply-conflicts" data-testid="draft-apply-conflicts">
                  <div className="ta-apply-conflicts__head">
                    <strong>需要确认的冲突</strong>
                    <span className="ta-apply-conflicts__count">
                      {unresolved.length} 处未选择
                    </span>
                  </div>
                  <ul className="ta-apply-conflicts__list">
                    {conflicts.map((conflict, index) => {
                      const chosen = resolutions[conflict.path];
                      return (
                        <li
                          key={conflict.path}
                          data-testid={`draft-apply-conflict-${index}`}
                          data-path={conflict.path}
                          className={`ta-apply-conflict${chosen ? ' ta-apply-conflict--resolved' : ''}`}
                        >
                          <div className="ta-apply-conflict__title">
                            {conflict.label || conflict.entity || conflict.path}
                          </div>
                          <div className="ta-apply-conflict__values">
                            <div><span>当前：</span><em>{formatValue(conflict.current)}</em></div>
                            <div><span>草稿：</span><em>{formatValue(conflict.draft)}</em></div>
                            <div><span>基线：</span><em>{formatValue(conflict.base)}</em></div>
                          </div>
                          <div className="ta-apply-conflict__actions">
                            <Button
                              size="small"
                              variant={chosen === 'current' ? 'contained' : 'outlined'}
                              onClick={() => choose(conflict.path, 'current')}
                              data-testid={`draft-apply-resolve-current-${index}`}
                              aria-pressed={chosen === 'current'}
                            >
                              用当前
                            </Button>
                            <Button
                              size="small"
                              variant={chosen === 'draft' ? 'contained' : 'outlined'}
                              onClick={() => choose(conflict.path, 'draft')}
                              data-testid={`draft-apply-resolve-draft-${index}`}
                              aria-pressed={chosen === 'draft'}
                            >
                              用草稿
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}

              {!preview.no_base && !overwriteMode ? (
                <div>
                  <Button
                    size="small"
                    variant="text"
                    color="warning"
                    onClick={() => setOverwriteConfirmOpen(true)}
                    disabled={applying}
                    data-testid="draft-apply-overwrite"
                  >
                    改用草稿覆盖当前行程…
                  </Button>
                </div>
              ) : null}

              {applyError ? (
                <div className="ta-notice ta-notice--danger" role="alert" data-testid="draft-apply-error">
                  {applyError}
                </div>
              ) : null}
            </>
          ) : null}
        </DialogContent>
        <DialogActions className="ta-apply-dialog__actions">
          <Button onClick={requestClose} disabled={applying} data-testid="draft-apply-cancel">
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleApply()}
            disabled={!canApply}
            data-testid="draft-apply-confirm"
          >
            {applying
              ? '应用中…'
              : effectiveOverwrite
                ? '覆盖当前行程并应用'
                : '应用到当前行程'}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={overwriteConfirmOpen}
        onClose={() => setOverwriteConfirmOpen(false)}
        fullWidth
        maxWidth="xs"
        className="ta-confirm-dialog"
        data-testid="draft-overwrite-dialog"
      >
        <DialogTitle>用草稿覆盖当前行程？</DialogTitle>
        <DialogContent>
          <p style={{ marginTop: 0 }}>
            将忽略自动合并，整份使用草稿内容替换当前行程。{AUTO_ARCHIVE_RECOVERY}
          </p>
        </DialogContent>
        <DialogActions className="ta-confirm-dialog__actions">
          <Button onClick={() => setOverwriteConfirmOpen(false)} data-testid="draft-overwrite-cancel">
            取消
          </Button>
          <Button
            color="warning"
            variant="contained"
            onClick={() => {
              setOverwriteConfirmOpen(false);
              setOverwriteMode(true);
              setApplyError('');
            }}
            data-testid="draft-overwrite-confirm"
          >
            确认用草稿覆盖
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export default DraftApplyDialog;
