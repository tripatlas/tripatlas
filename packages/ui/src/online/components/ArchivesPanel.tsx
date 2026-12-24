/**
 * 存档面板：命名存档与自动存档。
 * ---------------------------------------------------------------
 * 用户只看到「存档」：命名存档长期保留；自动存档折叠为一组，只保留最近若干份。
 * 存档是只读快照，不改变当前行程；恢复前会先自动存档当前内容。
 */
import { useMemo, useRef, useState } from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import TextField from '@mui/material/TextField';
import { useOnlineServices } from '../services.js';
import type { Permissions } from '../hooks/usePermissions.js';
import { useAsyncData } from '../hooks/useAsyncData.js';
import { useIsNarrowViewport } from '../hooks/useIsNarrowViewport.js';
import { TripSurface } from './TripSurface.js';
import { Icon } from './Icon.js';
import type { ItineraryVersionDetail, ItineraryVersionSummary } from '../types/domain.js';

export interface ArchivesPanelProps {
  planId: string;
  planTitle: string;
  open: boolean;
  onClose: () => void;
  permissions: Permissions;
  /** 恢复存档后通知外层刷新当前行程与页头。 */
  onChanged: () => void;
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
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultArchiveName(planTitle: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${planTitle || '行程'} · ${now.getMonth() + 1}月${now.getDate()}日 ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function archiveLabel(archive: ItineraryVersionSummary): string {
  const name = archive.archive_name?.trim();
  if (name) return name;
  if (archive.archive_trigger) return TRIGGER_LABELS[archive.archive_trigger] ?? '自动存档';
  return '存档';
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
}: ArchivesPanelProps): JSX.Element {
  const services = useOnlineServices();
  const narrow = useIsNarrowViewport();
  const canWrite = permissions.can('itinerary:write');
  const { data, loading, error, reload } = useAsyncData<ItineraryVersionSummary[]>(
    () => services.itinerary.listArchives(planId),
    [planId, services],
    open,
  );
  const [showAuto, setShowAuto] = useState(false);
  const [notice, setNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<CreateDialogState | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<{ archive: ItineraryVersionSummary; detail: ItineraryVersionDetail } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<ItineraryVersionSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ItineraryVersionSummary | null>(null);
  const undoRef = useRef<{ autoArchiveId: string; label: string } | null>(null);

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

  const openPreview = async (archive: ItineraryVersionSummary): Promise<void> => {
    setActionError('');
    setPreviewLoading(true);
    setBusyId(archive.id);
    try {
      const detail = await services.itinerary.getVersionDetail(planId, archive.id);
      setPreview({ archive, detail });
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '读取存档失败，请重试');
    } finally {
      setPreviewLoading(false);
      setBusyId(null);
    }
  };

  const handleRestore = async (): Promise<void> => {
    if (!restoreTarget) return;
    const target = restoreTarget;
    setRestoreTarget(null);
    setBusyId(target.id);
    setActionError('');
    try {
      const result = await services.itinerary.restoreArchive(planId, target.id);
      undoRef.current = result.auto_archive_id
        ? { autoArchiveId: result.auto_archive_id, label: archiveLabel(target) }
        : null;
      setNotice(
        result.auto_archive_id
          ? `已恢复为存档「${archiveLabel(target)}」· 恢复前的当前行程已自动存档`
          : `当前行程与该存档一致，无需恢复`,
      );
      setPreview(null);
      onChanged();
      reload();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '恢复存档失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  const handleUndoRestore = async (): Promise<void> => {
    const pending = undoRef.current;
    if (!pending) return;
    setBusyId(pending.autoArchiveId);
    setActionError('');
    try {
      const result = await services.itinerary.restoreArchive(planId, pending.autoArchiveId);
      undoRef.current = result.auto_archive_id
        ? { autoArchiveId: result.auto_archive_id, label: '恢复前' }
        : null;
      setNotice('已撤销恢复，回到操作前的当前行程');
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
      if (preview?.archive.id === target.id) setPreview(null);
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
    const createdLabel = formatTime(archive.created_at);
    return (
      <li
        key={archive.id}
        className="ta-archive-card"
        data-testid={`archive-item-${archive.id}`}
        style={{
          listStyle: 'none',
          border: '1px solid color-mix(in srgb, currentColor 14%, transparent)',
          borderRadius: 10,
          padding: '10px 12px',
          display: 'flex',
          flexDirection: narrow ? 'column' : 'row',
          gap: narrow ? 8 : 12,
          alignItems: narrow ? 'stretch' : 'center',
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{archiveLabel(archive)}</div>
          <div className="ta-muted ta-small" style={{ marginTop: 2 }}>
            {createdLabel}
            {isAuto ? ' · 自动保存' : archive.note?.trim() ? ` · ${archive.note.trim()}` : ''}
          </div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <Button
            size="small"
            variant="text"
            disabled={busyId === archive.id || previewLoading}
            onClick={() => void openPreview(archive)}
            data-testid={`archive-view-${archive.id}`}
          >
            查看
          </Button>
          {canWrite ? (
            <Button
              size="small"
              variant="text"
              disabled={busyId === archive.id}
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
        onClose={onClose}
        fullScreen={narrow}
        fullWidth
        maxWidth="sm"
        data-testid="archives-panel"
        aria-labelledby="archives-panel-title"
      >
        <DialogTitle id="archives-panel-title" sx={{ pb: 1 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Icon name="history" size={20} />
            <span style={{ flex: 1 }}>存档</span>
            {canWrite ? (
              <Button
                size="small"
                variant="contained"
                onClick={openCreate}
                data-testid="archive-create-open"
              >
                将当前行程存为存档
              </Button>
            ) : null}
          </span>
        </DialogTitle>
        <DialogContent dividers sx={{ '& > * + *': { marginTop: '12px' } }}>
          <p className="ta-muted ta-small" style={{ margin: 0 }}>
            存档是当前行程的只读快照，不会改变正在编辑的行程。恢复存档前，当前内容会先自动存档。
          </p>
          {notice ? (
            <div className="ta-notice" role="status" data-testid="archives-notice" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ flex: 1, minWidth: 180 }}>{notice}</span>
              {undoRef.current ? (
                <Button
                  size="small"
                  variant="text"
                  disabled={busyId === undoRef.current.autoArchiveId}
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
            <div className="ta-skeleton" style={{ height: 64 }} />
          ) : error ? (
            <div className="ta-notice ta-notice--danger" role="alert">
              读取存档失败：{error.message}{' '}
              <Button size="small" onClick={reload} data-testid="archives-retry">
                重试
              </Button>
            </div>
          ) : (
            <div
              data-testid="archives-sections"
              style={{ display: 'grid', gap: 16, alignContent: 'start', flex: '0 0 auto' }}
            >
              <section aria-label="命名存档" data-testid="archives-named-section" style={{ flex: '0 0 auto' }}>
                <div style={{ fontWeight: 600, marginBottom: 6 }}>
                  命名存档 <span className="ta-muted ta-small">{named.length}</span>
                </div>
                {named.length === 0 ? (
                  <div className="ta-muted ta-small" data-testid="archives-named-empty">
                    还没有命名存档{canWrite ? '。可随时把当前行程存为存档。' : '。'}
                  </div>
                ) : (
                  <ul style={{ margin: 0, padding: 0, display: 'grid', gap: 8 }}>
                    {named.map((archive) => renderCard(archive, false))}
                  </ul>
                )}
              </section>
              <section aria-label="自动存档" data-testid="archives-auto-section" style={{ flex: '0 0 auto' }}>
                <button
                  type="button"
                  onClick={() => setShowAuto((prev) => !prev)}
                  aria-expanded={showAuto}
                  data-testid="archives-auto-toggle"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    width: '100%',
                    padding: '8px 0',
                    background: 'transparent',
                    border: 'none',
                    color: 'inherit',
                    cursor: 'pointer',
                    textAlign: 'left',
                    font: 'inherit',
                  }}
                >
                  <span style={{ fontWeight: 600 }}>自动存档</span>
                  <span className="ta-muted ta-small">{auto.length}</span>
                  <span className="ta-muted ta-small" style={{ flex: 1 }}>
                    （自动保留最近 10 份、最长 30 天）
                  </span>
                  <span aria-hidden="true">{showAuto ? '收起' : '展开'}</span>
                </button>
                {showAuto ? (
                  auto.length === 0 ? (
                    <div className="ta-muted ta-small" data-testid="archives-auto-empty">
                      暂无自动存档。应用草稿、恢复存档或批量导入前会自动留存当前内容。
                    </div>
                  ) : (
                    <ul style={{ margin: 0, padding: 0, display: 'grid', gap: 8 }}>
                      {auto.map((archive) => renderCard(archive, true))}
                    </ul>
                  )
                ) : null}
              </section>
            </div>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} data-testid="archives-close">
            关闭
          </Button>
        </DialogActions>
      </Dialog>

      {/* 创建 / 保留为存档弹窗 */}
      <Dialog
        open={dialog !== null}
        onClose={() => (saving ? undefined : resetCreateDialog())}
        fullWidth
        maxWidth="xs"
        data-testid="archive-name-dialog"
      >
        <DialogTitle>{dialog?.kind === 'promote' ? '保留为命名存档' : '将当前行程存为存档'}</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: '12px', pt: 1 }}>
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
        <DialogActions>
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
      <Dialog open={restoreTarget !== null} onClose={() => setRestoreTarget(null)} fullWidth maxWidth="xs" data-testid="archive-restore-dialog">
        <DialogTitle>恢复为当前行程？</DialogTitle>
        <DialogContent>
          <p style={{ margin: 0 }}>
            将用存档「{restoreTarget ? archiveLabel(restoreTarget) : ''}」替换当前行程。
          </p>
          <p className="ta-muted ta-small" style={{ marginBottom: 0 }}>
            当前行程会先自动存档，恢复后可在「存档 → 自动存档」中找回，也可立即撤销。
          </p>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRestoreTarget(null)} data-testid="archive-restore-cancel">
            取消
          </Button>
          <Button variant="contained" onClick={() => void handleRestore()} data-testid="archive-restore-confirm">
            恢复为当前
          </Button>
        </DialogActions>
      </Dialog>

      {/* 删除确认 */}
      <Dialog open={deleteTarget !== null} onClose={() => setDeleteTarget(null)} fullWidth maxWidth="xs" data-testid="archive-delete-dialog">
        <DialogTitle>删除存档？</DialogTitle>
        <DialogContent>
          <p style={{ margin: 0 }}>
            删除后无法恢复：「{deleteTarget ? archiveLabel(deleteTarget) : ''}」。当前行程不受影响。
          </p>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteTarget(null)} data-testid="archive-delete-cancel">
            取消
          </Button>
          <Button color="error" variant="contained" onClick={() => void handleDelete()} data-testid="archive-delete-confirm">
            删除存档
          </Button>
        </DialogActions>
      </Dialog>

      {/* 存档只读预览 */}
      <Dialog
        open={preview !== null}
        onClose={() => setPreview(null)}
        fullScreen={narrow}
        fullWidth
        maxWidth="lg"
        data-testid="archive-preview-dialog"
      >
        <DialogTitle sx={{ pb: 1 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
              {preview ? archiveLabel(preview.archive) : '存档'}
            </span>
          </span>
          <span className="ta-muted ta-small" style={{ display: 'block', fontWeight: 400, marginTop: 2 }}>
            {preview ? `${formatTime(preview.archive.created_at)} · 只读预览，不影响当前行程` : ''}
          </span>
        </DialogTitle>
        <DialogContent dividers sx={{ p: narrow ? 1 : 2 }}>
          {preview ? (
            <>
              {preview.archive.note?.trim() ? (
                <p className="ta-small" style={{ marginTop: 0 }}>{preview.archive.note.trim()}</p>
              ) : null}
              <div style={{ height: narrow ? '68vh' : '62vh', minHeight: 320, overflow: 'auto' }}>
                <TripSurface
                  data={preview.detail.data}
                  height="100%"
                  layout="embedded"
                  showMapArea={false}
                  readOnlyCoords
                />
              </div>
            </>
          ) : null}
        </DialogContent>
        <DialogActions>
          {canWrite && preview ? (
            <Button
              variant="contained"
              onClick={() => setRestoreTarget(preview.archive)}
              data-testid="archive-preview-restore"
            >
              恢复为当前
            </Button>
          ) : null}
          <Button onClick={() => setPreview(null)} data-testid="archive-preview-close">
            关闭
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

export default ArchivesPanel;
