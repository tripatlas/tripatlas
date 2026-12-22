/**
 * 对比修改模式的地图选点浮层。
 *
 * 复用完整预览同一套 MapView / 坐标拾取状态机 / 确认条：点击地图落点，
 * 确认后按手动标点保存；地图不可用时自动回退到坐标输入弹层。
 * 只包含地图与确认条（不再叠一层目录列表），避免选点时出现多层滚动条。
 */
import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { buildMapPayload } from '@tripatlas/core/renderer';
import type { DraftView } from '../types/drafts.js';
import { MapView } from './MapView.js';
import { CoordinatePickerDialog } from './coords/CoordinatePickerDialog.js';
import { CoordinatePickBar } from './coords/CoordinatePickBar.js';
import { useCoordinatePick } from './coords/useCoordinatePick.js';
import { buildCoordinatePickTargets } from './coords/coordinateTargets.js';
import type { CoordinatePoint } from './coords/coordinateModel.js';

export interface DraftGeometryMapPickerProps {
  draft: DraftView;
  /** 要在地图上补全 / 修正坐标的地点 key。 */
  placeKey: string;
  /** 保存 / 清除失败时的错误文案。 */
  error?: string | null;
  onClose: () => void;
  onSave: (placeKey: string, point: CoordinatePoint) => Promise<boolean> | boolean | void;
  onClear?: (placeKey: string) => Promise<boolean> | boolean | void;
}

/** 对比修改模式的地图选点浮层。 */
export function DraftGeometryMapPicker({
  draft,
  placeKey,
  error = null,
  onClose,
  onSave,
  onClear,
}: DraftGeometryMapPickerProps): JSX.Element | null {
  const payload = useMemo(() => buildMapPayload(draft.payload), [draft.payload]);
  const pick = useCoordinatePick({
    onSave,
    ...(onClear ? { onClear } : {}),
    error,
  });
  const startedRef = useRef(false);
  const seenSessionRef = useRef(false);

  // 打开时按地点构造目标（合成地点会被 buildCoordinatePickTargets 过滤）。
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    const input = buildCoordinatePickTargets(draft.payload, placeKey);
    if (input.targets.length === 0) {
      onClose();
      return;
    }
    pick.start(input, { manual: false });
    // 仅首次挂载启动一次；pick.start 身份稳定。
  }, []);

  // 保存成功 / 取消后会话清空即关闭浮层；保存失败时会话仍在，保留确认条显示错误。
  useEffect(() => {
    if (pick.session) {
      seenSessionRef.current = true;
      return;
    }
    if (seenSessionRef.current && !pick.busy) onClose();
  }, [onClose, pick.busy, pick.session]);

  // Esc 仅在地图选点模式关闭；手动输入弹层自行处理 Esc。
  useEffect(() => {
    if (!pick.session?.map) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') pick.cancel();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pick.cancel, pick.session]);

  if (typeof document === 'undefined') return null;

  const session = pick.session;
  const handleCancel = (): void => {
    pick.cancel();
    onClose();
  };

  return (
    <>
      {createPortal(
        <div
          className="ta-map-overlay ta-map-overlay--pick"
          data-testid="draft-geo-map-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="地图选点"
        >
          <div className="ta-map-overlay__stage">
            <MapView
              payload={payload}
              focusKeys={[placeKey]}
              enableMap
              picking={Boolean(session?.map)}
              pickMarker={session?.picked ?? null}
              onPickPoint={pick.pick}
              onPickUnavailable={pick.fallbackToManual}
            />
          </div>
          <button
            type="button"
            className="ta-map-overlay__close"
            data-testid="draft-geo-map-close"
            aria-label="关闭地图选点"
            onClick={handleCancel}
          >
            ✕
          </button>
          <section
            className="ta-map-sheet ta-map-sheet--pick"
            data-testid="draft-geo-map-sheet"
            aria-label="确认坐标"
          >
            <div className="ta-map-sheet__pick" data-testid="draft-geo-map-pick">
              {session?.map ? (
                <CoordinatePickBar
                  targets={session.targets}
                  activeKey={session.activeKey}
                  picked={session.picked}
                  busy={pick.busy}
                  error={pick.error}
                  variant="inline"
                  onSelectTarget={pick.switchTarget}
                  onCancel={handleCancel}
                  onConfirm={pick.confirm}
                  testIdPrefix="draft-map-pick"
                />
              ) : null}
            </div>
          </section>
        </div>,
        document.body,
      )}
      {session && !session.map ? (
        <CoordinatePickerDialog
          open
          testIdPrefix="draft-geo"
          targets={session.targets}
          initialKey={session.activeKey}
          busy={pick.busy}
          error={pick.error}
          onClose={handleCancel}
          onConfirm={(key, point) => pick.confirmManual(key, point)}
          {...(onClear ? { onClear: (key: string) => pick.clearManual(key) } : {})}
        />
      ) : null}
    </>
  );
}

export default DraftGeometryMapPicker;
