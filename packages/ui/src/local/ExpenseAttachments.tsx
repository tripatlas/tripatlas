import { useCallback, useEffect, useState } from 'react';
import { MAX_ATTACHMENT_BYTES, type AttachmentMeta, type PlatformAdapter, type WorkspaceApp } from '@tripatlas/core';

import { useConfirm } from './ConfirmDialog.js';
import { errorMessage } from './uiHelpers.js';

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

/** 账单收据/附件：文件存应用私有目录，数据库只留元数据，备份时一并内嵌。 */
export function ExpenseAttachments({
  app,
  planId,
  expenseId,
  platform,
  readOnly = false,
}: {
  app: WorkspaceApp;
  planId: string;
  expenseId: string;
  platform?: PlatformAdapter;
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AttachmentMeta[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const load = useCallback(async () => {
    try {
      setItems(await app.attachments.listByExpense(planId, expenseId));
      setLoaded(true);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [app, planId, expenseId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  async function pickAndAttach() {
    if (!platform?.pickFile) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const file = await platform.pickFile({ maxBytes: MAX_ATTACHMENT_BYTES });
      if (!file) return;
      const meta = await app.attachments.add({
        planId,
        expenseId,
        fileName: file.name,
        mimeType: file.mimeType,
        bytes: file.bytes,
      });
      setNotice(`已添加附件「${meta.fileName}」，保存在应用私有目录`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeAttachment(meta: AttachmentMeta) {
    const ok = await confirm({
      message: `确定删除附件「${meta.fileName}」？删除后不可恢复。`,
      confirmLabel: '删除附件',
      danger: true,
    });
    if (!ok) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await app.attachments.remove(meta.id);
      setNotice(`已删除附件「${meta.fileName}」`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ta-attachments">
      <button
        type="button"
        className="ta-link-button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? '收起附件' : `附件${loaded ? `（${items.length}）` : ''}`}
      </button>
      {open && (
        <div className="ta-attachment-panel">
          {error && <p role="alert" className="ta-error">{error}</p>}
          {notice && <p className="ta-notice">{notice}</p>}
          {!readOnly && (
            platform?.pickFile ? (
              <div className="ta-actions">
                <button type="button" disabled={busy} onClick={() => void pickAndAttach()}>
                  {busy ? '处理中…' : '＋ 添加附件（收据/凭证）'}
                </button>
                <span className="ta-muted ta-small">单个文件不超过 5 MB，仅保存在本机应用私有目录</span>
              </div>
            ) : (
              <p className="ta-muted ta-small">当前平台未提供文件选择能力，无法添加附件。</p>
            )
          )}
          {items.length === 0 ? (
            <p className="ta-muted ta-small">暂无附件</p>
          ) : (
            <ul className="ta-attachment-list">
              {items.map((item) => (
                <li key={item.id}>
                  <span>
                    {item.fileName}
                    <span className="ta-muted ta-small"> · {formatBytes(item.byteSize)} · {item.mimeType}</span>
                  </span>
                  {!readOnly && (
                    <button type="button" disabled={busy} onClick={() => void removeAttachment(item)}>删除</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {dialog}
    </div>
  );
}
