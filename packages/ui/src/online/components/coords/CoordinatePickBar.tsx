/**
 * 坐标拾取确认条（桌面地图浮层 / 手机地图抽屉共用）。
 * ---------------------------------------------------------------
 * 在地图上选点后展示二次确认：地点名（交通卡片可切换起点 / 终点）、原坐标、
 * 新坐标与来源提示；只有「确认保存」才把候选坐标写为 manual 坐标，
 * 「取消」/ Esc 不写入。所有操作都是原生按钮，可键盘操作。
 */
import { SlidingTabList } from '../SlidingTabs.js';
import { useTabSlide } from '../../hooks/useTabSlide.js';
import { useBackOverlay } from '../BackOverlays.js';
import {
  coordinateSourceLabel,
  coordinateStatusLabel,
} from './CoordinateStatus.js';
import {
  formatCoordinatePoint,
  type CoordinatePickerTarget,
  type CoordinatePoint,
} from './coordinateModel.js';

/** 坐标拾取确认条属性。 */
export interface CoordinatePickBarProps {
  /** 可选目标地点（交通卡片为 [起点, 终点]）。 */
  targets: readonly CoordinatePickerTarget[];
  /** 当前目标地点 key。 */
  activeKey: string;
  /** 已拾取的候选坐标（null = 尚未选点，确认按钮禁用）。 */
  picked: CoordinatePoint | null;
  /** 宿主保存中。 */
  busy?: boolean;
  /** 保存失败提示。 */
  error?: string | null;
  /** 外观：floating = 浮在桌面地图上；inline = 放在手机地图抽屉内。 */
  variant?: 'floating' | 'inline';
  /** 切换交通卡片起点 / 终点（清空候选坐标）。 */
  onSelectTarget: (key: string) => void;
  /** 取消（不写入）。 */
  onCancel: () => void;
  /** 确认保存。 */
  onConfirm: () => void;
  /** data-testid 前缀（默认 `coord-pick`）。 */
  testIdPrefix?: string;
}

/** 坐标拾取确认条。 */
export function CoordinatePickBar({
  targets,
  activeKey,
  picked,
  busy = false,
  error = null,
  variant = 'floating',
  onSelectTarget,
  onCancel,
  onConfirm,
  testIdPrefix = 'coord-pick',
}: CoordinatePickBarProps): JSX.Element | null {
  const tid = (suffix: string): string => `${testIdPrefix}-${suffix}`;
  // 拾取确认条存在期间，系统返回取消本次拾取会话（不写入坐标）。
  useBackOverlay(true, busy ? undefined : onCancel, `${testIdPrefix}-cancel-session`);
  const target = targets.find((item) => item.key === activeKey) ?? targets[0] ?? null;
  const targetSlideClass = useTabSlide(target?.key ?? '', targets.map((item) => item.key));
  if (!target) return null;

  const oldPoint = target.coords ?? null;
  const sourceLabel = coordinateSourceLabel(target.source);
  const oldStatusLabel =
    sourceLabel || coordinateStatusLabel({ located: true, source: target.source });
  const composing = !picked;
  const displayName = target.role ? `${target.role} · ${target.name}` : target.name;
  const overwriteNote =
    oldPoint !== null && (target.source ?? '') !== 'manual'
      ? `${sourceLabel ? `原坐标来自${sourceLabel}` : '原坐标不是手动标点'}，保存后将改记为手动标点。`
      : null;

  return (
    <section
      className={`ta-coord-pick ta-coord-pick--${variant}`}
      data-testid={tid('bar')}
      data-coord-variant={variant}
      data-coord-picking={composing ? 'true' : 'false'}
      role="region"
      aria-label="确认坐标"
    >
      <div className="ta-coord-pick__head">
        <b className="ta-coord-pick__title">{oldPoint !== null ? '修改坐标' : '补全坐标'}</b>
        <span className="ta-coord-pick__hint" data-testid={tid('hint')}>
          {composing ? '点击地图选择新位置' : '确认后保存为手动标点'}
        </span>
      </div>

      {targets.length > 1 ? (
        <SlidingTabList
          activeKey={target.key}
          className="ta-coord-pick__targets"
          role="tablist"
          aria-label="选择地点"
          radius={8}
        >
          {targets.map((item, index) => {
            const selected = item.key === target.key;
            const role = item.role ?? `地点 ${index + 1}`;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={selected}
                className={
                  selected
                    ? 'ta-coord-pick__target ta-coord-pick__target--on'
                    : 'ta-coord-pick__target'
                }
                data-testid={tid('target')}
                data-coord-key={item.key}
                disabled={busy}
                onClick={() => onSelectTarget(item.key)}
              >
                <span className="ta-coord-pick__target-role">{role}</span>
                <span className="ta-coord-pick__target-name">{item.name}</span>
              </button>
            );
          })}
        </SlidingTabList>
      ) : null}

      <div className={`ta-coord-pick__place ${targetSlideClass}`} data-testid={tid('place')}>
        {displayName}
      </div>

      <dl className="ta-coord-pick__rows">
        <div className="ta-coord-pick__row">
          <dt>原坐标</dt>
          <dd data-testid={tid('old')}>
            {oldPoint !== null
              ? `${formatCoordinatePoint(oldPoint)}（${oldStatusLabel}）`
              : '未定位'}
          </dd>
        </div>
        <div className="ta-coord-pick__row">
          <dt>新坐标</dt>
          <dd data-testid={tid('new')}>
            {picked ? formatCoordinatePoint(picked) : '点击地图选择位置'}
          </dd>
        </div>
      </dl>

      {overwriteNote ? (
        <div className="ta-coord-pick__note" data-testid={tid('overwrite-note')}>
          {overwriteNote}
        </div>
      ) : null}

      {error ? (
        <div className="ta-coord-pick__error" role="alert" data-testid={tid('error')}>
          {error}
        </div>
      ) : null}

      <div className="ta-coord-pick__actions">
        <button
          type="button"
          className="ta-coord-pick__btn"
          data-testid={tid('cancel')}
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="ta-coord-pick__btn ta-coord-pick__btn--primary"
          data-testid={tid('confirm')}
          disabled={busy || picked === null}
          onClick={onConfirm}
        >
          {busy ? '保存中…' : '确认保存'}
        </button>
      </div>
    </section>
  );
}

export default CoordinatePickBar;
