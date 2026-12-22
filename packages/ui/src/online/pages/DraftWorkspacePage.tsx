/**
 * 草稿工作台（`/plans/:planId/drafts/:draftId` 与 `.../preview`）。
 * ---------------------------------------------------------------
 * 同一份草稿的两个展示模式：对比修改（评审改动）与完整预览（交互式行程）。
 * 两个模式共用页头、模式切换、共享提示带、底部采纳/打回操作栏与同一份草稿数据；
 * 切换模式只切换路由子路径（replace），不重新挂载工作台、不重复请求草稿。
 *
 * 性能约束：首屏只读草稿本身，不请求版本列表与版本内容；只有用户在对比模式主动切到
 * 「改前」时才按需读取对应版本。预览模式首次进入才挂载交互式渲染器，切回对比时卸载，
 * 再次进入时重新挂载并恢复滚动位置（不隐藏零尺寸容器，避免地图尺寸异常）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useMatch, useNavigate, useParams } from 'react-router-dom';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import type {
  DraftGeometryInput,
  DraftGeometryOutcome,
  DraftGeometryReport,
  DraftView,
} from '../types/drafts.js';
import { useOnlineServices } from '../services.js';
import { DraftReview, type DraftCompareTarget } from '../components/DraftReview.js';
import { DraftChangeList } from '../components/DraftChangeList.js';
import { DraftItineraryView } from '../components/DraftItineraryView.js';
import { DraftActionBar } from '../components/DraftActionBar.js';
import { DraftGeometryPanel } from '../components/DraftGeometryPanel.js';
import { DraftGeometryMapPicker } from '../components/DraftGeometryMapPicker.js';
import { CoordinatePickerDialog, type CoordinatePickerTarget } from '../components/coords/CoordinatePickerDialog.js';
import {
  coordinateTargetsFromTripData,
  isSyntheticPlaceKey,
} from '../components/coords/coordinateTargets.js';
import { PageHeader } from '../components/PageHeader.js';
import { Icon } from '../components/Icon.js';
import { TripSurface } from '../components/TripSurface.js';
import { navigateBack, scrollElementToTop } from '../lib/navigation.js';
import type { ItineraryVersionDetail, ItineraryVersionSummary } from '../types/domain.js';
import type { DiffTargets, TripDiff } from '@tripatlas/core/edit';
import '../styles/draftPreview.css';

type DraftMode = 'compare' | 'preview';

/** 预览模式卸载前的滚动位置（桌面滚 `#side`，移动端滚 `.trip-render-host`）。 */
interface PreviewScrollMemory {
  host: number;
  side: number;
}

/** 改动总数（按行计）。 */
function countChanges(diff: TripDiff | null): number {
  if (!diff) return 0;
  const dayLines = diff.days
    .filter((day) => day.changed)
    .reduce((sum, day) => sum + day.lines.length, 0);
  const sectionLines = diff.sections.reduce((sum, section) => sum + section.lines.length, 0);
  return dayLines + sectionLines;
}

/** 页头状态 chip：状态优先于过期，待采纳单独高亮。 */
function workspaceStatus(draft: DraftView): { label: string; tone: 'pending' | 'warn' | 'muted' } {
  if (draft.status === 'rejected') return { label: '已打回', tone: 'warn' };
  if (draft.status === 'adopted') return { label: '已采纳', tone: 'pending' };
  if (draft.status === 'discarded') return { label: '已放弃', tone: 'muted' };
  if (draft.expired) return { label: '已过期', tone: 'warn' };
  return { label: '待采纳', tone: 'pending' };
}

/** 坐标补全面板「手动标点」弹层当前目标（面板内逐地点手工输入）。 */
interface GeoDialogState {
  keys: readonly string[];
  initialKey: string;
}

/** 单点在线解析入参（契约动作 resolve_place）。 */
function resolvePlaceInput(placeKey: string): DraftGeometryInput {
  return { action: 'resolve_place', place_key: placeKey };
}

/** 按真实解析结果生成提示，未定位 / 多候选 / 失败时不再谎报“已解析”。 */
function buildGeometryNotice(input: DraftGeometryInput, report: DraftGeometryReport): string {
  if (input.action === 'set_coords') return '已保存手动坐标。';
  if (input.action === 'clear_coords') return '已清除该地点坐标。';
  if (input.action === 'resolve_place') {
    const item = report.places.find((place) => place.place_key === input.place_key);
    if (!item) return '没有可解析的地点。';
    const single: Record<DraftGeometryOutcome, string> = {
      resolved: `已解析「${item.place_name}」的坐标。`,
      approximate: `已解析「${item.place_name}」的近似坐标，可在地图上微调。`,
      ambiguous: `「${item.place_name}」有多个候选，请选择候选或手动标点。`,
      unresolved: `未找到「${item.place_name}」的坐标，可手动标点或在地图上选点。`,
      failed: `「${item.place_name}」在线解析失败，可稍后重试或手动标点。`,
      kept: `「${item.place_name}」已有坐标，未覆盖。`,
      manual: `已保存「${item.place_name}」的手动坐标。`,
      cleared: `已清除「${item.place_name}」的坐标。`,
    };
    return single[item.outcome];
  }
  const { resolved, approximate, ambiguous, unresolved, failed } = report.summary;
  const locatedCount = resolved + approximate;
  const remaining = ambiguous + unresolved + failed;
  if (locatedCount === 0 && remaining === 0) return '没有需要在线解析的未定位地点。';
  if (locatedCount > 0 && remaining === 0) return `在线解析完成：已定位 ${locatedCount} 个地点。`;
  if (locatedCount > 0) {
    return `在线解析完成：已定位 ${locatedCount} 个，仍有 ${remaining} 个未定位，可逐项手动选点。`;
  }
  return `在线解析完成：仍有 ${remaining} 个未定位，可逐项手动选点。`;
}

/**
 * 由草稿构造面板手工输入弹层目标：坐标 / 定位状态 / 来源取自只读 payload，
 * 城市与地址缺失时回退到作者态 trip.places。
 */
function buildGeoDialogTargets(draft: DraftView, keys: readonly string[]): CoordinatePickerTarget[] {
  // 合成地点（如 __origin）属于计划级坐标，不在作者态草稿里，不能作为可编辑目标。
  const realKeys = keys.filter((key) => !isSyntheticPlaceKey(key));
  const roles = realKeys.length === 2 ? ['起点', '终点'] : [];
  const payloadTargets = new Map(
    coordinateTargetsFromTripData(draft.payload, realKeys, roles).map(
      (target) => [target.key, target] as const,
    ),
  );
  const targets: CoordinatePickerTarget[] = [];
  realKeys.forEach((key, index) => {
    const base = payloadTargets.get(key);
    const tripPlace = draft.trip.places[key];
    if (base) {
      targets.push({
        ...base,
        ...(tripPlace?.city && !base.city ? { city: tripPlace.city } : {}),
        ...(tripPlace?.address && !base.address ? { address: tripPlace.address } : {}),
      });
      return;
    }
    if (!tripPlace) return;
    const coords = tripPlace.coords;
    const hasCoords =
      coords !== undefined &&
      typeof coords.lat === 'number' &&
      Number.isFinite(coords.lat) &&
      typeof coords.lng === 'number' &&
      Number.isFinite(coords.lng);
    const role = roles[index];
    targets.push({
      key,
      name: tripPlace.name,
      ...(tripPlace.city ? { city: tripPlace.city } : {}),
      ...(tripPlace.address ? { address: tripPlace.address } : {}),
      coords: hasCoords ? { lat: coords.lat, lng: coords.lng } : null,
      source: coords?.source ?? null,
      ...(role ? { role } : {}),
    });
  });
  return targets;
}

interface DraftPreviewPaneProps {
  draft: DraftView;
  mapOpen: boolean;
  onMapOpen: () => void;
  onMapClose: () => void;
  /** 可编辑草稿：二次确认后保存手动坐标（桌面内联地图 / 手机地图抽屉共用）。 */
  onSaveCoords?: (placeKey: string, point: { lat: number; lng: number }) => void | boolean | Promise<void | boolean>;
  /** 手工输入弹层中清除坐标（可选）。 */
  onClearCoords?: (placeKey: string) => void | boolean | Promise<void | boolean>;
  /** 宿主回传的坐标错误提示。 */
  coordsError?: string | null;
  /** 开始一次坐标编辑时通知宿主。 */
  onCoordPickStart?: () => void;
  /** 只读草稿：只显示不可点击的坐标状态图标。 */
  readOnlyCoords?: boolean;
  scrollRef: { current: PreviewScrollMemory };
}

/**
 * 交互式预览面板：只在预览模式挂载，卸载即清理。
 * 每次挂载重新绑定 `#trip-actions` 槽位（地图按钮 Portal），并恢复上次的滚动位置。
 */
function DraftPreviewPane({
  draft,
  mapOpen,
  onMapOpen,
  onMapClose,
  onSaveCoords,
  onClearCoords,
  coordsError = null,
  onCoordPickStart,
  readOnlyCoords = false,
  scrollRef,
}: DraftPreviewPaneProps): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);

  /** 渲染器写入宿主后，重新取一次 `#trip-actions` 槽位，保证「地图」按钮 Portal 到当前节点。 */
  useEffect(() => {
    const slot = hostRef.current?.querySelector<HTMLElement>('#trip-actions') ?? null;
    setActionSlot((prev) => (prev === slot ? prev : slot));
  });

  useEffect(() => {
    const pane = paneRef.current;
    const host = hostRef.current;
    if (!pane || !host) return undefined;

    const applyScroll = (): void => {
      const side = host.querySelector<HTMLElement>('#side');
      if (side && scrollRef.current.side > 0) side.scrollTop = scrollRef.current.side;
      if (scrollRef.current.host > 0) host.scrollTop = scrollRef.current.host;
    };
    applyScroll();
    const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(applyScroll) : null;

    /** 捕获阶段监听后代滚动（scroll 不冒泡），卸载前始终保留最新位置。 */
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target === host) scrollRef.current.host = host.scrollTop;
      else if (target.id === 'side') scrollRef.current.side = target.scrollTop;
    };
    pane.addEventListener('scroll', onScroll, true);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      pane.removeEventListener('scroll', onScroll, true);
    };
  }, [scrollRef]);

  return (
    <div ref={paneRef} className="ta-workspace__preview" data-testid="draft-preview-view">
      {actionSlot
        ? createPortal(
            <span className="ta-editbar" data-testid="draft-preview-edit-bar">
              <Button
                size="small"
                variant="outlined"
                startIcon={<Icon name="map-pin" size={15} />}
                className="ta-trip-map-toggle"
                data-testid="draft-preview-map-toggle"
                onClick={onMapOpen}
                onMouseDown={(event) => event.preventDefault()}
                sx={{
                  minHeight: 27,
                  minWidth: 76,
                  py: 0.125,
                  px: 1,
                  fontSize: 12,
                  justifyContent: 'center',
                }}
              >
                地图
              </Button>
            </span>,
            actionSlot,
          )
        : null}

      <TripSurface
        data={draft.payload}
        hostRef={hostRef}
        height="100%"
        layout="embedded"
        mapOpen={mapOpen}
        onMapClose={onMapClose}
        {...(onSaveCoords ? { onSaveCoords } : {})}
        {...(onClearCoords ? { onClearCoords } : {})}
        {...(coordsError ? { coordsError } : {})}
        {...(onCoordPickStart ? { onCoordPickStart } : {})}
        {...(readOnlyCoords ? { readOnlyCoords: true } : {})}
      />
    </div>
  );
}

/** 草稿工作台。 */
export function DraftWorkspacePage(): JSX.Element {
  const services = useOnlineServices();
  const { planId, draftId } = useParams<{ planId: string; draftId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const previewMatch = useMatch('/plans/:planId/drafts/:draftId/preview');
  const mode: DraftMode = previewMatch ? 'preview' : 'compare';

  const [draft, setDraft] = useState<DraftView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [compareTarget, setCompareTarget] = useState<DraftCompareTarget>('base');
  const [activeTab, setActiveTab] = useState<'changes' | 'itinerary'>('changes');
  /** 逐日对比第一次打开后才挂载；之后切回改动清单时保留其状态（改前 / 改后选择不丢）。 */
  const [itineraryVisited, setItineraryVisited] = useState(false);
  const [activeDay, setActiveDay] = useState<number | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [jumpTargets, setJumpTargets] = useState<DiffTargets | null>(null);
  const [jumpKey, setJumpKey] = useState(0);
  const [mapOpen, setMapOpen] = useState(false);
  /** 服务端是否启用地理编码（null = 尚未取得 / 取得失败）。 */
  const [geocodingEnabled, setGeocodingEnabled] = useState<boolean | null>(null);
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoDialog, setGeoDialog] = useState<GeoDialogState | null>(null);
  /** 面板解析（整份 / 单点在线解析）的错误提示。 */
  const [geoError, setGeoError] = useState<string | null>(null);
  /** 坐标编辑会话（手工输入弹层 / 地图确认条）的保存错误提示。 */
  const [coordError, setCoordError] = useState<string | null>(null);
  /** 最近一次坐标操作的真实结果（面板据此回显解析结果与候选）。 */
  const [geoReport, setGeoReport] = useState<DraftGeometryReport | null>(null);
  /** 已尝试在线解析但未成功的地点，默认不再重复请求。 */
  const [geoAttempted, setGeoAttempted] = useState<ReadonlySet<string>>(() => new Set());
  /** 对比模式地图选点当前地点（null = 未打开地图浮层）。 */
  const [mapPickKey, setMapPickKey] = useState<string | null>(null);

  /** 改前内容：按需加载并按对比目标缓存。 */
  const [beforeRequested, setBeforeRequested] = useState(false);
  const [beforeVersion, setBeforeVersion] = useState<ItineraryVersionDetail | null>(null);
  const [beforeLoading, setBeforeLoading] = useState(false);
  const [beforeError, setBeforeError] = useState<string | null>(null);
  const summariesRef = useRef<ItineraryVersionSummary[] | null>(null);
  const beforeCacheRef = useRef<Partial<Record<DraftCompareTarget, ItineraryVersionDetail | null>>>({});
  const beforeSeqRef = useRef(0);

  const compareScrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const previewScrollRef = useRef<PreviewScrollMemory>({ host: 0, side: 0 });

  /** 切换「改动清单 / 逐日对比」：只滚动一次到内容顶部，避开吸顶页签。 */
  const switchTab = useCallback((next: 'changes' | 'itinerary'): void => {
    if (next === 'itinerary') setItineraryVisited(true);
    setActiveTab(next);
    requestAnimationFrame(() => {
      scrollElementToTop(
        compareScrollRef.current,
        bodyRef.current,
        (tabsRef.current?.offsetHeight ?? 46) + 20,
      );
    });
  }, []);

  /** 按来源返回上一层；直接打开或刷新时回到草稿列表；有来源时回退历史避免压栈来回跳。 */
  const handleBack = useCallback((): void => {
    if (!planId) return;
    navigateBack(location, navigate, `/plans/${planId}/drafts`);
  }, [location, navigate, planId]);

  /** 读草稿；不预取版本列表 / 版本内容。 */
  const load = useCallback(async (): Promise<void> => {
    if (!draftId) return;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setRejectError(null);
    setNotice(null);
    setActiveDay(null);
    setJumpTargets(null);
    setJumpKey(0);
    setActiveTab('changes');
    setItineraryVisited(false);
    setMapOpen(false);
    setGeoDialog(null);
    setGeoError(null);
    setCoordError(null);
    setGeoReport(null);
    setGeoAttempted(new Set());
    setMapPickKey(null);
    setBeforeRequested(false);
    setBeforeVersion(null);
    setBeforeLoading(false);
    setBeforeError(null);
    previewScrollRef.current = { host: 0, side: 0 };
    summariesRef.current = null;
    beforeCacheRef.current = {};
    beforeSeqRef.current += 1;
    try {
      const next = await services.drafts.getDraft(draftId);
      setDraft(next);
      setCompareTarget(next.conflict ? 'current' : 'base');
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [draftId, services]);

  useEffect(() => {
    void load();
  }, [load]);

  /** 读取服务端坐标解析状态（只用于提示与按钮禁用；请求失败按未知处理）。 */
  useEffect(() => {
    if (!planId) return undefined;
    let cancelled = false;
    void services.ai
      .getGenerationOptions(planId)
      .then((options) => {
        if (!cancelled) setGeocodingEnabled(options.geocoding_enabled);
      })
      .catch(() => {
        if (!cancelled) setGeocodingEnabled(null);
      });
    return () => {
      cancelled = true;
    };
  }, [planId, services]);

  /** 离开预览模式时收起全屏地图，避免下次进入时浮层残留。 */
  useEffect(() => {
    if (mode !== 'preview' && mapOpen) setMapOpen(false);
    if (mode !== 'compare' && mapPickKey) setMapPickKey(null);
  }, [mapPickKey, mapOpen, mode]);

  /** 操作提示自动消失，避免「已解析」类提示常驻占用版面。 */
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  const isFirstVersion = draft?.base_version_id === null;

  /** 当前最新版本号（冲突用；无需额外请求）。 */
  const currentVersionNo = useMemo<number | null>(() => {
    if (!draft) return null;
    if (draft.conflict) return draft.conflict.current_version_no;
    return draft.base_version_no;
  }, [draft]);

  /** 当前对比区展示的差异（随「基准 / 当前」切换；首版恒为 null）。 */
  const activeDiff = useMemo(() => {
    if (!draft || isFirstVersion) return null;
    return compareTarget === 'current' && draft.conflict ? draft.conflict_diff : draft.diff;
  }, [compareTarget, draft, isFirstVersion]);

  const changeTotal = useMemo(() => countChanges(activeDiff), [activeDiff]);

  /**
   * 待采纳草稿相对当前生效版本的差异：采纳门禁与底部操作栏都用它，
   * 不随对比区「基准 / 当前」切换变化。
   */
  const currentDiff = useMemo(() => {
    if (!draft || isFirstVersion) return null;
    return draft.conflict ? draft.conflict_diff : draft.diff;
  }, [draft, isFirstVersion]);
  const noChanges = Boolean(currentDiff !== null && !currentDiff.has_changes);

  /** 按需读取某个对比目标对应的「改前」版本内容。 */
  const loadBefore = useCallback(
    async (target: DraftCompareTarget): Promise<void> => {
      if (!planId || !draft || isFirstVersion) return;
      const cached = beforeCacheRef.current;
      if (Object.prototype.hasOwnProperty.call(cached, target)) {
        setBeforeVersion(cached[target] ?? null);
        setBeforeError(null);
        setBeforeLoading(false);
        return;
      }
      const seq = beforeSeqRef.current + 1;
      beforeSeqRef.current = seq;
      setBeforeLoading(true);
      setBeforeError(null);
      try {
        let summaries = summariesRef.current;
        if (!summaries) {
          summaries = await services.itinerary.listVersions(planId);
          summariesRef.current = summaries;
        }
        const versionId =
          target === 'current' && draft.conflict ? draft.conflict.current_version_id : draft.base_version_id;
        const summary = summaries.find((version) => version.id === versionId);
        let detail: ItineraryVersionDetail | null = null;
        if (summary) detail = await services.itinerary.getVersionDetail(planId, summary.id);
        beforeCacheRef.current[target] = detail;
        if (seq === beforeSeqRef.current) setBeforeVersion(detail);
      } catch (cause) {
        if (seq === beforeSeqRef.current) {
          setBeforeError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (seq === beforeSeqRef.current) setBeforeLoading(false);
      }
    },
    [draft, isFirstVersion, planId, services],
  );

  /** 切换对比目标。 */
  const handleCompareTargetChange = useCallback(
    (target: DraftCompareTarget): void => {
      setJumpTargets(null);
      setCompareTarget(target);
      const cached = beforeCacheRef.current;
      if (beforeRequested) {
        if (Object.prototype.hasOwnProperty.call(cached, target)) {
          setBeforeVersion(cached[target] ?? null);
          setBeforeError(null);
        } else {
          setBeforeVersion(null);
          void loadBefore(target);
        }
      }
    },
    [beforeRequested, loadBefore],
  );

  /** 用户主动切到改前视图。 */
  const handleRequestBefore = useCallback((): void => {
    setBeforeRequested(true);
    if (beforeVersion) return;
    void loadBefore(compareTarget);
  }, [beforeVersion, compareTarget, loadBefore]);

  /** 全部采纳。 */
  const handleAdopt = useCallback(async (): Promise<void> => {
    if (!draft || draft.expired || draft.status !== 'pending' || noChanges) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await services.drafts.adoptDraft(draft.id);
      if (planId) navigate(`/plans/${planId}/itinerary`);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [draft, planId, navigate, services, noChanges]);

  /** 打回（草稿保留）。 */
  const handleReject = useCallback(
    async (reply: string): Promise<void> => {
      if (!draft) return;
      setBusy(true);
      setRejectError(null);
      try {
        const updated = await services.drafts.rejectDraft(draft.id, reply);
        setDraft((prev) =>
          prev
            ? {
                ...prev,
                ...(updated && typeof updated === 'object' ? updated : {}),
                status: 'rejected',
                reply: updated?.reply ?? reply,
              }
            : prev,
        );
        setNotice('已打回并复制回话，可以把回话发给 AI 让它再改一版。');
      } catch (cause) {
        setRejectError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [draft, services],
  );

  /**
   * 写回草稿坐标（手动标点 / 清除 / 整份或单点在线解析）；成功后就地刷新草稿。
   * 返回 false 表示失败（坐标编辑会话据此保留确认条 / 弹层并展示错误）。
   */
  const applyDraftGeometry = useCallback(
    async (input: DraftGeometryInput): Promise<boolean> => {
      if (!draft) return false;
      setGeoBusy(true);
      const coordAction = input.action === 'set_coords' || input.action === 'clear_coords';
      if (coordAction) setCoordError(null);
      else setGeoError(null);
      try {
        const updated = await services.drafts.geocodeDraft(draft.id, input);
        const report = updated.geometry_report ?? null;
        setDraft(updated);
        setGeoError(null);
        setCoordError(null);
        setGeoReport(report);
        if (report) {
          setGeoAttempted((prev) => {
            const next = new Set(prev);
            for (const item of report.places) {
              if (item.outcome === 'resolved' || item.outcome === 'approximate' ||
                item.outcome === 'manual' || item.outcome === 'cleared') {
                next.delete(item.place_key);
                continue;
              }
              if (item.attempted && (item.outcome === 'ambiguous' || item.outcome === 'unresolved' ||
                item.outcome === 'failed')) {
                next.add(item.place_key);
              }
            }
            return next;
          });
        }
        if (coordAction) {
          setGeoDialog(null);
          setMapPickKey(null);
        }
        setNotice(
          report
            ? buildGeometryNotice(input, report)
            : input.action === 'set_coords'
              ? '已保存手动坐标。'
              : input.action === 'clear_coords'
                ? '已清除该地点坐标。'
                : input.action === 'resolve'
                  ? '在线解析已完成。'
                  : '在线解析已完成。',
        );
        return true;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (coordAction) setCoordError(message);
        else setGeoError(message);
        return false;
      } finally {
        setGeoBusy(false);
      }
    },
    [draft, services],
  );

  /** 保存手动坐标（行程卡片坐标图标 / 手机地图抽屉选点二次确认后调用）。 */
  const saveDraftCoords = useCallback(
    (placeKey: string, point: { lat: number; lng: number }): Promise<boolean> =>
      applyDraftGeometry({ action: 'set_coords', place_key: placeKey, lat: point.lat, lng: point.lng }),
    [applyDraftGeometry],
  );

  /** 清除地点坐标（手工输入弹层）。 */
  const clearDraftCoords = useCallback(
    (placeKey: string): Promise<boolean> =>
      applyDraftGeometry({ action: 'clear_coords', place_key: placeKey }),
    [applyDraftGeometry],
  );

  /** 打开草稿坐标面板的手工输入弹层（逐地点手动标点）。 */
  const openGeometryDialog = useCallback((placeKey: string): void => {
    setCoordError(null);
    setGeoDialog({ keys: [placeKey], initialKey: placeKey });
  }, []);

  const closeGeometryDialog = useCallback((): void => {
    setGeoDialog(null);
    setCoordError(null);
  }, []);

  /** 整份在线解析：只解析没有坐标的地点。 */
  const handleResolveAll = useCallback((): void => {
    void applyDraftGeometry({ action: 'resolve' });
  }, [applyDraftGeometry]);

  /** 单点在线解析：只解析这一个地点。 */
  const handleResolvePlace = useCallback(
    (placeKey: string): void => {
      void applyDraftGeometry(resolvePlaceInput(placeKey));
    },
    [applyDraftGeometry],
  );

  /** 选用在线解析候选坐标（按手动标点保存）。 */
  const handleUseCandidate = useCallback(
    (placeKey: string, point: { lat: number; lng: number }): void => {
      void saveDraftCoords(placeKey, point);
    },
    [saveDraftCoords],
  );

  /** 打开对比模式地图选点浮层。 */
  const openMapPicker = useCallback((placeKey: string): void => {
    setCoordError(null);
    setMapPickKey(placeKey);
  }, []);

  const closeMapPicker = useCallback((): void => {
    setMapPickKey(null);
    setCoordError(null);
  }, []);

  const dismissGeometryReport = useCallback((): void => {
    setGeoReport(null);
  }, []);

  const geometryReadOnly = Boolean(draft && (draft.expired || draft.status !== 'pending'));

  /** 跳到逐日对比的某一天并高亮。 */
  const jumpToDay = useCallback((dayNo: number): void => {
    setItineraryVisited(true);
    setActiveTab('itinerary');
    setJumpTargets(null);
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  /** 跳到逐日对比的具体位置（交通段 / 地点详情 / 预算 / 住宿 / 提醒等）。 */
  const handleJumpTargets = useCallback((targets: DiffTargets): void => {
    setItineraryVisited(true);
    setActiveTab('itinerary');
    setJumpTargets(targets);
    setJumpKey((key) => key + 1);
    const target = targets.after ?? targets.before;
    if (target && (target.kind === 'day' || target.kind === 'segment')) setActiveDay(target.day_no);
  }, []);

  /** 在逐日对比视图里点日期（跳到该天）。 */
  const handleSelectDay = useCallback((dayNo: number | null): void => {
    setJumpTargets(null);
    setActiveDay(dayNo);
    setFocusTick((tick) => tick + 1);
  }, []);

  const closeMap = useCallback((): void => setMapOpen(false), []);
  const openMap = useCallback((): void => setMapOpen(true), []);

  if (!planId || !draftId) return <div>缺少必要的地址参数</div>;

  if (loading) {
    return (
      <div data-testid="draft-workspace" data-mode={mode} className="ta-workspace ta-workspace--center">
        <div className="ta-workspace__state ta-workspace__state--center">
          <CircularProgress size={28} />
          <span className="ta-workspace__state-hint">正在读取草稿…</span>
        </div>
      </div>
    );
  }

  if (loadError || !draft) {
    return (
      <div data-testid="draft-workspace" data-mode={mode} className="ta-workspace">
        <div className="ta-workspace__head">
          <PageHeader title="草稿" onBack={handleBack} backTestId="draft-review-back" />
        </div>
        <div className="ta-workspace__state ta-workspace__state--center">
          <div
            className="ta-notice ta-notice--danger ta-notice--stack ta-workspace__load-error"
            data-testid="draft-review-load-error"
          >
            <div className="ta-notice__body">读取失败：{loadError ?? '草稿不存在'}</div>
            <div className="ta-notice__actions">
              <Button
                type="button"
                size="small"
                variant="outlined"
                onClick={() => void load()}
                data-testid="draft-review-reload"
              >
                重新加载
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const tripTitle =
    (draft.payload && typeof draft.payload.title === 'string' && draft.payload.title.trim()) || '我的行程';
  const beforePayload = beforeVersion?.data ?? null;
  const beforeLabel =
    compareTarget === 'current'
      ? `当前 v${draft.conflict?.current_version_no ?? ''}`
      : `改前 v${draft.base_version_no}`;
  /** 当前对比目标是否有可看的「改前」。 */
  const canShowBefore = !isFirstVersion && activeDiff !== null;
  const missingBeforeText =
    compareTarget === 'current' ? '当前版本内容暂不可用，只能查看改后内容。' : '基准版本已删除，只能查看改后内容。';

  const status = workspaceStatus(draft);
  const changedDayCount = currentDiff?.changed_day_nos.length ?? 0;
  let contextLine: string;
  if (isFirstVersion) {
    contextLine = draft.status === 'pending' ? '首版行程 · 尚未生效' : '首版行程';
  } else {
    const parts = ['修改草稿'];
    if (draft.base_version_id) parts.push(`基于 v${draft.base_version_no}`);
    else parts.push('基准版本已删除');
    if (draft.conflict) parts.push(`当前最新 v${draft.conflict.current_version_no}`);
    if (noChanges) parts.push('与当前版本一致');
    else if (currentDiff) parts.push(`${changedDayCount} 天有改动`);
    contextLine = parts.join(' · ');
  }

  const comparePath = `/plans/${planId}/drafts/${draftId}`;
  const previewPath = `${comparePath}/preview`;
  const compareLabel = isFirstVersion ? '首版内容' : '对比修改';

  /** 操作栏与打回回话始终以当前生效版本为基准，不随对比区的「基准 / 当前」切换。 */
  const replyBaseLabel = draft.conflict
    ? `当前版本 v${draft.conflict.current_version_no}`
    : `基准版本 v${draft.base_version_no}`;
  /** 打回后刷新页面时也要说明当前状态，而不是只剩一个「查看回话」按钮。 */
  const displayNotice = notice ?? (draft.status === 'rejected' ? '已打回：草稿保留，可按「查看回话」让 AI 再改一版。' : null);
  const hasAlerts = Boolean(
    draft.expired ||
      noChanges ||
      actionError ||
      displayNotice ||
      geoError ||
      (mode === 'preview' && draft.conflict && !isFirstVersion),
  );
  const alerts = hasAlerts ? (
    <div
      className={`ta-workspace__alerts${mode === 'compare' ? ' ta-workspace__alerts--inline' : ''}`}
      data-testid="draft-workspace-alerts"
    >
      {draft.expired ? (
        <div className="ta-notice ta-notice--warn" data-testid="draft-review-expired-banner">
          这份草稿已过期，仍可查看内容，但不能采纳或打回。
        </div>
      ) : null}

      {mode === 'preview' && draft.conflict && !isFirstVersion ? (
        <div className="ta-notice ta-notice--warn" data-testid="draft-conflict-preview-banner">
          当前正式行程已更新到 v{draft.conflict.current_version_no}（草稿基于 v{draft.conflict.base_version_no}
          ）。采纳会生成 v{draft.conflict.current_version_no + 1}；切到「{compareLabel}」可以查看会覆盖哪些内容。
        </div>
      ) : null}

      {noChanges ? (
        <div className="ta-notice ta-notice--info" data-testid="draft-no-changes">
          这份草稿与当前版本内容完全一致，不会生成新版本，可在草稿列表放弃。
        </div>
      ) : null}

      {actionError ? (
        <div className="ta-notice ta-notice--danger ta-notice--stack" data-testid="draft-review-error">
          <div className="ta-notice__body">{actionError}</div>
          <div className="ta-notice__actions">
            <Button
              type="button"
              size="small"
              variant="outlined"
              onClick={() => void handleAdopt()}
              disabled={draft.expired}
            >
              重试采纳
            </Button>
          </div>
        </div>
      ) : null}

      {displayNotice ? (
        <div
          className="ta-notice ta-notice--info ta-notice--dismissible"
          data-testid="draft-review-notice"
        >
          <span className="ta-notice__body">{displayNotice}</span>
          {notice ? (
            <button
              type="button"
              className="ta-notice__close"
              data-testid="draft-review-notice-close"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}

      {geoError ? (
        <div
          className="ta-notice ta-notice--danger ta-notice--dismissible"
          data-testid="draft-geometry-error"
        >
          <span className="ta-notice__body">{geoError}</span>
          <button
            type="button"
            className="ta-notice__close"
            data-testid="draft-geometry-error-close"
            aria-label="关闭错误提示"
            onClick={() => setGeoError(null)}
          >
            ×
          </button>
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="ta-workspace" data-testid="draft-workspace" data-mode={mode}>
      <div className="ta-workspace__head">
        <PageHeader
          title={
            <span className="ta-workspace__heading">
              <span className="ta-workspace__trip-title" data-testid="draft-workspace-title">
                {tripTitle}
              </span>
              <span
                className={`ta-workspace__status ta-workspace__status--${status.tone}`}
                data-testid="draft-workspace-status"
              >
                {status.label}
              </span>
            </span>
          }
          subtitle={<span data-testid="draft-workspace-context">{contextLine}</span>}
          onBack={handleBack}
          backTestId="draft-review-back"
          actions={
            <nav className="ta-workspace__modes" aria-label="草稿展示模式" data-testid="draft-mode-switch">
              <Link
                replace
                to={comparePath}
                state={location.state ?? undefined}
                className={`ta-workspace__mode${mode === 'compare' ? ' ta-workspace__mode--on' : ''}`}
                aria-current={mode === 'compare' ? 'page' : undefined}
                data-testid="draft-mode-compare"
              >
                {compareLabel}
              </Link>
              <Link
                replace
                to={previewPath}
                state={location.state ?? undefined}
                className={`ta-workspace__mode${mode === 'preview' ? ' ta-workspace__mode--on' : ''}`}
                aria-current={mode === 'preview' ? 'page' : undefined}
                data-testid="draft-mode-preview"
              >
                完整预览
              </Link>
            </nav>
          }
        />
      </div>

      {mode === 'preview' ? alerts : null}

      {mode === 'preview' ? (
        <DraftPreviewPane
          key={draft.id}
          draft={draft}
          mapOpen={mapOpen}
          onMapOpen={openMap}
          onMapClose={closeMap}
          {...(geometryReadOnly
            ? { readOnlyCoords: true }
            : {
                onSaveCoords: saveDraftCoords,
                onClearCoords: clearDraftCoords,
                coordsError: coordError,
                onCoordPickStart: () => setCoordError(null),
              })}
          scrollRef={previewScrollRef}
        />
      ) : (
        <div
          ref={compareScrollRef}
          className="ta-review-page ta-workspace__compare"
          data-testid="draft-compare-view"
        >
          {alerts}

          <DraftReview
            draft={draft}
            currentVersionNo={currentVersionNo}
            isFirstVersion={isFirstVersion}
            noChanges={noChanges}
            compareTarget={compareTarget}
            onCompareTargetChange={handleCompareTargetChange}
            onSelectIssueDay={jumpToDay}
          />

          <DraftGeometryPanel
            draft={draft}
            geocodingEnabled={geocodingEnabled}
            busy={geoBusy}
            readOnly={geometryReadOnly}
            report={geoReport}
            attemptedKeys={geoAttempted}
            onResolve={handleResolveAll}
            onResolvePlace={handleResolvePlace}
            onPickPlace={openGeometryDialog}
            onPickOnMap={openMapPicker}
            onUseCandidate={handleUseCandidate}
            onDismissReport={dismissGeometryReport}
          />

          {!isFirstVersion ? (
            <div
              ref={tabsRef}
              className="ta-review-tabs"
              role="tablist"
              aria-label="草稿内容视图"
              data-testid="draft-review-tabs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'changes'}
                className={activeTab === 'changes' ? 'ta-review-tab ta-review-tab--on' : 'ta-review-tab'}
                data-testid="draft-tab-changes"
                onClick={() => switchTab('changes')}
              >
                改动清单{activeDiff && changeTotal > 0 ? ` (${changeTotal})` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'itinerary'}
                className={activeTab === 'itinerary' ? 'ta-review-tab ta-review-tab--on' : 'ta-review-tab'}
                data-testid="draft-tab-itinerary"
                onClick={() => switchTab('itinerary')}
              >
                逐日对比
              </button>
            </div>
          ) : null}

          <div ref={contentRef} className="ta-review-content">
            <div ref={bodyRef} className="ta-review-body">
              {isFirstVersion ? (
                <DraftItineraryView
                  payload={draft.payload}
                  beforePayload={null}
                  beforeLabel=""
                  showCompare={false}
                  missingBeforeText=""
                  changedDayNos={[]}
                  activeDay={activeDay}
                  focusKey={focusTick}
                  onActiveDayChange={handleSelectDay}
                  jumpTargets={jumpTargets}
                  jumpKey={jumpKey}
                  resetKey={draft.id}
                  {...(geometryReadOnly
                    ? { readOnlyCoords: true }
                    : {
                        onSaveCoords: saveDraftCoords,
                        onClearCoords: clearDraftCoords,
                        coordsError: coordError,
                        onCoordPickStart: () => setCoordError(null),
                      })}
                />
              ) : (
                <>
                  <div style={{ display: activeTab === 'changes' ? undefined : 'none' }}>
                    {activeDiff ? (
                      <DraftChangeList
                        diff={activeDiff}
                        activeDay={activeDay}
                        onSelectDay={jumpToDay}
                        onJump={handleJumpTargets}
                      />
                    ) : (
                      <section className="ta-card ta-review-changes" data-testid="draft-change-list">
                        <div className="ta-review-side__head">
                          <b>改了什么</b>
                        </div>
                        <p className="ta-muted ta-small">基准版本已删除，暂时无法对比改动，只能查看改后内容。</p>
                        <Button
                          type="button"
                          size="small"
                          variant="outlined"
                          onClick={() => switchTab('itinerary')}
                          data-testid="draft-open-itinerary"
                        >
                          查看逐日内容
                        </Button>
                      </section>
                    )}
                  </div>
                  {itineraryVisited ? (
                    <div style={{ display: activeTab === 'itinerary' ? undefined : 'none' }}>
                      <DraftItineraryView
                        payload={draft.payload}
                        beforePayload={beforePayload}
                        beforeLabel={beforeLabel}
                        showCompare={canShowBefore}
                        loadingBefore={beforeLoading}
                        beforeError={beforeError}
                        onRetryBefore={() => {
                          delete beforeCacheRef.current[compareTarget];
                          void loadBefore(compareTarget);
                        }}
                        missingBeforeText={missingBeforeText}
                        onRequestBefore={handleRequestBefore}
                        changedDayNos={activeDiff?.changed_day_nos ?? []}
                        activeDay={activeDay}
                        focusKey={focusTick}
                        onActiveDayChange={handleSelectDay}
                        jumpTargets={jumpTargets}
                        jumpKey={jumpKey}
                        resetKey={draft.id}
                        {...(geometryReadOnly
                          ? { readOnlyCoords: true }
                          : {
                              onSaveCoords: saveDraftCoords,
                              onClearCoords: clearDraftCoords,
                              coordsError: coordError,
                              onCoordPickStart: () => setCoordError(null),
                            })}
                      />
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {draft.status === 'pending' || draft.status === 'rejected' ? (
        <div className="ta-workspace__dock">
          <DraftActionBar
            draft={draft}
            diff={currentDiff}
            isFirstVersion={isFirstVersion}
            busy={busy}
            expired={draft.expired}
            onAdopt={() => void handleAdopt()}
            onReject={handleReject}
            noChanges={noChanges}
            rejectError={rejectError}
            onOpenReject={() => setRejectError(null)}
            replyBaseLabel={replyBaseLabel}
          />
        </div>
      ) : null}

      {geoDialog ? (
        <CoordinatePickerDialog
          open
          testIdPrefix="draft-geo"
          targets={buildGeoDialogTargets(draft, geoDialog.keys)}
          initialKey={geoDialog.initialKey}
          busy={geoBusy}
          error={coordError}
          readOnly={geometryReadOnly}
          onClose={closeGeometryDialog}
          onConfirm={(placeKey, point) => {
            void saveDraftCoords(placeKey, point);
          }}
          onClear={(placeKey) => {
            void clearDraftCoords(placeKey);
          }}
        />
      ) : null}

      {mapPickKey && !geometryReadOnly ? (
        <DraftGeometryMapPicker
          draft={draft}
          placeKey={mapPickKey}
          error={coordError}
          onClose={closeMapPicker}
          onSave={saveDraftCoords}
          onClear={clearDraftCoords}
        />
      ) : null}
    </div>
  );
}

export default DraftWorkspacePage;
