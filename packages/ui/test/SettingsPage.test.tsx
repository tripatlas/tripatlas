// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { SyncPort } from '@tripatlas/core';
import {
  OnlineServicesProvider,
  SettingsPage,
  getHostPort,
  setHostPort,
  type OnlineServices,
  type UserAiConfigView,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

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
    exportHtml: vi.fn(async () => ({ filename: 'trip.html', html: '', bytes: 0 })),
    exportBackup: vi.fn(async () => ({ filename: 'backup.json', json: '{"format":"tripatlas-local-backup"}' })),
    restoreBackup: vi.fn(async () => ({ restored: true as const, plans: 1, expenses: 0, versions: 0 })),
    clearAllData: vi.fn(async () => undefined),
  };
  const notConfigured: UserAiConfigView = {
    configured: false,
    protocol: null,
    base_url: '',
    model: '',
    has_key: false,
    key_hint: null,
    last_test: { ok: null, code: null, tested_at: null },
  };
  const configured: UserAiConfigView = {
    configured: true,
    protocol: 'openai_chat',
    base_url: 'https://example.com/v1',
    model: 'test-model',
    has_key: true,
    key_hint: '••••1234',
    last_test: { ok: null, code: null, tested_at: null },
  };
  const saved = vi.fn(async () => configured);
  services.ai.getMyAiConfig = vi.fn(async () => notConfigured);
  services.ai.saveMyAiConfig = saved;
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

describe('共享设置页（本地模式）', () => {
  it('展示工作空间、备份、AI 配置与同步中心，并可改名/保存 AI/导出备份', async () => {
    const { services, saved } = makeServices();
    const previousHost = getHostPort();
    const saveTextFile = vi.fn(async () => undefined);
    setHostPort({ ...previousHost, saveTextFile });
    try {
      render(
        <MemoryRouter>
          <OnlineServicesProvider services={services}>
            <SettingsPage />
          </OnlineServicesProvider>
        </MemoryRouter>,
      );

      expect(await screen.findByTestId('workspace-settings-card')).toBeTruthy();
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
      }));

      expect(await screen.findByTestId('sync-panel')).toBeTruthy();
      expect(screen.getByTestId('sync-connection-summary').textContent).toContain('未绑定');
    } finally {
      setHostPort(previousHost);
    }
  });
});
