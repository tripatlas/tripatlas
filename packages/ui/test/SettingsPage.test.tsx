// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { getPlanUiState, patchPlanUiState } from '../src/online/lib/planUiStore.js';
import { createBackHandlerController } from '../src/online/lib/backHandler.js';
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

function completeTables(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    meta: [],
    plans: [],
    plan_members: [],
    plan_member_accounts: [],
    itinerary_versions: [],
    expenses: [],
    drafts: [],
    templates: [],
    ai_configs: [],
    ai_jobs: [],
    attachments: [],
    ...overrides,
  };
}

function backupJson(missing = false) {
  return JSON.stringify({
    format: 'tripatlas-local-backup', formatVersion: 2,
    workspace: { name: '家庭旅行' },
    tables: completeTables({ attachments: [{ id: 'a' }, { id: 'b' }, { id: 'old', deleted_at: '2026-01-01' }] }),
    files: missing ? { a: 'QQ==' } : { a: 'QQ==', b: 'Qg==' },
    missingFiles: missing ? ['b'] : [],
  });
}

function localSpace(id: string, active = true) {
  return { id, name: '家庭旅行', active, bound: false, bound_account_id: null, created_at: '', updated_at: '' };
}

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
    exportBackup: vi.fn(async () => ({ filename: 'backup.json', json: backupJson() })),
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
  services.ai.testMyAiConfig = vi.fn(async () => ({
    ok: true, code: null, message: 'ok', latency_ms: 120, tested_at: '2026-01-01T00:00:00.000Z',
  }));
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

const defaultHost = getHostPort();
afterEach(() => {
  cleanup();
  setHostPort(defaultHost);
});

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
      expect((await screen.findByTestId('backup-notice')).textContent).toContain('附件文件齐全');

      fireEvent.change(await screen.findByTestId('settings-ai-base-url'), { target: { value: 'https://example.com/v1' } });
      fireEvent.change(screen.getByTestId('settings-ai-model'), { target: { value: 'test-model' } });
      fireEvent.change(screen.getByTestId('settings-ai-api-key'), { target: { value: 'sk-1234' } });
      fireEvent.click(screen.getByTestId('settings-ai-test'));
      const result = await screen.findByTestId('settings-ai-test-result');
      expect(result.textContent).toContain('连接成功');
      expect(within(result).getByTestId('settings-ai-dirty').textContent).toContain('尚未保存');
      expect(saved).not.toHaveBeenCalled();
      fireEvent.change(screen.getByTestId('settings-ai-model'), { target: { value: 'other-model' } });
      expect(screen.queryByTestId('settings-ai-test-result')).toBeNull();
      expect(screen.getByTestId('settings-ai-dirty')).toBeTruthy();
      fireEvent.change(screen.getByTestId('settings-ai-model'), { target: { value: 'test-model' } });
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

      expect((await screen.findByTestId('settings-ai-notice')).textContent).toContain('已保存');
      expect(screen.queryByTestId('settings-ai-dirty')).toBeNull();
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

      patchPlanUiState('local-owner', 'same-id', { rendererDay: 4 });
      fireEvent.click(screen.getByTestId('space-switch-space_second'));
      await waitFor(() => expect(switchSpace).toHaveBeenCalledWith('space_second'));
      expect(reloadApp).toHaveBeenCalled();
      expect(getPlanUiState('local-owner', 'same-id').rendererDay).toBeUndefined();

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

  it('删除前核对同名空间的 ID，并在提交时重新核对名称及删除资格', async () => {
    const { services } = makeServices();
    const active = localSpace('space-active');
    let target = localSpace('space-target', false);
    const deleteSpace = vi.fn(async () => undefined);
    services.workspace = { ...services.workspace!, listSpaces: async () => [active, target], deleteSpace };
    renderSettings(services);
    fireEvent.click(await screen.findByTestId('space-delete-space-target'));
    const dialog = screen.getByRole('dialog', { name: '删除本地空间' });
    expect(within(dialog).getByText('将删除的本地空间：家庭旅行')).toBeTruthy();
    expect(within(dialog).getByText('空间 ID：space-target')).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
    const confirm = within(dialog).getByRole('button', { name: '确认删除「家庭旅行」' });

    target = { ...target, name: '已改名空间' };
    fireEvent.click(confirm);
    expect((await within(dialog).findByRole('alert')).textContent).toContain('目标空间已变更');
    expect(deleteSpace).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByTestId('space-delete-space-target'));
    target = { ...target, bound: true };
    fireEvent.click(screen.getByTestId('space-delete-confirm'));
    expect((await within(screen.getByRole('dialog')).findByRole('alert')).textContent).toContain('不能删除');
    expect(deleteSpace).not.toHaveBeenCalled();
  });

  it('删除请求期间连点与返回不会隐藏目标，写入失败可重试，刷新失败不会重复删除', async () => {
    const { services } = makeServices();
    const go = vi.fn();
    const controller = createBackHandlerController({ getHistoryIdx: () => 1, go });
    setHostPort({ ...defaultHost, backHandler: controller });
    const active = localSpace('space-active');
    const target = localSpace('space-target', false);
    const listSpaces = vi.fn().mockResolvedValue([active, target]);
    let rejectWrite!: (cause: Error) => void;
    const deleteSpace = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }))
      .mockImplementationOnce(async () => { listSpaces.mockRejectedValueOnce(new Error('刷新空间失败')); });
    services.workspace = { ...services.workspace!, listSpaces, deleteSpace };
    renderSettings(services);
    fireEvent.click(await screen.findByTestId('space-delete-space-target'));
    const confirm = screen.getByTestId('space-delete-confirm') as HTMLButtonElement;
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm); });
    expect(deleteSpace).toHaveBeenCalledExactlyOnceWith('space-target');
    expect(confirm.disabled).toBe(true);
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(() => controller.dispatchBack());
    expect(go).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBe(dialog);

    await act(async () => rejectWrite(new Error('附件仍在使用')));
    expect(within(dialog).getByRole('alert').textContent).toContain('附件仍在使用');
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deleteSpace.mock.calls).toEqual([['space-target'], ['space-target']]);
    expect(screen.queryByTestId('space-row-space-target')).toBeNull();
    expect(screen.getByTestId('space-row-space-active')).toBeTruthy();
    expect((await screen.findByTestId('spaces-error')).textContent).toContain('刷新空间失败');
    expect(screen.getByTestId('spaces-notice').textContent).toContain('本地空间已删除');
  });

  it('恢复备份先预检并展示摘要，确认后才调用恢复并重新加载', async () => {
    const { services } = makeServices();
    const backup = {
      format: 'tripatlas-local-backup',
      formatVersion: 2,
      exportedAt: '2026-01-02T03:04:05.000Z',
      workspace: { id: 'ws_1', name: '导入空间', createdAt: '2026-01-01T00:00:00.000Z', mode: 'local' },
      tables: completeTables({
        plans: [{ id: 'p1' }],
        expenses: [{ id: 'e1' }, { id: 'e2' }],
        itinerary_versions: [{ id: 'v1' }],
        attachments: [{ id: 'a1' }],
      }),
      files: { a1: 'QQ==' },
      missingFiles: [],
    };
    const json = JSON.stringify(backup);
    const restoreBackup = vi.fn(async () => ({
      restored: true as const,
      plans: 1,
      expenses: 2,
      versions: 1,
      attachments: 1,
    }));
    services.data = { ...services.data!, restoreBackup };
    const previousHost = getHostPort();
    const reloadApp = vi.fn();
    const pickFiles = vi.fn(async () => [
      { name: 'backup.json', text: async () => json } as unknown as File,
    ]);
    setHostPort({ ...previousHost, pickFiles, reloadApp });
    try {
      renderSettings(services);
      fireEvent.click(await screen.findByTestId('backup-restore'));

      const summary = await screen.findByTestId('restore-backup-summary');
      expect(summary.textContent).toContain('导入空间');
      expect(summary.textContent).toContain('1 个计划');
      expect(summary.textContent).toContain('2 条账单');
      expect(summary.textContent).toContain('1 个行程版本');
      expect(summary.textContent).toContain('1 条附件记录，已包含 1 个文件，0 个文件未备份');
      expect(screen.getByTestId('restore-backup-dialog').textContent).toContain('将覆盖的当前空间：我的旅行空间');
      expect(summary.textContent).toContain('共 5 条记录');
      expect(restoreBackup).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('restore-backup-confirm'));
      await waitFor(() => expect(restoreBackup).toHaveBeenCalledWith(json));
      expect(await screen.findByTestId('backup-notice')).toBeTruthy();
      expect(reloadApp).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByTestId('restore-backup-dialog')).toBeNull());
    } finally {
      setHostPort(previousHost);
    }
  });

  it('恢复文件预检失败时不弹确认框也不调用恢复', async () => {
    const { services } = makeServices();
    const previousHost = getHostPort();
    setHostPort({
      ...previousHost,
      pickFiles: vi.fn(async () => [
        { name: 'broken.json', text: async () => '{"format":"other"}' } as unknown as File,
      ]),
    });
    try {
      renderSettings(services);
      fireEvent.click(await screen.findByTestId('backup-restore'));
      expect((await screen.findByTestId('backup-error')).textContent).toContain('TripAtlas 本地备份文件');
      expect(screen.queryByTestId('restore-backup-dialog')).toBeNull();
      expect(services.data!.restoreBackup).not.toHaveBeenCalled();
    } finally {
      setHostPort(previousHost);
    }
  });

  it('缺少必需数据表的备份预检失败时不弹确认框也不调用恢复', async () => {
    const { services } = makeServices();
    const tables = completeTables();
    delete tables['attachments'];
    const json = JSON.stringify({
      format: 'tripatlas-local-backup',
      formatVersion: 2,
      tables,
    });
    const previousHost = getHostPort();
    setHostPort({
      ...previousHost,
      pickFiles: vi.fn(async () => [
        { name: 'missing-table.json', text: async () => json } as unknown as File,
      ]),
    });
    try {
      renderSettings(services);
      fireEvent.click(await screen.findByTestId('backup-restore'));
      expect((await screen.findByTestId('backup-error')).textContent).toContain(
        '缺少必需数据表：attachments',
      );
      expect(screen.queryByTestId('restore-backup-dialog')).toBeNull();
      expect(services.data!.restoreBackup).not.toHaveBeenCalled();
    } finally {
      setHostPort(previousHost);
    }
  });

  it('恢复执行失败时关闭确认框并展示原因', async () => {
    const { services } = makeServices();
    const json = JSON.stringify({
      format: 'tripatlas-local-backup',
      formatVersion: 2,
      tables: completeTables(),
    });
    services.data = {
      ...services.data!,
      restoreBackup: vi.fn(async () => {
        throw new Error('备份中附件哈希不一致');
      }),
    };
    const previousHost = getHostPort();
    setHostPort({
      ...previousHost,
      pickFiles: vi.fn(async () => [{ name: 'backup.json', text: async () => json } as unknown as File]),
    });
    try {
      renderSettings(services);
      fireEvent.click(await screen.findByTestId('backup-restore'));
      fireEvent.click(await screen.findByTestId('restore-backup-confirm'));
      expect((await screen.findByTestId('backup-error')).textContent).toContain('备份中附件哈希不一致');
      await waitFor(() => expect(screen.queryByTestId('restore-backup-dialog')).toBeNull());
      fireEvent.click(screen.getByTestId('backup-restore'));
      fireEvent.click(await screen.findByTestId('restore-backup-confirm'));
      await waitFor(() => expect(services.data!.restoreBackup).toHaveBeenCalledTimes(2));
    } finally {
      setHostPort(previousHost);
    }
  });

  it('同名时明确区分来源与本机目标；缺件可取消、先备份或重新确认替换', async () => {
    const { services } = makeServices();
    services.workspace!.listSpaces = async () => [localSpace('other', false), localSpace('actual')];
    const json = backupJson(true);
    const saveTextFile = vi.fn(async () => undefined);
    const reloadApp = vi.fn();
    setHostPort({ ...defaultHost, reloadApp, saveTextFile, pickFiles: async () => [{ name: 'source.json', text: async () => json } as File] });
    services.data!.exportBackup = vi.fn(async () => ({ filename: 'target.json', json }));
    renderSettings(services, BOUND_BASIC);
    const choose = async () => {
      fireEvent.click(screen.getByTestId('backup-restore'));
      return screen.findByTestId('restore-backup-summary');
    };
    const summary = await choose();
    expect(summary.textContent).toContain('备份来源：家庭旅行');
    expect(summary.textContent).toContain('3 条附件记录，已包含 1 个文件，1 个文件未备份');
    expect(summary.textContent).toContain('缺失文件无法从此备份恢复');
    const dialog = screen.getByTestId('restore-backup-dialog');
    expect(dialog.textContent).toContain('将覆盖的当前空间：家庭旅行');
    expect(dialog.textContent).toContain('空间 ID：actual');
    expect(dialog.textContent).toContain('未绑定');
    expect(dialog.textContent).toContain('重新绑定');
    fireEvent.click(screen.getByText('取消并返回补齐附件'));
    await waitFor(() => expect(screen.queryByTestId('restore-backup-summary')).toBeNull());
    expect(services.data!.exportBackup).not.toHaveBeenCalled();
    await choose();
    fireEvent.click(screen.getByText('先备份当前空间'));
    expect((await screen.findByTestId('backup-notice')).textContent).toContain('1 个文件未备份');
    expect(saveTextFile).toHaveBeenCalledWith('target.json', json, expect.any(String));
    expect(services.data!.restoreBackup).not.toHaveBeenCalled();
    expect(reloadApp).not.toHaveBeenCalled();
    await choose();
    fireEvent.click(screen.getByText('确认替换「家庭旅行」'));
    await waitFor(() => expect(reloadApp).toHaveBeenCalledOnce());
    expect(services.data!.restoreBackup).toHaveBeenCalledWith(json);
  });

  it.each(['restore', 'clear'])('%s 目标不唯一时拒绝，确认前发生同名切换也拒绝', async (action) => {
    const { services } = makeServices();
    let spaces = [localSpace('first'), localSpace('second')];
    services.workspace!.listSpaces = async () => spaces;
    setHostPort({ ...defaultHost, pickFiles: async () => [{ name: 'file.json', text: async () => backupJson() } as File] });
    renderSettings(services, BOUND_BASIC);
    const button = screen.getByTestId(action === 'restore' ? 'backup-restore' : 'clear-all-data');
    fireEvent.click(button);
    expect((await screen.findByTestId('backup-error')).textContent).toContain('无法识别当前空间');
    spaces = [localSpace('first')];
    fireEvent.click(button);
    const confirm = await screen.findByTestId(action === 'restore' ? 'restore-backup-confirm' : 'clear-all-confirm');
    expect(confirm.textContent).toContain('家庭旅行');
    expect(screen.getByRole('dialog').textContent).toContain('空间 ID：first');
    spaces = [localSpace('second')];
    fireEvent.click(confirm);
    expect((await screen.findByTestId('backup-error')).textContent).toContain('当前空间已变更');
    expect(services.data!.restoreBackup).not.toHaveBeenCalled();
    expect(services.data!.clearAllData).not.toHaveBeenCalled();
  });

  it.each(['restore', 'clear'])('%s 已提交未收尾时保留错误并阻止重挂后重复操作', async (action) => {
    const { services } = makeServices();
    const pending = { code: 'WORKSPACE_COMMITTED_PENDING', message: '数据已提交，附件待处理' };
    const write = action === 'restore' ? services.data!.restoreBackup : services.data!.clearAllData;
    vi.mocked(write).mockRejectedValueOnce(pending);
    const reloadApp = vi.fn();
    setHostPort({ ...defaultHost, reloadApp, pickFiles: async () => [{ name: 'file.json', text: async () => backupJson() } as File] });
    const view = renderSettings(services, BOUND_BASIC);
    fireEvent.click(screen.getByTestId(action === 'restore' ? 'backup-restore' : 'clear-all-data'));
    fireEvent.click(await screen.findByTestId(action === 'restore' ? 'restore-backup-confirm' : 'clear-all-confirm'));
    expect((await screen.findByTestId('backup-error')).textContent).toContain(pending.message);
    expect(reloadApp).not.toHaveBeenCalled();
    view.unmount();
    renderSettings(services, BOUND_BASIC);
    expect(screen.getByTestId('backup-error').textContent).toContain('重新打开应用');
    for (const id of ['backup-restore', 'clear-all-data', 'backup-export']) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(write).toHaveBeenCalledOnce();
  });
});
