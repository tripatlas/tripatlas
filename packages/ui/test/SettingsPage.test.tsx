// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SyncPort } from '@tripatlas/core';
import {
  CapabilityProvider,
  OnlineServicesProvider,
  SettingsPage,
  getHostPort,
  setHostPort,
  type OnlineServices,
  type AiConfigProfileView,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';
import { BOUND_BASIC, LOCAL_UNBOUND } from './support/capabilityProfiles.js';

function renderSettings(services: OnlineServices, capabilities = LOCAL_UNBOUND) {
  return render(
    <CapabilityProvider capabilities={capabilities}>
      <MemoryRouter>
        <OnlineServicesProvider services={services}>
          <SettingsPage />
        </OnlineServicesProvider>
      </MemoryRouter>
    </CapabilityProvider>,
  );
}

function makeServices(): { services: OnlineServices; saved: ReturnType<typeof vi.fn> } {
  const services = createStubServices(async () => {
    throw new Error('not mocked');
  });
  const info = { id: 'ws_1', name: '我的旅行空间', createdAt: '2026-01-01T00:00:00.000Z', mode: 'local' as const };
  services.workspace = {
    info: vi.fn(async () => info),
    rename: vi.fn(async (name: string) => ({ ...info, name })),
    deleteAllData: vi.fn(async () => undefined),
  };
  services.data = {
    exportBackup: vi.fn(async () => ({ filename: 'backup.json', json: '{"format":"tripatlas-local-backup"}' })),
    restoreBackup: vi.fn(async () => ({ restored: true as const, plans: 1, expenses: 0, versions: 0 })),
    clearAllData: vi.fn(async () => undefined),
  };
  const created: AiConfigProfileView = {
    id: 'cfg-1',
    name: '配置 1',
    enabled: false,
    configured: true,
    protocol: 'openai_chat',
    base_url: 'https://example.com/v1',
    model: 'test-model',
    has_key: true,
    key_hint: '****1234',
    reasoning_effort: 'provider_default',
    max_tokens_mode: 'auto',
    max_tokens: null,
    timeout_mode: 'auto',
    timeout_seconds: null,
    last_test: { ok: null, code: null, tested_at: null },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  const saved = vi.fn(async () => created);
  services.ai.getMyAiConfigs = vi.fn(async () => []);
  services.ai.createMyAiConfig = saved;
  services.ai.listMyAiModels = vi.fn(async () => []);
  const sync = {
    readConnection: vi.fn(async () => ({
      phase: 'disconnected',
      serverUrl: null,
      instanceId: 'inst',
      protocolVersion: null,
      mergeRulesVersion: null,
      minClientVersion: null,
      clientCompatible: true,
      account: null,
      deviceCredential: null,
      requiresRelogin: false,
      failure: null,
    })),
    readStatus: vi.fn(async () => ({
      binding: 'unbound',
      libraryId: null,
      epoch: null,
      cursorLibrarySeq: 0,
      runtime: null,
      pendingCount: 0,
      quarantinedCount: 0,
      openConflictCount: 0,
      maintenance: { active: false, reason: null },
      readOnly: false,
      canSync: false,
      failure: null,
    })),
    listConflicts: vi.fn(async () => []),
    subscribe: vi.fn(() => () => undefined),
  } as unknown as SyncPort;
  services.sync = sync;
  return { services, saved };
}

afterEach(() => cleanup());

describe('共享设置页（本地模式）', () => {
  it('展示工作空间、备份、AI 配置与账号同步，并可改名/保存 AI/导出备份', async () => {
    const { services, saved } = makeServices();
    const previousHost = getHostPort();
    const saveTextFile = vi.fn(async () => undefined);
    setHostPort({ ...previousHost, saveTextFile });
    try {
      renderSettings(services);

      expect(await screen.findByTestId('workspace-settings-card')).toBeTruthy();
      const backupCard = await screen.findByTestId('backup-settings-card');
      expect(backupCard.textContent).toContain('备份与恢复');
      const aiCard = screen.getByTestId('settings-ai-card');
      expect(aiCard.textContent).toContain('我的 AI 服务');
      expect(aiCard.textContent).toContain('可保存多组 AI 配置');
      expect(aiCard.textContent).not.toContain('??');
      const nameInput = await screen.findByTestId('workspace-name-input');
      fireEvent.change(nameInput, { target: { value: '家庭旅行' } });
      fireEvent.click(screen.getByTestId('workspace-rename-submit'));
      await waitFor(() => expect(services.workspace!.rename).toHaveBeenCalledWith('家庭旅行'));

      fireEvent.click(screen.getByTestId('backup-export'));
      await waitFor(() => expect(saveTextFile).toHaveBeenCalledWith('backup.json', expect.any(String), expect.any(String)));

      fireEvent.change(await screen.findByTestId('settings-ai-base-url'), { target: { value: 'https://example.com/v1' } });
      fireEvent.change(screen.getByTestId('settings-ai-model'), { target: { value: 'test-model' } });
      fireEvent.change(screen.getByTestId('settings-ai-api-key'), { target: { value: 'sk-1234' } });
      fireEvent.click(screen.getByTestId('settings-ai-save'));
      await waitFor(() => expect(saved).toHaveBeenCalledWith({
        protocol: 'openai_chat',
        base_url: 'https://example.com/v1',
        model: 'test-model',
        api_key: 'sk-1234',
        reasoning_effort: 'provider_default',
        max_tokens_mode: 'auto',
        max_tokens: null,
        timeout_mode: 'auto',
        timeout_seconds: null,
      }));

      const syncPanel = await screen.findByTestId('sync-panel');
      expect(syncPanel.textContent).toContain('账号同步');
      expect(syncPanel.textContent).not.toContain('同步与备份');
      expect(screen.getByTestId('sync-connection-summary').textContent).toContain('未绑定');
    } finally {
      setHostPort(previousHost);
    }
  });

  it('多本地空间：列出空间、新建、切换并确认删除非绑定空间', async () => {
    const { services } = makeServices();
    const previousHost = getHostPort();
    const reloadApp = vi.fn();
    setHostPort({ ...previousHost, reloadApp });
    const spaces = [
      {
        id: 'space_default',
        name: '我的旅行空间',
        active: true,
        bound: true,
        bound_account_id: 'acct-a',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'space_second',
        name: '家庭空间',
        active: false,
        bound: false,
        bound_account_id: null,
        created_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    ];
    const listSpaces = vi.fn(async () => [...spaces]);
    const createSpace = vi.fn(async (name: string) => {
      const created = {
        id: 'space_third',
        name,
        active: false,
        bound: false,
        bound_account_id: null,
        created_at: '2026-01-03T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
      };
      spaces.push(created);
      return created;
    });
    const switchSpace = vi.fn(async () => undefined);
    const deleteSpace = vi.fn(async (spaceId: string) => {
      const index = spaces.findIndex((item) => item.id === spaceId);
      if (index >= 0) spaces.splice(index, 1);
    });
    services.workspace = {
      info: vi.fn(async () => ({ id: 'ws_1', name: '我的旅行空间', createdAt: '2026-01-01T00:00:00.000Z', mode: 'local' as const })),
      rename: vi.fn(async (name: string) => ({ id: 'ws_1', name, createdAt: '2026-01-01T00:00:00.000Z', mode: 'local' as const })),
      deleteAllData: vi.fn(async () => undefined),
      listSpaces,
      createSpace,
      switchSpace,
      deleteSpace,
    };
    try {
      renderSettings(services);

      expect(await screen.findByTestId('workspace-spaces-card')).toBeTruthy();
      expect(await screen.findByTestId('space-row-space_second')).toBeTruthy();
      expect((screen.getByTestId('space-delete-space_default') as HTMLButtonElement).disabled).toBe(true);

      fireEvent.change(screen.getByTestId('new-space-name-input'), { target: { value: '第三空间' } });
      fireEvent.click(screen.getByTestId('space-create-submit'));
      await waitFor(() => expect(createSpace).toHaveBeenCalledWith('第三空间'));
      expect(await screen.findByTestId('space-row-space_third')).toBeTruthy();

      fireEvent.click(screen.getByTestId('space-switch-space_second'));
      await waitFor(() => expect(switchSpace).toHaveBeenCalledWith('space_second'));
      expect(reloadApp).toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('space-delete-space_second'));
      fireEvent.click(await screen.findByTestId('space-delete-confirm'));
      await waitFor(() => expect(deleteSpace).toHaveBeenCalledWith('space_second'));
    } finally {
      setHostPort(previousHost);
    }
  });

  it('账号模式下只保留本机空间与备份，隐藏重复的 AI、同步与更新设置', async () => {
    const { services } = makeServices();
    renderSettings(services, BOUND_BASIC);

    expect(await screen.findByTestId('settings-page')).toBeTruthy();
    expect(screen.getByText('本机空间与备份')).toBeTruthy();
    expect(await screen.findByTestId('workspace-settings-card')).toBeTruthy();
    expect(await screen.findByTestId('backup-settings-card')).toBeTruthy();
    expect(screen.queryByTestId('settings-ai-card')).toBeNull();
    expect(screen.queryByTestId('sync-panel')).toBeNull();
    expect(screen.queryByTestId('app-update-card')).toBeNull();
    expect(services.ai.getMyAiConfigs).not.toHaveBeenCalled();
    expect(services.sync!.readConnection).not.toHaveBeenCalled();
  });
});
