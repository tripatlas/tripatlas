/**
 * 存档面板：命名存档与自动存档。
 * ---------------------------------------------------------------
 * 用户只看到「存档」：命名存档长期保留；自动存档折叠为一组，只保留最近若干份。
 * 存档是只读快照，不改变当前行程；恢复前会先自动存档当前内容。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import TextField from '@mui/material/TextField';
import { useOnlineServices } from '../services.js';
import type { Permissions } from '../hooks/usePermissions.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { buildReturnState } from '../lib/navigation.js';
import { dismissPlanNotice, pushPlanNotice, usePlanUiStore } from '../lib/planUiStore.js';
import { finishVersionUndo, restoreNotice, RESTORE_UNDONE } from '../lib/versionNotice.js';
import { prefetchVersionDetail } from '../lib/prefetchWorkspace.js';
import { Icon } from './Icon.js';
import type { ItineraryVersionSummary } from '../types/domain.js';

export interface ArchivesPanelProps {
  planId: string;
  planTitle: string;
  open: boolean;
  onClose: () => void;
  permissions: Permissions;
  /** 恢复存档后通知外层刷新当前行程与页头。 */
  onChanged: () => void;
  /** 「自动存档」分组是否展开（受控：外层持有，便于从预览返回后恢复）。 */
  showAuto: boolean;
  /** 切换「自动存档」分组的展开状态。 */
  onShowAutoChange: (showAuto: boolean) => void;
}

const TRIGGER_LABELS: Readonly<Record<string, string>> = {
  draft_apply: '应用草稿前',
  archive_restore: '恢复存档前',
  import_overwrite: '导入覆盖前',
  ai_direct_write: 'AI 改写前',
  mcp_direct_write: 'MCP 修改前',
};

function formatTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `${time}:${pad(date.getSeconds())}`;
}

function defaultArchiveName(planTitle: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${planTitle || '行程'} · ${now.getMonth() + 1}月${now.getDate()}日 ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

export function archiveLabel(archive: ItineraryVersionSummary): string {
  const name = archive.archive_name?.trim();
  if (name) return name;
  if (archive.archive_trigger) return TRIGGER_LABELS[archive.archive_trigger] ?? '自动存档';
  return archive.archive_kind === 'auto' ? '自动存档' : '存档';
}

const VERSION_SOURCES = {
  manual: '手动编辑',
  import: '导入',
  ai: 'AI 生成',
  restore: '恢复存档',
};

export function ArchiveMetadata({ archive }: { archive: ItineraryVersionSummary }): JSX.Element {
  const trigger = archive.archive_trigger && TRIGGER_LABELS[archive.archive_trigger];
  const kind = archive.archive_kind === 'auto' ? '自动存档'
    : archive.archive_kind === 'named' ? '命名存档' : null;
  const labels = new Set([kind, trigger, VERSION_SOURCES[archive.source], archive.note?.trim()]);
  labels.delete(archiveLabel(archive));
  return (
    <>
      <time dateTime={archive.created_at}>{formatTime(archive.created_at)}</time>
      {[...labels].map((label) => label ? ` · ${label}` : null)}
    </>
  );
}

export function ArchiveRestoreDescription({ archive }: { archive: ItineraryVersionSummary }): JSX.Element {
  const title = archiveLabel(archive);
  return (
    <div style={{ overflowWrap: 'anywhere' }}>
      <p style={{ margin: 0 }}>将用{title === '存档' ? '此存档' : `存档「${title}」`}替换当前行程。</p>
      <div className="ta-muted ta-small"><ArchiveMetadata archive={archive} /></div>
      <p className="ta-muted ta-small" style={{ marginBottom: 0 }}>
        内容不同时，当前行程会先自动存档，恢复后可在「存档 → 自动存档」中找回，也可立即撤销。
      </p>
    </div>
  );
}

interface CreateDialogState {
  kind: 'create' | 'promote';
  target?: ItineraryVersionSummary;
}

export function ArchivesPanel({
  planId,
  planTitle,
  open,
  onClose,
  permissions,
  onChanged,
  showAuto,
  onShowAutoChange,
}: ArchivesPanelProps): JSX.Element {
  const services = useOnlineServices();
  const navigate = useNavigate();
  const location = useLocation();
  const narrow = useIsNarrowViewport();
  const canWrite = permissions.can('itinerary:write');
  const { data, loading, error, reload } = useAsyncData<ItineraryVersionSummary[]>(
    () => services.itinerary.listArchives(planId),
    [planId, services],
    open,
  );
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<CreateDialogState | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [saving, setSaving] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<ItineraryVersionSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ItineraryVersionSummary | null>(null);
  const store = usePlanUiStore();
  const notices = store.notices[`${store.identity}::${planId}`];
  const pending = notices?.find((item) => item.versionChange === 'restore');
  const unchanged = notices?.find((item) => item.versionChange === 'unchanged');
  const previewRequest = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    // 打开面板即离开上一次结果，关闭后不重新计时展示旧提示。
    if (open && unchanged) dismissPlanNotice(store.identity, planId, unchanged.id);
  }, [open, planId, store.identity, unchanged]);

  useLayoutEffect(() => {
    if (open) {
      setNotice('');
      setActionError('');
    }
  }, [open, planId]);

  useLayoutEffect(() => () => {
    previewRequest.current = null;
  }, [open, planId, location.key, services]);

  const archives = useMemo(() => {
    const list = [...(data ?? [])];
    list.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return list;
  }, [data]);
  const named = archives.filter((item) => item.archive_kind === 'named');
  const auto = archives.filter((item) => item.archive_kind === 'auto');

  const resetCreateDialog = (): void => {
    setDialog(null);
    setDialogError('');
    setName('');
    setNote('');
  };

  const openCreate = (): void => {
    setDialogError('');
    setName(defaultArchiveName(planTitle));
    setNote('');
    setDialog({ kind: 'create' });
  };

  const openPromote = (archive: ItineraryVersionSummary): void => {
    setDialogError('');
    setName(archive.archive_name || '自动存档');
    setNote('');
    setDialog({ kind: 'promote', target: archive });
  };

  const handleCreate = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) {
      setDialogError('请填写存档名称');
      return;
    }
    setSaving(true);
    setDialogError('');
    try {
      await services.itinerary.createArchive(planId, {
        name: trimmed,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      resetCreateDialog();
      setNotice('已存为存档');
      reload();
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : '创建存档失败，请重试');
    } finally {
      setSaving(false);
    }
  };

  const handlePromote = async (): Promise<void> => {
    if (!dialog?.target) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setDialogError('请填写存档名称');
      return;
    }
    setSaving(true);
    setDialogError('');
    try {
      await services.itinerary.promoteArchive(planId, dialog.target.id, trimmed);
      resetCreateDialog();
      setNotice('已保留为存档');
      reload();
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : '保留为存档失败，请重试');
    } finally {
      setSaving(false);
    }
  };

  const closePanel = (): void => {
    previewRequest.current = null;
    onClose();
  };

  const openPreview = (archive: ItineraryVersionSummary): void => {
    if (!open) return;
    const request = Symbol();
    previewRequest.current = request;
    // 预取结束前不切路由；保留存档面板直到新覆盖层同帧接管，
    // 不能先 onClose() 让底层行程在路由提交前露出来。
    void Promise.allSettled([
      prefetchVersionDetail(planId, archive.id, services),
    ]).then(() => {
      if (previewRequest.current !== request) return;
      previewRequest.current = null;
      navigate(`/plans/${encodeURIComponent(planId)}/archives/${archive.id}`, {
        state: buildReturnState(location, { archivesShowAuto: showAuto }),
      });
    });
  };

  const handleRestore = async (): Promise<void> => {
    if (!restoreTarget) return;
    const target = restoreTarget;
    setRestoreTarget(null);
    setBusyId(target.id);
    setActionError('');
    try {
      const result = await services.itinerary.restoreArchive(planId, target.id);
      const feedback = restoreNotice(archiveLabel(target), result.auto_archive_id);
      if (feedback.undoAutoArchiveId) {
        pushPlanNotice(store.identity, planId, feedback);
        setNotice('');
      } else {
        setNotice(feedback.text);
      }
      onChanged();
      reload();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '恢复存档失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  const handleUndoRestore = async (): Promise<void> => {
    if (!pending?.undoAutoArchiveId || busyId) return;
    setBusyId(pending.undoAutoArchiveId);
    setActionError('');
    try {
      await services.itinerary.restoreArchive(planId, pending.undoAutoArchiveId);
      finishVersionUndo(store.identity, planId, pending, 'panel');
      setNotice(RESTORE_UNDONE);
      onChanged();
      reload();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '撤销失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    setBusyId(target.id);
    setActionError('');
    try {
      await services.itinerary.deleteArchive(planId, target.id);
      setNotice(`已删除存档「${archiveLabel(target)}」`);
      reload();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '删除存档失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  const canDeleteArchive = (archive: ItineraryVersionSummary): boolean =>
    canWrite &&
    (permissions.isOwner ||
      permissions.isAdmin ||
      (permissions.myMemberId !== undefined && archive.created_by === permissions.myMemberId));

  const renderCard = (archive: ItineraryVersionSummary, isAuto: boolean): JSX.Element => {
    return (
      <li
        key={archive.id}
        className="ta-archive-card"
        data-testid={`archive-item-${archive.id}`}
      >
        <div className="ta-archive-card__body">
          <div className="ta-archive-card__title">{archiveLabel(archive)}</div>
          <div className="ta-archive-card__meta ta-muted ta-small">
            <time dateTime={archive.created_at}>{formatTime(archive.created_at)}</time>
            {isAuto ? ' · 自动保存' : archive.note?.trim() ? ` · ${archive.note.trim()}` : ''}
          </div>
        </div>
        <div className="ta-archive-card__actions">
          <Button
            size="small"
            variant="contained"
            disabled={busyId === archive.id}
            onClick={() => openPreview(archive)}
            data-testid={`archive-view-${archive.id}`}
          >
            查看
          </Button>
          {canWrite ? (
            <Button
              size="small"
              variant="text"
              disabled={busyId !== null}
              onClick={() => setRestoreTarget(archive)}
              data-testid={`archive-restore-${archive.id}`}
            >
              恢复为当前
            </Button>
          ) : null}
          {canWrite && isAuto ? (
            <Button
              size="small"
              variant="text"
              disabled={busyId === archive.id}
              onClick={() => openPromote(archive)}
              data-testid={`archive-promote-${archive.id}`}
            >
              保留为存档
            </Button>
          ) : null}
          {!isAuto && canDeleteArchive(archive) ? (
            <Button
              size="small"
              variant="text"
              color="error"
              disabled={busyId === archive.id}
              onClick={() => setDeleteTarget(archive)}
              data-testid={`archive-delete-${archive.id}`}
            >
              删除
            </Button>
          ) : null}
        </div>
      </li>
    );
  };

  return (
    <>
      <Dialog
        open={open}
        onClose={closePanel}
        fullScreen={narrow}
        fullWidth
        maxWidth="sm"
        className="ta-archives-dialog"
        data-testid="archives-panel"
        aria-labelledby="archives-panel-title"
      >
        <DialogTitle id="archives-panel-title" className="ta-archives-head ta-sheet-head">
          <IconButton
            className="ta-sheet-head__close"
            aria-label="返回"
            title="返回"
            onClick={closePanel}
            data-testid="archives-close"
          >
            <Icon name="arrow-left" size={20} />
          </IconButton>
          <span className="ta-archives-head__row">
            <span className="ta-archives-head__title">存档</span>
          </span>
          {canWrite ? (
            <Button
              size="small"
              variant="contained"
              onClick={openCreate}
              data-testid="archive-create-open"
            >
              存为存档
            </Button>
          ) : null}
        </DialogTitle>
        <DialogContent dividers className="ta-archives-content">
          <p className="ta-archives-hint ta-muted ta-small">
            存档是当前行程的只读快照，不会改变正在编辑的行程。恢复不同内容前，当前行程会先自动存档。
          </p>
          {notice ? (
            <div className="ta-notice ta-archives-notice" role="status" data-testid="archives-notice">
              <span className="ta-archives-notice__text">{notice}</span>
            </div>
          ) : null}
          {open && pending ? (
            <div className="ta-notice ta-archives-notice" role="status" data-testid={notice ? undefined : 'archives-notice'}>
              <span className="ta-archives-notice__text">{pending.text}</span>
              {canWrite ? (
                <Button
                  size="small"
                  variant="text"
                  disabled={busyId !== null}
                  onClick={() => void handleUndoRestore()}
                  data-testid="archives-undo-restore"
                >
                  撤销恢复
                </Button>
              ) : null}
            </div>
          ) : null}
          {actionError ? (
            <div className="ta-notice ta-notice--danger" role="alert" data-testid="archives-error">
              {actionError}
            </div>
          ) : null}
          {loading && !data ? (
            <div className="ta-skeleton ta-archives-skeleton" style={{ height: 76 }} />
          ) : error ? (
            <div className="ta-notice ta-notice--danger" role="alert">
              读取存档失败：{error.message}{' '}
              <Button size="small" onClick={reload} data-testid="archives-retry">
                重试
              </Button>
            </div>
          ) : (
            <div className="ta-archives-sections" data-testid="archives-sections">
              <section
                aria-label="命名存档"
                data-testid="archives-named-section"
                className="ta-archives-section"
              >
                <div className="ta-archives-section__head">
                  <span className="ta-archives-section__title">命名存档</span>
                  <span className="ta-archives-count">{named.length}</span>
                </div>
                {named.length === 0 ? (
                  <div className="ta-archives-empty" data-testid="archives-named-empty">
                    还没有命名存档{canWrite ? '。可随时把当前行程存为存档。' : '。'}
                  </div>
                ) : (
                  <ul className="ta-archives-list">
                    {named.map((archive) => renderCard(archive, false))}
                  </ul>
                )}
              </section>
              <section
                aria-label="自动存档"
                data-testid="archives-auto-section"
                className="ta-archives-section ta-archives-section--auto"
              >
                <button
                  type="button"
                  onClick={() => onShowAutoChange(!showAuto)}
                  aria-expanded={showAuto}
                  data-testid="archives-auto-toggle"
                  className="ta-archives-auto__toggle"
                >
                  <span className="ta-archives-section__title">自动存档</span>
                  <span className="ta-archives-count">{auto.length}</span>
                  <span className="ta-archives-auto__caption">
                    自动保留最近 10 份、最长 30 天
                  </span>
                  <span className="ta-archives-auto__action" aria-hidden="true">
                    {showAuto ? '收起' : '展开'}
                  </span>
                </button>
                {showAuto ? (
                  <div className="ta-archives-auto__body">
                    {auto.length === 0 ? (
                      <div className="ta-muted ta-small" data-testid="archives-auto-empty">
                        暂无自动存档。应用草稿、恢复存档或批量导入前会自动留存当前内容。
                      </div>
                    ) : (
                      <ul className="ta-archives-list">
                        {auto.map((archive) => renderCard(archive, true))}
                      </ul>
                    )}
                  </div>
                ) : null}
              </section>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 创建 / 保留为存档弹窗 */}
      <Dialog
        open={dialog !== null}
        onClose={() => (saving ? undefined : resetCreateDialog())}
        fullWidth
        maxWidth="xs"
        className="ta-archive-subdialog"
        data-testid="archive-name-dialog"
      >
        <DialogTitle>{dialog?.kind === 'promote' ? '保留为命名存档' : '将当前行程存为存档'}</DialogTitle>
        <DialogContent className="ta-archive-subdialog__content">
          <p className="ta-muted ta-small" style={{ margin: 0 }}>
            {dialog?.kind === 'promote'
              ? '保留后会转为长期命名存档，不会随自动存档清理。'
              : '存档是只读副本，不会改变当前行程。'}
          </p>
          <TextField
            autoFocus
            fullWidth
            label="存档名称"
            value={name}
            onChange={(event) => setName(event.target.value)}
            inputProps={{ 'data-testid': 'archive-name-input', maxLength: 60 }}
            disabled={saving}
          />
          {dialog?.kind === 'create' ? (
            <TextField
              fullWidth
              multiline
              minRows={2}
              label="备注（可选）"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              inputProps={{ 'data-testid': 'archive-note-input', maxLength: 200 }}
              disabled={saving}
            />
          ) : null}
          {dialogError ? (
            <div className="ta-notice ta-notice--danger" role="alert" data-testid="archive-name-error">
              {dialogError}
            </div>
          ) : null}
        </DialogContent>
        <DialogActions className="ta-archive-subdialog__actions">
          <Button onClick={resetCreateDialog} disabled={saving} data-testid="archive-name-cancel">
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void (dialog?.kind === 'promote' ? handlePromote() : handleCreate())}
            disabled={saving || !name.trim()}
            data-testid="archive-name-confirm"
          >
            {saving ? '保存中…' : dialog?.kind === 'promote' ? '保留为存档' : '保存存档'}
          </Button>
        </DialogActions>
      </Dialog>

      {/* 恢复确认 */}
      <Dialog open={restoreTarget !== null} onClose={() => setRestoreTarget(null)} fullWidth maxWidth="xs" className="ta-archive-subdialog" data-testid="archive-restore-dialog">
        <DialogTitle>恢复为当前行程？</DialogTitle>
        <DialogContent>
          {restoreTarget ? <ArchiveRestoreDescription archive={restoreTarget} /> : null}
        </DialogContent>
        <DialogActions className="ta-archive-subdialog__actions">
          <Button onClick={() => setRestoreTarget(null)} data-testid="archive-restore-cancel">
            取消
          </Button>
          <Button variant="contained" onClick={() => void handleRestore()} data-testid="archive-restore-confirm">
            恢复为当前
          </Button>
        </DialogActions>
      </Dialog>

      {/* 删除确认 */}
      <Dialog open={deleteTarget !== null} onClose={() => setDeleteTarget(null)} fullWidth maxWidth="xs" className="ta-archive-subdialog" data-testid="archive-delete-dialog">
        <DialogTitle>删除存档？</DialogTitle>
        <DialogContent>
          {deleteTarget ? (
            <div style={{ overflowWrap: 'anywhere' }}>
              <p style={{ margin: 0 }}>将删除存档「{archiveLabel(deleteTarget)}」。</p>
              <div className="ta-muted ta-small"><ArchiveMetadata archive={deleteTarget} /></div>
              <p style={{ marginBottom: 0 }}>删除后无法恢复。当前行程不受影响。</p>
            </div>
          ) : null}
        </DialogContent>
        <DialogActions className="ta-archive-subdialog__actions">
          <Button onClick={() => setDeleteTarget(null)} data-testid="archive-delete-cancel">
            取消
          </Button>
          <Button color="error" variant="contained" onClick={() => void handleDelete()} data-testid="archive-delete-confirm">
            删除存档
          </Button>
        </DialogActions>
      </Dialog>

    </>
  );
}

export default ArchivesPanel;
