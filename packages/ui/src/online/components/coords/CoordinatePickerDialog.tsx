/**
 * 共享坐标手工输入弹层（手动填写经纬度 / 清空 / 二次确认）。
 * ---------------------------------------------------------------
 * 用于无地图可用的降级场景（地图未配置、加载失败、页面没有内联地图）与地点详情栏：
 * 1. 步骤 1「输入」：多目标时用 tabs 切换地点（交通卡片可切换起点 / 终点）；
 *    直接填写经纬度并校验范围；已有坐标可清空（仅非只读且宿主提供 onClear）；
 * 2. 步骤 2「二次确认」：展示地点、原坐标、新坐标与坐标来源（手动标点），
 *    覆盖已有非 manual 坐标时明确提示会改记为手动标点；
 * 3. 只有点「确认保存」才触发 onConfirm（清空坐标同样经二次确认调用 onClear）；
 *    关闭 / 取消 / 返回修改都不写入。
 * 弹层不内嵌地图选点：桌面端在地图卡片上直接选点，手机端在地图抽屉里选点。
 * 样式全部在 global.css 的 `.ta-coord-*` 中，使用共享 token。
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Button from '@mui/material/Button';
import { SlidingTabList } from '../SlidingTabs.js';
import {
  formatCoordinatePoint,
  parseCoordinateInput,
  type CoordinatePickerTarget,
  type CoordinatePoint,
} from './coordinateModel.js';
import {
  coordinateSourceLabel,
  coordinateStatusLabel,
} from './CoordinateStatus.js';
import { useCustomModal } from '../../hooks/useCustomModal.js';

export type { CoordinatePickerTarget, CoordinatePoint } from './coordinateModel.js';

/** 共享坐标手工输入弹层属性。 */
export interface CoordinatePickerDialogProps {
  /** 是否打开。 */
  open: boolean;
  /** 可选目标地点；多于一个时步骤 1 提供切换 tabs。 */
  targets: readonly CoordinatePickerTarget[];
  /** 打开时默认选中的地点 key。 */
  initialKey?: string | null;
  /** 标题；缺省按当前地点生成「修改坐标 / 补全坐标 · 地点名」。 */
  title?: string;
  /** 宿主保存中（禁用按钮 / 输入）。 */
  busy?: boolean;
  /** 宿主保存失败的错误文案。 */
  error?: string | null;
  /** 只读（仅展示状态，不提供编辑与确认）。 */
  readOnly?: boolean;
  /** data-testid 前缀（默认 `coord`）。 */
  testIdPrefix?: string;
  /** 关闭 / 取消（不写入）。 */
  onClose: () => void;
  /** 二次确认后保存坐标。 */
  onConfirm: (placeKey: string, point: CoordinatePoint) => void;
  /** 二次确认后清除坐标（仅已有坐标且非只读时提供）。 */
  onClear?: (placeKey: string) => void;
}

/** 共享坐标手工输入弹层。 */
export function CoordinatePickerDialog({
  open,
  targets,
  initialKey = null,
  title,
  busy = false,
  error = null,
  readOnly = false,
  testIdPrefix = 'coord',
  onClose,
  onConfirm,
  onClear,
}: CoordinatePickerDialogProps): JSX.Element | null {
  const tid = (suffix: string): string => `${testIdPrefix}-${suffix}`;
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const targetKeys = targets.map((target) => target.key).join('|');
  useCustomModal(open, dialogRef, busy ? undefined : onClose, { id: `${testIdPrefix}-dialog` });

  const [activeKey, setActiveKey] = useState('');
  const [step, setStep] = useState<'pick' | 'confirm'>('pick');
  /** 二次确认的动作：保存坐标或清除坐标。 */
  const [action, setAction] = useState<'save' | 'clear'>('save');
  const [latText, setLatText] = useState('');
  const [lngText, setLngText] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  /** 打开或切换目标集合时，从目标当前坐标重置步骤与输入。 */
  useEffect(() => {
    if (!open) return;
    const list = targetsRef.current;
    const next = list.find((target) => target.key === initialKey) ?? list[0] ?? null;
    setActiveKey(next?.key ?? '');
    setStep('pick');
    setAction('save');
    setLocalError(null);
    setLatText(next?.coords ? String(next.coords.lat) : '');
    setLngText(next?.coords ? String(next.coords.lng) : '');
  }, [open, initialKey, targetKeys]);

  /** Esc 关闭（保存中不打断）。 */
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  if (!open) return null;
  const activeTarget =
    targets.find((target) => target.key === activeKey) ??
    targets.find((target) => target.key === initialKey) ??
    targets[0] ??
    null;
  if (!activeTarget) return null;

  const currentPoint: CoordinatePoint | null = activeTarget.coords ?? null;
  const existingSource = activeTarget.source ?? '';
  const existingSourceLabel = coordinateSourceLabel(existingSource);
  const currentStatusLabel = coordinateStatusLabel({
    located: currentPoint !== null,
    geoStatus: currentPoint ? 'exact' : 'unresolved',
    source: existingSource,
  });
  const currentText =
    currentPoint !== null
      ? `当前坐标：${formatCoordinatePoint(currentPoint)}（${existingSourceLabel || currentStatusLabel}）`
      : '当前未定位';
  const dialogTitle =
    title ?? `${currentPoint !== null ? '修改坐标' : '补全坐标'} · ${activeTarget.name}`;
  const parsed = parseCoordinateInput(latText, lngText);
  const parsedPoint = typeof parsed === 'string' ? null : parsed;
  const displayError = localError ?? error;
  const overwriteNote =
    step === 'confirm' && action === 'save' && currentPoint !== null && existingSource !== 'manual'
      ? `${
          existingSourceLabel ? `原坐标来自${existingSourceLabel}` : '原坐标不是手动标点'
        }，保存后将改记为手动标点。`
      : null;

  /** 切换目标地点：重置为步骤 1 并回填该地点当前坐标。 */
  const switchTarget = (key: string): void => {
    if (busy) return;
    const next = targets.find((target) => target.key === key);
    if (!next) return;
    setActiveKey(next.key);
    setStep('pick');
    setAction('save');
    setLocalError(null);
    setLatText(next.coords ? String(next.coords.lat) : '');
    setLngText(next.coords ? String(next.coords.lng) : '');
  };

  const handleNext = (): void => {
    if (readOnly || busy) return;
    const result = parseCoordinateInput(latText, lngText);
    if (typeof result === 'string') {
      setLocalError(result);
      return;
    }
    setLocalError(null);
    setAction('save');
    setStep('confirm');
  };

  const handleClearRequest = (): void => {
    if (readOnly || busy || !onClear || currentPoint === null) return;
    setLocalError(null);
    setAction('clear');
    setStep('confirm');
  };

  const handleConfirm = (): void => {
    if (readOnly || busy) return;
    if (action === 'clear') {
      setLocalError(null);
      onClear?.(activeTarget.key);
      return;
    }
    const result = parseCoordinateInput(latText, lngText);
    if (typeof result === 'string') {
      setLocalError(result);
      setStep('pick');
      return;
    }
    setLocalError(null);
    onConfirm(activeTarget.key, result);
  };

  const errorNotice = displayError ? (
    <div className="ta-notice ta-notice--danger" role="alert" data-testid={tid('error')}>
      {displayError}
    </div>
  ) : null;

  // 挂到 body：地点详情 / 交通详情等宿主抽屉自带高 z-index 门户，弹层若留在抽屉子树里
  // 会被抽屉的层叠上下文压在下面（手机上表现为「点了没反应」）。
  return createPortal(
    <div
      className="ta-coord-dialog-backdrop"
      data-testid={tid('backdrop')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="ta-coord-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={dialogTitle}
        data-testid={tid('dialog')}
        data-coord-step={step}
        tabIndex={-1}
      >
        <div className="ta-coord-dialog__head">
          <b className="ta-coord-dialog__title">{dialogTitle}</b>
          <button
            type="button"
            className="ta-coord-dialog__close"
            data-testid={tid('close')}
            disabled={busy}
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        <div className="ta-coord-dialog__body">
          {step === 'pick' ? (
            <>
              {targets.length > 1 ? (
                <SlidingTabList
                  activeKey={activeTarget.key}
                  className="ta-coord-tabs"
                  role="tablist"
                  aria-label="选择地点"
                  radius={8}
                >
                  {targets.map((target, index) => {
                    const selected = target.key === activeTarget.key;
                    const role = target.role ?? `地点 ${index + 1}`;
                    return (
                      <button
                        key={target.key}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        className={selected ? 'ta-coord-tab ta-coord-tab--on' : 'ta-coord-tab'}
                        data-testid={tid('tab')}
                        data-coord-key={target.key}
                        disabled={busy}
                        onClick={() => switchTarget(target.key)}
                      >
                        <span className="ta-coord-tab__role">{role}</span>
                        <span className="ta-coord-tab__name">{target.name}</span>
                      </button>
                    );
                  })}
                </SlidingTabList>
              ) : null}

              {activeTarget.city || activeTarget.address ? (
                <div className="ta-small ta-muted ta-coord-dialog__meta">
                  {[activeTarget.city, activeTarget.address].filter(Boolean).join(' · ')}
                </div>
              ) : null}

              <div className="ta-small ta-coord-dialog__current" data-testid={tid('current')}>
                {currentText}
              </div>

              <div
                className="ta-small ta-muted ta-coord-dialog__hint"
                data-testid={tid('manual-hint')}
              >
                请填写经纬度（GCJ-02）；在地图上选点请使用页面地图。
              </div>

              <div className="ta-coord-fields">
                <label className="ta-coord-field">
                  <span className="ta-coord-field__label">纬度</span>
                  <input
                    className="ta-coord-input"
                    data-testid={tid('lat')}
                    value={latText}
                    inputMode="decimal"
                    placeholder="例如 27.9150"
                    disabled={readOnly || busy}
                    onChange={(event) => {
                      setLatText(event.target.value);
                      setLocalError(null);
                    }}
                  />
                </label>
                <label className="ta-coord-field">
                  <span className="ta-coord-field__label">经度</span>
                  <input
                    className="ta-coord-input"
                    data-testid={tid('lng')}
                    value={lngText}
                    inputMode="decimal"
                    placeholder="例如 112.5266"
                    disabled={readOnly || busy}
                    onChange={(event) => {
                      setLngText(event.target.value);
                      setLocalError(null);
                    }}
                  />
                </label>
              </div>
              {errorNotice}
            </>
          ) : (
            <>
              <dl className="ta-coord-confirm">
                <div className="ta-coord-confirm__row">
                  <dt>地点</dt>
                  <dd data-testid={tid('confirm-place')}>{activeTarget.name}</dd>
                </div>
                <div className="ta-coord-confirm__row">
                  <dt>原坐标</dt>
                  <dd data-testid={tid('old')}>
                    {currentPoint !== null
                      ? `${formatCoordinatePoint(currentPoint)}${
                          existingSourceLabel ? `（${existingSourceLabel}）` : ''
                        }`
                      : '未定位'}
                  </dd>
                </div>
                <div className="ta-coord-confirm__row">
                  <dt>新坐标</dt>
                  <dd data-testid={tid('new')}>
                    {action === 'clear'
                      ? '清除坐标（回到未定位）'
                      : parsedPoint
                        ? formatCoordinatePoint(parsedPoint)
                        : '—'}
                  </dd>
                </div>
                <div className="ta-coord-confirm__row">
                  <dt>坐标来源</dt>
                  <dd data-testid={tid('source')}>{action === 'clear' ? '无' : '手动标点'}</dd>
                </div>
              </dl>
              {overwriteNote ? (
                <div
                  className="ta-notice ta-notice--warn"
                  data-testid={tid('overwrite-note')}
                >
                  {overwriteNote}
                </div>
              ) : null}
              {action === 'clear' ? (
                <div className="ta-small ta-muted ta-coord-dialog__hint">
                  清除后该地点会回到未定位状态，可随后再补全。
                </div>
              ) : null}
              {errorNotice}
            </>
          )}
        </div>

        <div className="ta-coord-dialog__foot">
          {readOnly ? (
            <Button size="small" variant="outlined" data-testid={tid('cancel')} onClick={onClose}>
              关闭
            </Button>
          ) : step === 'pick' ? (
            <>
              {currentPoint !== null && onClear ? (
                <Button
                  size="small"
                  variant="text"
                  color="inherit"
                  className="ta-coord-dialog__clear"
                  data-testid={tid('clear')}
                  disabled={busy}
                  onClick={handleClearRequest}
                >
                  清空坐标
                </Button>
              ) : null}
              <span className="ta-coord-dialog__spacer" />
              <Button
                size="small"
                variant="outlined"
                data-testid={tid('cancel')}
                disabled={busy}
                onClick={onClose}
              >
                取消
              </Button>
              <Button
                size="small"
                variant="contained"
                data-testid={tid('next')}
                disabled={busy}
                onClick={handleNext}
              >
                下一步
              </Button>
            </>
          ) : (
            <>
              <span className="ta-coord-dialog__spacer" />
              <Button
                size="small"
                variant="outlined"
                data-testid={tid('back')}
                disabled={busy}
                onClick={() => {
                  setLocalError(null);
                  setStep('pick');
                }}
              >
                返回修改
              </Button>
              <Button
                size="small"
                variant="contained"
                data-testid={tid('confirm')}
                disabled={busy}
                onClick={handleConfirm}
              >
                {busy ? (action === 'clear' ? '清除中…' : '保存中…') : action === 'clear' ? '确认清除' : '确认保存'}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default CoordinatePickerDialog;
