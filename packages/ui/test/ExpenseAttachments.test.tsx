// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentMeta, PlatformAdapter, WorkspaceApp } from '@tripatlas/core';

import { ExpenseAttachments } from '../src/local/ExpenseAttachments.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(platform?: PlatformAdapter) {
  const items: AttachmentMeta[] = [];
  const added: Array<{ fileName: string; byteSize: number }> = [];
  const app = {
    attachments: {
      async listByExpense() {
        return [...items];
      },
      async add(input: { fileName: string; bytes: Uint8Array; mimeType?: string }) {
        const meta: AttachmentMeta = {
          id: `att-${items.length + 1}`,
          planId: 'p1',
          expenseId: 'e1',
          fileName: input.fileName,
          mimeType: input.mimeType ?? 'application/octet-stream',
          byteSize: input.bytes.byteLength,
          createdAt: '2026-05-01T00:00:00.000Z',
        };
        items.push(meta);
        added.push({ fileName: input.fileName, byteSize: meta.byteSize });
        return meta;
      },
      async remove(id: string) {
        const index = items.findIndex((item) => item.id === id);
        if (index >= 0) items.splice(index, 1);
      },
    },
  } as unknown as WorkspaceApp;
  render(
    <ExpenseAttachments
      app={app}
      planId="p1"
      expenseId="e1"
      {...(platform ? { platform } : {})}
    />,
  );
  return { added };
}

describe('ExpenseAttachments', () => {
  it('picks a receipt file through the platform adapter, lists and removes it', async () => {
    const bytes = new TextEncoder().encode('receipt-bytes');
    const pickFile = vi.fn(async () => ({ name: 'receipt.png', mimeType: 'image/png', bytes }));
    const platform: PlatformAdapter = {
      async isOnline() { return true; },
      async saveTextFile() { return { uri: '' }; },
      async shareText() {},
      pickFile,
    };
    const { added } = setup(platform);
    fireEvent.click(screen.getByRole('button', { name: '附件' }));
    await waitFor(() => expect(screen.getByText('暂无附件')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /添加附件/ }));
    await waitFor(() => expect(screen.getByText(/已添加附件「receipt\.png」/)).toBeTruthy());
    expect(added).toEqual([{ fileName: 'receipt.png', byteSize: bytes.byteLength }]);
    expect(screen.getAllByText(/receipt\.png/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/13 B/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('receipt.png');
    fireEvent.click(screen.getByTestId('local-confirm-accept'));
    await waitFor(() => expect(screen.getByText('暂无附件')).toBeTruthy());
    expect(added).toHaveLength(1);
  });

  it('does not add anything when the user cancels the system picker or no picker exists', async () => {
    const pickFile = vi.fn(async () => null);
    setup({
      async isOnline() { return true; },
      async saveTextFile() { return { uri: '' }; },
      async shareText() {},
      pickFile,
    });
    fireEvent.click(screen.getByRole('button', { name: '附件' }));
    await waitFor(() => expect(screen.getByText('暂无附件')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /添加附件/ }));
    await waitFor(() => expect(pickFile).toHaveBeenCalledTimes(1));
    expect(screen.getByText('暂无附件')).toBeTruthy();

    cleanup();
    setup();
    fireEvent.click(screen.getByRole('button', { name: '附件' }));
    await waitFor(() => expect(screen.getByText(/当前平台未提供文件选择能力/)).toBeTruthy());
  });
});
