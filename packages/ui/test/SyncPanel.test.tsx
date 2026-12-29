// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    connect: vi.fn(async (serverUrl: string) => ({
      phase: 'connected_signed_out',
      serverUrl,
      instanceId: 'inst',
      protocolVersion: 1,
      mergeRulesVersion: 1,
      minClientVersion: '0.1.0',
      clientCompatible: true,
      account: null,
      deviceCredential: null,
      requiresRelogin: false,
      failure: null,
    })),
    disconnect: vi.fn(async () => ({
      phase: 'disconnected',
      serverUrl: null,
      instanceId: null,
      protocolVersion: null,
      mergeRulesVersion: null,
      minClientVersion: null,
      clientCompatible: false,
      account: null,
      deviceCredential: null,
      requiresRelogin: false,
      failure: null,
    })),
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

describe('SyncPanel 初始状态读取', () => {
  afterEach(cleanup);

  it.each(['readConnection', 'readStatus'] as const)('%s 失败后保留未知状态，重试成功后清除错误', async (read) => {
    const { sync } = makeSync();
    vi.mocked(sync[read]).mockRejectedValueOnce(new Error('同步状态暂时无法读取'));

    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );

    expect((await screen.findByRole('alert')).textContent).toContain('同步状态暂时无法读取');
    expect(screen.queryByText('正在读取同步状态…')).toBeNull();
    expect(screen.queryByText(/绑定状态：/)).toBeNull();
    expect(screen.queryByTestId('sync-bind-begin')).toBeNull();
    expect(sync[read]).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    expect(await screen.findByText(/绑定状态：未绑定/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: '重试读取' })).toBeNull();
    expect(sync.readConnection).toHaveBeenCalledTimes(2);
    expect(sync.readStatus).toHaveBeenCalledTimes(2);
  });
});

describe('SyncPanel 绑定预览过期', () => {
  afterEach(() => cleanup());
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

  it('手动同步返回清理提示时在面板展示，并继续刷新状态', async () => {
    const { sync } = makeSync();
    vi.mocked(sync.readStatus).mockResolvedValue({
      binding: 'bound',
      libraryId: 'lib-1',
      epoch: 1,
      cursorLibrarySeq: 4,
      runtime: null,
      pendingCount: 0,
      quarantinedCount: 0,
      openConflictCount: 0,
      maintenance: { active: false, reason: null },
      readOnly: false,
      canSync: true,
      failure: null,
    });
    const syncNow = vi.mocked(sync.syncNow);
    syncNow.mockResolvedValueOnce({
      outcome: 'pulled',
      pushedOps: 0,
      acceptedAcks: 0,
      pulledOps: 0,
      cursorLibrarySeq: 4,
      changedPlanIds: ['plan-removed'],
      failure: null,
      notices: ['计划 plan-removed 的本地共享副本已清理（你已不再是该计划的有效成员或账号已解绑）。'],
    });
    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByTestId('sync-now'));
    await waitFor(() =>
      expect(screen.getByTestId('sync-notice').textContent).toContain('本地共享副本已清理'),
    );
  });
});

describe('SyncPanel 退出确认与设备列表', () => {
  afterEach(() => cleanup());

  it('退出登录先弹确认框，取消不退出，确认后才调用 signOut', async () => {
    const { sync } = makeSync();
    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );
    const open = await screen.findByTestId('sync-signout-open');
    fireEvent.click(open);
    const dialog = (await screen.findByTestId('signout-confirm')).closest('[role="dialog"]');
    expect(dialog?.textContent).toContain('撤销本机设备凭证');
    expect(dialog?.textContent).toContain('未发送的修改都会保留');
    expect(sync.signOut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('signout-cancel'));
    await waitFor(() => expect(screen.queryByTestId('signout-confirm')).toBeNull());
    expect(sync.signOut).not.toHaveBeenCalled();

    fireEvent.click(open);
    fireEvent.click(await screen.findByTestId('signout-confirm'));
    await waitFor(() => expect(sync.signOut).toHaveBeenCalledTimes(1));
  });

  it('设备列表只展示有效设备且本机排在最前，不展示已撤销记录', async () => {
    const { sync } = makeSync();
    vi.mocked(sync.listDevices).mockResolvedValue([
      {
        credentialId: 'dev-3',
        label: '我的平板',
        tokenHint: 'ttd_…3333',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
        isThisDevice: false,
      },
      {
        credentialId: 'dev-2',
        label: '旧手机',
        tokenHint: 'ttd_…2222',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: '2026-01-02T00:00:00.000Z',
        isThisDevice: false,
      },
      {
        credentialId: 'dev-1',
        label: '我的手机',
        tokenHint: 'ttd_…1111',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
        isThisDevice: true,
      },
    ]);
    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );
    const list = await screen.findByTestId('sync-devices');
    expect(list.textContent).not.toContain('旧手机');
    expect(list.textContent).not.toContain('已撤销');
    const rows = Array.from(list.querySelectorAll('[data-testid^="sync-device-revoke-"]')).map((button) =>
      button.getAttribute('data-testid'),
    );
    expect(rows).toEqual(['sync-device-revoke-dev-1', 'sync-device-revoke-dev-3']);
  });

  it('设备列表加载失败时展示错误与重试，重试成功后恢复列表', async () => {
    const { sync } = makeSync();
    vi.mocked(sync.listDevices)
      .mockRejectedValueOnce(new Error('网络异常'))
      .mockResolvedValueOnce([
        {
          credentialId: 'dev-1',
          label: '我的手机',
          tokenHint: 'ttd_…1111',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
          isThisDevice: true,
        },
      ]);
    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );
    expect((await screen.findByTestId('sync-devices-error')).textContent).toContain('已登录设备暂时无法加载');
    fireEvent.click(screen.getByTestId('sync-devices-retry'));
    const devices = await screen.findByTestId('sync-devices');
    expect(devices.textContent).toContain('我的手机');
    expect(devices.textContent).toContain('（本机）');
    await waitFor(() => expect(screen.queryByTestId('sync-devices-error')).toBeNull());
  });
});

describe('SyncPanel 更换服务器', () => {
  afterEach(() => cleanup());

  it('已绑定计划时禁用更换服务器按钮并提示先解除绑定', async () => {
    const { sync } = makeSync();
    vi.mocked(sync.readStatus).mockResolvedValue({
      binding: 'bound',
      libraryId: 'lib-1',
      epoch: 1,
      cursorLibrarySeq: 4,
      runtime: null,
      pendingCount: 0,
      quarantinedCount: 0,
      openConflictCount: 0,
      maintenance: { active: false, reason: null },
      readOnly: false,
      canSync: true,
      failure: null,
    });
    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );

    const change = await screen.findByTestId('sync-change-server');
    expect(change.hasAttribute('disabled')).toBe(true);
    expect(change.textContent).toContain('请先解除绑定');
    expect(screen.getByTestId('sync-server-change-hint').textContent).toContain('先解除绑定');
  });

  it('未绑定时可修改服务器地址，断开旧服务器后连接新地址并提示待发送修改', async () => {
    const { sync } = makeSync();
    const connection = await sync.readConnection();
    vi.mocked(sync.connect).mockImplementation(async (url: string) => {
      const next = {
        ...connection,
        serverUrl: url,
        phase: 'connected_signed_out' as const,
        account: null,
        deviceCredential: null,
      };
      vi.mocked(sync.readConnection).mockResolvedValue(next);
      return next;
    });
    render(
      <MemoryRouter>
        <SyncPanel sync={sync} />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('sync-change-server'));
    expect((await screen.findByTestId('sync-change-server-warning')).textContent).toContain(
      '3 条待发送修改',
    );
    const input = screen.getByTestId('sync-change-server-url') as HTMLInputElement;
    expect(input.value).toBe('https://sync.example.com');
    fireEvent.change(input, { target: { value: 'https://new.example.com' } });
    fireEvent.click(screen.getByTestId('sync-change-server-confirm'));

    await waitFor(() => expect(sync.disconnect).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(sync.connect).toHaveBeenCalledWith('https://new.example.com'));
    await waitFor(() =>
      expect(screen.getByTestId('sync-notice').textContent).toContain('已更换同步服务器'),
    );
    expect(screen.getByTestId('sync-connection-summary').textContent).toContain(
      'https://new.example.com',
    );
  });
});
