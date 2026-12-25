/**
 * 账单票据管理对话框：查看已上传票据、上传新票据（每笔最多 3 张，每张 ≤ 5MB）。
 *
 * 票据文件必须带登录凭证下载，因此不直接使用裸 `<img src>` 指向接口地址。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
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
  onClose: () => void;
  onUploaded: () => void | Promise<void>;
}

/** 票据管理对话框。 */
export function ReceiptDialog({
  open,
  planId,
  expense,
  canUpload,
  onClose,
  onUploaded,
}: ReceiptDialogProps): JSX.Element {
  const services = useOnlineServices();
  const [receiptIds, setReceiptIds] = useState<string[]>([]);
  const [uploaded, setUploaded] = useState<Receipt[]>([]);
  const [selected, setSelected] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ url: string; mime: string; id: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const previewRef = useRef<string | null>(null);

  const remainingSlots = Math.max(0, MAX_FILES_PER_EXPENSE - receiptIds.length);

  const expenseId = expense?.id ?? null;
  useEffect(() => {
    if (!open || !expense) return;
    setReceiptIds(expense.receipts ?? []);
    setUploaded([]);
    setSelected([]);
    setError(null);
    setPreview(null);
    // 只在打开对话框或切换账单时重置，上传后刷新列表不应清空已上传信息。
  }, [open, expenseId]);

  useEffect(
    () => () => {
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    },
    [],
  );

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
    try {
      const files = await pickHostFiles({
        accept: 'image/jpeg,image/png,image/webp,image/heic,application/pdf',
        multiple: true,
        maxBytes: MAX_FILE_BYTES,
      });
      pickFiles(files);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '选择文件失败');
    }
  };

  const submitUpload = async (): Promise<void> => {
    if (!expense || selected.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const created = await services.expenses.uploadReceipt(planId, expense.id, selected);
      setUploaded((current) => [...current, ...created]);
      setReceiptIds((current) => [...current, ...created.map((item) => item.id)]);
      setSelected([]);
      await onUploaded();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '票据上传失败');
    } finally {
      setUploading(false);
    }
  };

  const fetchBlob = async (receiptId: string): Promise<{ blob: Blob; mime: string }> => {
    const blob = await services.expenses.downloadReceipt(receiptId, planId);
    const mime = blob.type || uploadedById.get(receiptId)?.mime || '';
    return { blob, mime };
  };

  const removeReceipt = async (receiptId: string): Promise<void> => {
    if (!expense) return;
    setDeletingId(receiptId);
    setError(null);
    try {
      await services.expenses.deleteReceipt(planId, expense.id, receiptId);
      setReceiptIds((prev) => prev.filter((item) => item !== receiptId));
      if (preview?.id === receiptId) {
        if (previewRef.current) URL.revokeObjectURL(previewRef.current);
        previewRef.current = null;
        setPreview(null);
      }
      await onUploaded();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '票据删除失败');
    } finally {
      setDeletingId(null);
    }
  };

  const openPreview = async (receiptId: string): Promise<void> => {
    setLoadingId(receiptId);
    setError(null);
    try {
      const { blob, mime } = await fetchBlob(receiptId);
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
      const url = URL.createObjectURL(blob);
      previewRef.current = url;
      setPreview({ url, mime, id: receiptId });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '票据加载失败');
    } finally {
      setLoadingId(null);
    }
  };

  const download = async (receiptId: string): Promise<void> => {
    setLoadingId(receiptId);
    setError(null);
    try {
      const { blob, mime } = await fetchBlob(receiptId);
      const extension = mime.split('/')[1]?.replace('jpeg', 'jpg').replace('+xml', '') ?? 'bin';
      await downloadBlob(`receipt-${receiptId}.${extension}`, blob);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '票据下载失败');
    } finally {
      setLoadingId(null);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>账单票据</DialogTitle>
      <DialogContent>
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
                <li
                  key={id}
                  data-testid={`receipt-item-${id}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    border: '1px solid var(--line)',
                    borderRadius: 8,
                    padding: '8px 10px',
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13 }}>票据 {index + 1}</div>
                    <div className="ta-small ta-muted">
                      {meta?.mime ?? '已上传'}
                      {meta?.size_bytes ? ` · ${Math.max(1, Math.round(meta.size_bytes / 1024))} KB` : ''}
                    </div>
                  </div>
                  <Button
                    size="small"
                    disabled={loadingId === id}
                    onClick={() => void openPreview(id)}
                    data-testid={`receipt-preview-${id}`}
                  >
                    查看
                  </Button>
                  <Button
                    size="small"
                    disabled={loadingId === id}
                    onClick={() => void download(id)}
                    data-testid={`receipt-download-${id}`}
                  >
                    下载
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    disabled={loadingId === id || deletingId === id}
                    onClick={() => void removeReceipt(id)}
                    data-testid={`receipt-delete-${id}`}
                  >
                    删除
                  </Button>
                </li>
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
            <Button variant="outlined" size="small" onClick={() => void chooseFiles()} data-testid="receipt-file-pick">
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
      <DialogActions>
        <Button onClick={onClose}>关闭</Button>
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
