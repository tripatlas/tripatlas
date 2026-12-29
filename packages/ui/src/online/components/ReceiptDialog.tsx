/**
 * 账单票据管理对话框：查看已上传票据、上传新票据（每笔最多 3 张，每张 ≤ 5MB）。
 *
 * 票据文件必须带登录凭证下载，因此不直接使用裸 `<img src>` 指向接口地址。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import { BackDialog as Dialog } from './BackOverlays.js';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import type { Expense } from '@tripatlas/core/types';
import type { Receipt } from '../types/expenses.js';
import { useOnlineServices } from '../services.js';
import { downloadBlob } from '../lib/clipboard.js';
import { pickHostFiles } from '../host.js';

const MAX_FILES_PER_EXPENSE = 3;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']);

/** 票据对话框属性。 */
export interface ReceiptDialogProps {
  open: boolean;
  planId: string;
  expense: Expense | null;
  canUpload: boolean;
  canDelete?: boolean;
  onClose: () => void;
  onUploaded: () => void | Promise<void>;
}

/** 票据管理对话框。 */
export function ReceiptDialog({
  open,
  planId,
  expense,
  canUpload,
  canDelete = false,
  onClose,
  onUploaded,
}: ReceiptDialogProps): JSX.Element | null {
  const services = useOnlineServices();
  const [receiptIds, setReceiptIds] = useState<string[]>([]);
  const [uploaded, setUploaded] = useState<Receipt[]>([]);
  const [selected, setSelected] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ url: string; mime: string; id: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<object | null>(null);
  const previewRef = useRef<string | null>(null);
  const blobRequestRef = useRef<{ seq: number; controller: AbortController } | null>(null);
  const blobSeqRef = useRef(0);

  const remainingSlots = Math.max(0, MAX_FILES_PER_EXPENSE - receiptIds.length);

  /** 中止在途的预览/下载请求并递增序号，使旧响应一律失效。 */
  const abortBlobRequest = useCallback((): void => {
    blobSeqRef.current += 1;
    blobRequestRef.current?.controller.abort();
    blobRequestRef.current = null;
  }, []);

  /** 回收当前预览的 object URL。 */
  const releasePreviewUrl = useCallback((): void => {
    if (previewRef.current) {
      URL.revokeObjectURL(previewRef.current);
      previewRef.current = null;
    }
  }, []);

  /** 发起新的预览/下载请求：取消上一个请求并领取递增序号。 */
  const beginBlobRequest = useCallback((): { seq: number; signal: AbortSignal } => {
    blobSeqRef.current += 1;
    blobRequestRef.current?.controller.abort();
    const controller = new AbortController();
    const seq = blobSeqRef.current;
    blobRequestRef.current = { seq, controller };
    return { seq, signal: controller.signal };
  }, []);

  const expenseId = expense?.id ?? null;
  useLayoutEffect(() => {
    if (!open || !expense) return;
    sessionRef.current = {};
    setReceiptIds(expense.receipts ?? []);
    setUploaded([]);
    setSelected([]);
    setUploading(false);
    setLoadingId(null);
    setDeletingId(null);
    setError(null);
    setPreview(null);
    // 同一会话内刷新账单列表不重置对话框。关闭或换账单后，旧请求不得写入新会话。
    return () => {
      sessionRef.current = null;
      abortBlobRequest();
      releasePreviewUrl();
    };
  }, [open, planId, expenseId, abortBlobRequest, releasePreviewUrl]);

  const uploadedById = useMemo(() => new Map(uploaded.map((item) => [item.id, item])), [uploaded]);

  const pickFiles = (files: readonly File[]): void => {
    setError(null);
    const list = [...files];
    if (list.length > remainingSlots) {
      setError(`每笔账单最多 ${MAX_FILES_PER_EXPENSE} 张票据，当前还可上传 ${remainingSlots} 张。`);
      setSelected([]);
      return;
    }
    const invalid = list.find((file) => !ALLOWED_MIME.has(file.type) || file.size > MAX_FILE_BYTES);
    if (invalid) {
      setError(`「${invalid.name}」格式不支持或超过 5MB（支持 JPG/PNG/WebP/HEIC/PDF）。`);
      setSelected([]);
      return;
    }
    setSelected(list);
  };

  const chooseFiles = async (): Promise<void> => {
    const session = sessionRef.current;
    if (!session || !canUpload) return;
    try {
      const files = await pickHostFiles({
        accept: 'image/jpeg,image/png,image/webp,image/heic,application/pdf',
        multiple: true,
        maxBytes: MAX_FILE_BYTES,
      });
      if (sessionRef.current === session) pickFiles(files);
    } catch (cause) {
      if (sessionRef.current === session) {
        setError(cause instanceof Error ? cause.message : '选择文件失败');
      }
    }
  };

  const submitUpload = async (): Promise<void> => {
    const session = sessionRef.current;
    if (!session || !expense || !canUpload || selected.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const created = await services.expenses.uploadReceipt(planId, expense.id, selected);
      if (sessionRef.current === session) {
        setUploaded((current) => [...current, ...created]);
        setReceiptIds((current) => [...current, ...created.map((item) => item.id)]);
        setSelected([]);
      }
      // 写入已提交，即使原对话框已关闭，账单列表仍需刷新。
      await onUploaded();
    } catch (cause) {
      if (sessionRef.current === session) {
        setError(cause instanceof Error ? cause.message : '票据上传失败');
      }
    } finally {
      if (sessionRef.current === session) setUploading(false);
    }
  };

  const fetchBlob = async (
    receiptId: string,
    signal: AbortSignal,
  ): Promise<{ blob: Blob; mime: string }> => {
    const blob = await services.expenses.downloadReceipt(receiptId, planId, { signal });
    const mime = blob.type || uploadedById.get(receiptId)?.mime || '';
    return { blob, mime };
  };

  const removeReceipt = async (receiptId: string): Promise<void> => {
    const session = sessionRef.current;
    if (!session || !expense || !canDelete) return;
    setDeletingId(receiptId);
    setError(null);
    try {
      await services.expenses.deleteReceipt(planId, expense.id, receiptId);
      if (sessionRef.current === session) {
        setReceiptIds((prev) => prev.filter((item) => item !== receiptId));
        if (preview?.id === receiptId) {
          if (loadingId === receiptId) {
            abortBlobRequest();
            setLoadingId(null);
          }
          releasePreviewUrl();
          setPreview(null);
        }
      }
      await onUploaded();
    } catch (cause) {
      if (sessionRef.current === session) {
        setError(cause instanceof Error ? cause.message : '票据删除失败');
      }
    } finally {
      if (sessionRef.current === session) setDeletingId(null);
    }
  };

  const openPreview = async (receiptId: string): Promise<void> => {
    const { seq, signal } = beginBlobRequest();
    setLoadingId(receiptId);
    setError(null);
    try {
      const { blob, mime } = await fetchBlob(receiptId, signal);
      if (blobSeqRef.current !== seq || signal.aborted) return;
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
      const url = URL.createObjectURL(blob);
      previewRef.current = url;
      setPreview({ url, mime, id: receiptId });
    } catch (cause) {
      if (blobSeqRef.current !== seq || signal.aborted) return;
      setError(cause instanceof Error ? cause.message : '票据加载失败');
    } finally {
      if (blobRequestRef.current?.seq === seq) {
        blobRequestRef.current = null;
        setLoadingId(null);
      }
    }
  };

  const download = async (receiptId: string): Promise<void> => {
    const { seq, signal } = beginBlobRequest();
    setLoadingId(receiptId);
    setError(null);
    try {
      const { blob, mime } = await fetchBlob(receiptId, signal);
      if (blobSeqRef.current !== seq || signal.aborted) return;
      const extension = mime.split('/')[1]?.replace('jpeg', 'jpg').replace('+xml', '') ?? 'bin';
      await downloadBlob(`receipt-${receiptId}.${extension}`, blob);
    } catch (cause) {
      if (blobSeqRef.current !== seq || signal.aborted) return;
      setError(cause instanceof Error ? cause.message : '票据下载失败');
    } finally {
      if (blobRequestRef.current?.seq === seq) {
        blobRequestRef.current = null;
        setLoadingId(null);
      }
    }
  };

  /** 主动关闭：立即使会话失效并回收预览，不等待父组件重渲染。 */
  const handleClose = (): void => {
    sessionRef.current = null;
    abortBlobRequest();
    releasePreviewUrl();
    setPreview(null);
    setLoadingId(null);
    onClose();
  };

  if (!open) return null;

  return (
    <Dialog open={open} onClose={handleClose} maxWidth="sm" fullWidth>
      <DialogTitle>账单票据</DialogTitle>
      <DialogContent sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        {expense ? (
          <div className="ta-small ta-muted" style={{ marginBottom: 12 }}>
            {expense.occurred_on} · {expense.category} · {receiptIds.length}/{MAX_FILES_PER_EXPENSE} 张
          </div>
        ) : null}

        {error ? (
          <div
            className="ta-notice ta-notice--danger"
            style={{ marginBottom: 12 }}
            data-testid="receipt-error"
          >
            {error}
          </div>
        ) : null}

        {receiptIds.length === 0 ? (
          <div className="ta-small ta-muted" data-testid="receipt-empty">
            还没有上传票据。
          </div>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px', display: 'grid', gap: 8 }}>
            {receiptIds.map((id, index) => {
              const meta = uploadedById.get(id);
              return (
                <Box
                  component="li"
                  key={id}
                  data-testid={`receipt-item-${id}`}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    minWidth: 0,
                    gap: 1,
                    border: '1px solid var(--line)',
                    borderRadius: '8px',
                    padding: '8px 10px',
                  }}
                >
                  <Box sx={{ flex: '1 1 auto', minWidth: 0 }}>
                    <div style={{ fontSize: 13 }}>票据 {index + 1}</div>
                    <div className="ta-small ta-muted">
                      {meta?.mime ?? '已上传'}
                      {meta?.size_bytes ? ` · ${Math.max(1, Math.round(meta.size_bytes / 1024))} KB` : ''}
                    </div>
                  </Box>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', minWidth: 0, gap: 1 }}>
                    <Button
                      className="ta-touch-target"
                      size="small"
                      disabled={loadingId === id}
                      onClick={() => void openPreview(id)}
                      data-testid={`receipt-preview-${id}`}
                    >
                      查看
                    </Button>
                    <Button
                      className="ta-touch-target"
                      size="small"
                      disabled={loadingId === id}
                      onClick={() => void download(id)}
                      data-testid={`receipt-download-${id}`}
                    >
                      下载
                    </Button>
                    {canDelete && (
                      <Button
                        className="ta-touch-target"
                        size="small"
                        color="error"
                        disabled={loadingId === id || deletingId === id}
                        onClick={() => void removeReceipt(id)}
                        data-testid={`receipt-delete-${id}`}
                      >
                        删除
                      </Button>
                    )}
                  </Box>
                </Box>
              );
            })}
          </ul>
        )}

        {preview ? (
          <div style={{ marginBottom: 12 }} data-testid="receipt-preview">
            {preview.mime.startsWith('image/') ? (
              <img
                src={preview.url}
                alt={`票据 ${preview.id}`}
                style={{ maxWidth: '100%', maxHeight: 320, borderRadius: 8, display: 'block' }}
              />
            ) : preview.mime === 'application/pdf' ? (
              <iframe
                title={`票据 ${preview.id}`}
                src={preview.url}
                style={{ width: '100%', height: 320, border: '1px solid var(--line)', borderRadius: 8 }}
              />
            ) : (
              <div className="ta-small ta-muted">该文件类型不支持预览，请下载后查看。</div>
            )}
          </div>
        ) : null}

        {canUpload && remainingSlots > 0 ? (
          <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
            <div className="ta-small" style={{ marginBottom: 6 }}>
              选择票据文件（还可上传 {remainingSlots} 张，单张不超过 5MB）
            </div>
            <Button className="ta-touch-target" variant="outlined" size="small" onClick={() => void chooseFiles()} data-testid="receipt-file-pick">
              选择票据文件…
            </Button>
            {selected.length > 0 ? (
              <div className="ta-small ta-muted" style={{ marginTop: 6 }}>
                已选择：{selected.map((file) => file.name).join('、')}
              </div>
            ) : null}
          </div>
        ) : null}
        {canUpload && remainingSlots === 0 ? (
          <div className="ta-small ta-muted">该账单票据数量已达上限。</div>
        ) : null}
      </DialogContent>
      <DialogActions disableSpacing sx={{ flexWrap: 'wrap', gap: 1 }}>
        <Button onClick={handleClose}>关闭</Button>
        {canUpload && remainingSlots > 0 ? (
          <Button
            variant="contained"
            disabled={uploading || selected.length === 0}
            onClick={() => void submitUpload()}
            data-testid="receipt-upload-submit"
          >
            {uploading ? '上传中…' : '上传票据'}
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  );
}

export default ReceiptDialog;
