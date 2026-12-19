// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SyncBindPreviewView, SyncPort } from '@tripatlas/core';
import { SyncPanel } from '../src/online/index.js';

function makePreview(hash: string): SyncBindPreviewView {
  return {
    bindingSessionId: `session-${hash}`,
    previewToken: `token-${hash}`,
    previewHash: hash,
    manifestHash: `manifest-${hash}`,
    localPlanCount: 1,
    stats: {
      localPlans: 1,
      remoteOnlyPlans: 0,
      localOnlyPlans: 1,
      sameIdPlans: 0,
      baselineOps: 3,
      equalRegisters: 0,
      localOnlyRegisters: 3,
      concurrentRegisters: 0,
    },
    conflictsIntroduced: 0,
    quota: { maxStorageBytes: 1024 * 1024, maxBlobs: 100 },
    estimatedUploadBytes: 2048,
    stagedBlobCount: 0,
    expiresAt: '2026-12-19T12:00:00.000Z',
    confirmation: {
      title: '绑定确认',
      points: ['整个本地空间将上传给新账号'],
    },
  };
}

function makeSync() {
  const beginBind = vi.fn<() => Promise<SyncBindPreviewView>>();
  const confirmBind = vi.fn();
  const sync = {
    readConnection: vi.fn(async () => ({
      phase: 'connected_signed_in',
      serverUrl: 'https://sync.example.com',
      instanceId: 'inst',
      protocolVersion: 1,
      mergeRulesVersion: 1,
      minClientVersion: '0.1.0',
      clientCompatible: true,
      account: { id: 'u1', email: 'owner@example.com', displayName: 'Owner' },
      deviceCredential: { credentialId: 'dev-1', label: '我的手机' },
      requiresRelogin: false,
      failure: null,
    })),
    readStatus: vi.fn(async () => ({
      binding: 'unbound',
      libraryId: null,
      epoch: null,
      cursorLibrarySeq: 0,
      runtime: null,
      pendingCount: 3,
      quarantinedCount: 0,
      openConflictCount: 0,
      maintenance: { active: false, reason: null },
      readOnly: false,
      canSync: true,
      failure: null,
    })),
    listConflicts: vi.fn(async () => []),
    listDevices: vi.fn(async () => []),
    subscribe: vi.fn(() => () => undefined),
    beginBind,
    confirmBind,
    syncNow: vi.fn(async () => ({
      outcome: 'pushed' as const,
      pushedOps: 3,
      acceptedAcks: 3,
      pulledOps: 0,
      cursorLibrarySeq: 4,
      changedPlanIds: [],
      failure: null,
    })),
    cancelBind: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    revokeDevice: vi.fn(async () => undefined),
    unbind: vi.fn(async () => ({ note: null })),
    removeLocalCopy: vi.fn(async () => undefined),
  };
  return { sync: sync as unknown as SyncPort, beginBind, confirmBind };
}

describe('SyncPanel 绑定预览过期', () => {
  it('确认时遇到 PREVIEW_STALE 会重新预览并要求再次确认，不静默重试确认', async () => {
    const { sync, beginBind, confirmBind } = makeSync();
    beginBind.mockResolvedValueOnce(makePreview('hash-1')).mockResolvedValueOnce(makePreview('hash-2'));
    confirmBind.mockRejectedValueOnce(
      Object.assign(new Error('绑定预览已过期，请重新开启绑定会话。'), { code: 'PREVIEW_STALE' }),
    );

    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('sync-bind-begin'));
    const alert = await screen.findByTestId('sync-bind-preview');
    expect(alert.getAttribute('data-preview-hash')).toBe('hash-1');

    fireEvent.click(screen.getByTestId('sync-bind-confirm'));

    await waitFor(() => expect(beginBind).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId('sync-bind-preview').getAttribute('data-preview-hash')).toBe('hash-2'),
    );
    expect(confirmBind).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sync-error').textContent).toContain('绑定预览已过期');
    expect(screen.getByTestId('sync-notice').textContent).toContain('绑定预览已更新');
    expect(screen.getByTestId('sync-bind-confirm')).toBeTruthy();
  });
});
