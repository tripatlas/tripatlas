/**
 * 草稿地点坐标补全弹层。
 *
 * 支持「地图选点」与「手动输入经纬度」两条路径：有前端地图凭证时显示地图，
 * 点击地图回填经纬度；没有凭证或地图加载失败时仍可用数字输入完成补全。
 * 保存 / 清除由宿主调用草稿坐标接口写回并刷新草稿，因此会同步清理对应的未定位提示。
 */
import { useEffect, useState, type CSSProperties } from 'react';
import Button from '@mui/material/Button';
import { CoordinatePicker } from './CoordinatePicker.js';
import { isMapConfigured, type LngLatPoint } from '../lib/mapAdapter.js';
import type { DraftView } from '../types/drafts.js';

/** 坐标来源展示文案。 */
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  manual: '手动标点',
  provider: '自动解析',
  offline_admin: '离线近似',
  import: '导入',
};

/** 输入框样式（与地点详情栏一致）。 */
const INPUT_STYLE: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  font: 'inherit',
  fontSize: 13,
  padding: '6px 8px',
  border: '1px solid var(--line-strong)',
  borderRadius: 4,
  background: 'var(--card)',
  color: 'inherit',
};

export interface DraftGeometryDialogProps {
  open: boolean;
  draft: DraftView;
  /** 要补全 / 检查的地点 key。 */
  placeKey: string | null;
  /** 只读（已采纳 / 已放弃 / 已过期 / 已打回等不允许再改的状态）。 */
  readOnly?: boolean;
  busy?: boolean;
  /** 宿主保存失败时的错误文案。 */
  error?: string | null;
  onClose: () => void;
  onSaveCoords: (placeKey: string, coords: LngLatPoint) => void;
  onClearCoords: (placeKey: string) => void;
}

/** 校验并解析经纬度输入。 */
function parsePoint(latText: string, lngText: string): LngLatPoint | string {
  const lat = Number(latText.trim());
  const lng = Number(lngText.trim());
  if (latText.trim() === '' || lngText.trim() === '' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return '请填写有效的纬度和经度数字。';
  }
  if (lat < -90 || lat > 90) return '纬度需要在 -90 到 90 之间。';
  if (lng < -180 || lng > 180) return '经度需要在 -180 到 180 之间。';
  return { lat, lng };
}

/** 草稿地点坐标补全弹层。 */
export function DraftGeometryDialog({
  open,
  draft,
  placeKey,
  readOnly = false,
  busy = false,
  error = null,
  onClose,
  onSaveCoords,
  onClearCoords,
}: DraftGeometryDialogProps): JSX.Element | null {
  const place = placeKey ? draft.trip.places[placeKey] ?? null : null;
  const existingCoords = place?.coords ?? null;
  const initialPoint: LngLatPoint | null =
    existingCoords && typeof existingCoords.lat === 'number' && typeof existingCoords.lng === 'number'
      ? { lat: existingCoords.lat, lng: existingCoords.lng }
      : null;
  const [latText, setLatText] = useState('');
  const [lngText, setLngText] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  // 每次切换地点或重新打开时，从草稿当前坐标重置输入。
  useEffect(() => {
    if (!open || !placeKey) return;
    setLatText(initialPoint ? String(initialPoint.lat) : '');
    setLngText(initialPoint ? String(initialPoint.lng) : '');
    setLocalError(null);
    // 初始坐标由草稿当前值派生；只在地点或打开状态变化时重置，避免输入过程中被覆盖。
  }, [open, placeKey]);

  if (!open || !place || !placeKey) return null;

  const mapConfigured = isMapConfigured();
  const source = existingCoords?.source;
  const sourceLabel = source ? SOURCE_LABELS[source] ?? source : null;
  const displayError = localError ?? error;

  const handlePick = (point: LngLatPoint): void => {
    setLatText(String(point.lat));
    setLngText(String(point.lng));
    setLocalError(null);
  };

  const handleSave = (): void => {
    if (readOnly || busy) return;
    const parsed = parsePoint(latText, lngText);
    if (typeof parsed === 'string') {
      setLocalError(parsed);
      return;
    }
    setLocalError(null);
    onSaveCoords(placeKey, parsed);
  };

  return (
    <div
      className="ta-modal-backdrop"
      data-testid="draft-geo-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="ta-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`补全坐标：${place.name}`}
        style={{ maxWidth: 480 }}
      >
        <div className="ta-modal__head">
          <b>补全坐标 · {place.name}</b>
          <button type="button" className="ta-chip" data-testid="draft-geo-close" onClick={onClose}>
            关闭
          </button>
        </div>
        <div className="ta-modal__body">
          {place.city || place.address ? (
            <div className="ta-small ta-muted" style={{ marginBottom: 8 }}>
              {[place.city, place.address].filter(Boolean).join(' · ')}
            </div>
          ) : null}
          <div className="ta-small" data-testid="draft-geo-current" style={{ marginBottom: 8 }}>
            {initialPoint
              ? `当前坐标：${initialPoint.lat.toFixed(6)}, ${initialPoint.lng.toFixed(6)}${sourceLabel ? `（${sourceLabel}）` : ''}`
              : '当前未定位'}
          </div>

          {mapConfigured ? (
            <div style={{ marginBottom: 10 }}>
              <CoordinatePicker
                key={placeKey}
                initial={initialPoint}
                center={initialPoint}
                onPick={handlePick}
                height={240}
              />
              <div className="ta-small ta-muted" style={{ marginTop: 4 }}>
                点击地图选取位置，也可以直接修改下方经纬度（GCJ-02）。
              </div>
            </div>
          ) : (
            <div
              className="ta-small ta-muted"
              data-testid="draft-geo-map-unavailable"
              style={{ marginBottom: 10 }}
            >
              未配置在线地图，可直接填写经纬度补全。
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
            <label style={{ flex: 1 }}>
              <span style={{ display: 'block', fontSize: 12, opacity: 0.7, marginBottom: 4 }}>纬度</span>
              <input
                style={INPUT_STYLE}
                data-testid="draft-geo-lat"
                value={latText}
                inputMode="decimal"
                disabled={readOnly}
                placeholder="例如 27.9150"
                onChange={(event) => {
                  setLatText(event.target.value);
                  setLocalError(null);
                }}
              />
            </label>
            <label style={{ flex: 1 }}>
              <span style={{ display: 'block', fontSize: 12, opacity: 0.7, marginBottom: 4 }}>经度</span>
              <input
                style={INPUT_STYLE}
                data-testid="draft-geo-lng"
                value={lngText}
                inputMode="decimal"
                disabled={readOnly}
                placeholder="例如 112.5266"
                onChange={(event) => {
                  setLngText(event.target.value);
                  setLocalError(null);
                }}
              />
            </label>
          </div>

          {displayError ? (
            <div
              className="ta-notice ta-notice--danger"
              data-testid="draft-geo-error"
              style={{ marginBottom: 10 }}
            >
              {displayError}
            </div>
          ) : null}

          {!readOnly ? (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              {existingCoords ? (
                <Button
                  size="small"
                  variant="text"
                  color="inherit"
                  data-testid="draft-geo-clear"
                  disabled={busy}
                  onClick={() => onClearCoords(placeKey)}
                >
                  清除坐标
                </Button>
              ) : null}
              <Button
                size="small"
                variant="contained"
                data-testid="draft-geo-save"
                disabled={busy}
                onClick={handleSave}
              >
                {busy ? '保存中…' : '保存坐标'}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default DraftGeometryDialog;
