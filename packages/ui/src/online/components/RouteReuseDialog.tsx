import { useId, useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import TextField from '@mui/material/TextField';
import { newId } from '@tripatlas/core/format';
import { buildReusableRoute, reusableStepDescription, routeEndDate, TRIP_MOVE_MODE_LABELS, type Trip } from '@tripatlas/core/trip';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { BackDialog } from './BackOverlays.js';
import PlatformDatePicker from './PlatformDatePicker.js';

interface RouteReuseDialogProps {
  trip: Trip;
  onClose: () => void;
  onCreate: (input: { title: string; dateFrom: string; trip: Trip; clientMutationId?: string }) => Promise<void>;
}

export function RouteReuseDialog({ trip, onClose, onCreate }: RouteReuseDialogProps): JSX.Element {
  const heading = useId();
  const narrow = useIsNarrowViewport();
  const [name, setName] = useState('新旅行计划');
  const [dateFrom, setDateFrom] = useState('');
  const [includeBudget, setIncludeBudget] = useState(false);
  const [includeDescriptions, setIncludeDescriptions] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const attempts = useRef(new Map<string, string>());
  const [confirmChange, setConfirmChange] = useState(false);
  const title = name.trim();

  const preview = useMemo(() => {
    if (!title) return null;
    try {
      const route = buildReusableRoute(trip, { title, includeBudget, includeDescriptions });
      if (!route.days.length) return { error: '原行程没有可复用的路线，请先添加地点。' };
      return { route };
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : '无法预览路线，请检查原行程。' };
    }
  }, [trip, title, includeBudget, includeDescriptions]);

  const route = preview?.route;
  const dates = useMemo(() => {
    if (!dateFrom || !route) return [];
    try {
      return route.days.map((_, index) => routeEndDate(dateFrom, index + 1));
    } catch {
      return [];
    }
  }, [dateFrom, route]);
  const invalidDate = Boolean(dateFrom && route && !dates.length);

  const create = async (checked = false): Promise<void> => {
    if (pending.current || !route || !dates.length) return;
    // 响应丢失时原请求可能已落库；改动后又还原也应复用原请求标识。
    const key = JSON.stringify({ dateFrom, title, includeBudget, includeDescriptions, route });
    const previous = attempts.current.get(key);
    if (!previous && attempts.current.size && !checked) {
      setConfirmChange(true);
      return;
    }
    setConfirmChange(false);
    const clientMutationId = previous ?? newId('mut');
    attempts.current.set(key, clientMutationId);
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      await onCreate({ title, dateFrom, trip: route, clientMutationId });
    } catch (cause) {
      pending.current = false;
      setSaving(false);
      setError(cause instanceof Error && cause.message ? cause.message : '创建失败，请重试。');
    }
  };

  return (
    <BackDialog open fullWidth maxWidth="sm" fullScreen={narrow} className="ta-apply-dialog"
      aria-labelledby={heading} onClose={() => { if (!pending.current) onClose(); }}>
      <DialogTitle id={heading} className="ta-apply-dialog__head">复用路线</DialogTitle>
      <DialogContent className="ta-apply-dialog__content" dividers>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, overflowWrap: 'anywhere' }}>
          <Box className="ta-pair" sx={{ gap: 2, pt: 1 }}>
            <TextField fullWidth required size="small" label="新计划名称" value={name} disabled={saving}
              onChange={(event) => setName(event.target.value)} error={!title}
              helperText={!title ? '请输入新计划名称' : undefined} />
            <PlatformDatePicker required label="新出发日期" value={dateFrom} disabled={saving}
              onChange={setDateFrom} error={invalidDate}
              helperText={invalidDate ? '请重新选择有效的出发日期' : undefined} />
          </Box>
          <div>
            <strong>默认只带入地点和交通</strong>
            <Box className="ta-muted ta-small" sx={{ mt: 0.5, mb: 1 }}>
              不复制成员身份、私人备注、账单、附件、分享链接或同步设置。原计划不变。
            </Box>
            <FormControlLabel sx={{ display: 'flex', mr: 0 }} disabled={saving}
              control={<Checkbox checked={includeBudget} onChange={(_, checked) => setIncludeBudget(checked)} />}
              label="带入预算（沿用原单价，新计划默认为 1 人）" />
            <FormControlLabel sx={{ display: 'flex', mr: 0 }} disabled={saving}
              control={<Checkbox checked={includeDescriptions} onChange={(_, checked) => setIncludeDescriptions(checked)} />}
              label="带入公开说明（活动和交通说明）" />
          </div>
          {preview?.error && <div role="alert" className="ta-notice ta-notice--danger">{preview.error}</div>}
          {route && (
            <section aria-label="路线预览">
              <strong>路线预览 · {route.days.length} 天</strong>
              {dates.length > 0 && (
                <Box aria-live="polite" sx={{ mt: 1, p: 1.5, bgcolor: 'var(--soft)', borderRadius: 2 }}>
                  <strong>新行程：{dates[0]}{dates.length > 1 && ` 至 ${dates[dates.length - 1]}`}</strong>
                  <div className="ta-small">带入：地点、交通{includeBudget && '、预算'}{includeDescriptions && '、公开说明'}</div>
                </Box>
              )}
              {!dateFrom && <div className="ta-muted ta-small">选择新出发日期后，可查看每天的日期。</div>}
              <Box component="ol" sx={{ listStyle: 'none', m: 0, mt: 1, p: 0, bgcolor: 'var(--card)', border: '1px solid var(--line)', borderRadius: 2 }}>
                {route.days.map((day, index) => (
                  <Box component="li" key={dates[index] ?? day.steps[0]?.id ?? day.title}
                    sx={{ p: 1.5, '& + li': { borderTop: '1px solid var(--line)' } }}>
                    <Box sx={{ color: 'primary.main', fontWeight: 700, mb: 0.5 }}>
                      第 {index + 1} 天{dates[index] && <> · <time dateTime={dates[index]}>{dates[index]}</time></>}
                    </Box>
                    {day.steps.map((step, i) => {
                      const description = includeDescriptions ? reusableStepDescription(step) : '';
                      return <span key={step.id}>
                        {i > 0 && ' → '}
                        {step.move?.from && step.move.from !== day.steps[i - 1]?.place && (
                          <>{route.places[step.move.from]?.name} → </>
                        )}
                        {step.move && <span className="ta-muted ta-small">{TRIP_MOVE_MODE_LABELS[step.move.mode]}至 </span>}
                        {route.places[step.place]?.name}
                        {description && (
                          <span className="ta-muted ta-small">（{description}）</span>
                        )}
                      </span>;
                    })}
                    {!day.steps.length && '暂无地点'}
                    {day.night && <div className="ta-muted ta-small">住宿：{route.places[day.night.hotel ?? day.night.area]?.name}</div>}
                  </Box>
                ))}
              </Box>
            </section>
          )}
        </Box>
      </DialogContent>
      {error && (
        <Box role="alert" className="ta-notice ta-notice--danger" sx={{ overflowWrap: 'anywhere', maxHeight: '20vh', overflowY: 'auto' }}>
          {error}
        </Box>
      )}
      <DialogActions className="ta-apply-dialog__actions">
        <Button onClick={onClose} disabled={saving}>取消</Button>
        <Button variant="contained" disabled={saving || !dates.length} onClick={() => void create()}>
          {saving ? '创建中…' : '确认创建新计划'}
        </Button>
      </DialogActions>
      <BackDialog open={confirmChange} onClose={() => setConfirmChange(false)} fullWidth maxWidth="xs"
        className="ta-confirm-dialog" aria-labelledby={`${heading}-check`}>
        <DialogTitle id={`${heading}-check`}>上次的计划已创建吗？</DialogTitle>
        <DialogContent>
          你修改了新计划。请先检查计划列表，确认上次没有创建成功，以免重复创建。
        </DialogContent>
        <DialogActions className="ta-confirm-dialog__actions">
          <Button onClick={() => setConfirmChange(false)}>返回</Button>
          <Button variant="contained" onClick={() => void create(true)}>确认未创建，继续</Button>
        </DialogActions>
      </BackDialog>
    </BackDialog>
  );
}
