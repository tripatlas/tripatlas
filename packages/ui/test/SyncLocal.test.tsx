// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCapabilityProfile,
  type AppServices,
  type PlatformAdapter,
  type PlanSummary,
  type SyncBindPreviewView,
  type SyncBindResultView,
  type SyncChangeEvent,
  type SyncConnectionView,
  type SyncDeviceView,
  type SyncPassResultView,
  type SyncPort,
  type SyncStatusView,
  type SyncUnbindResultView,
  type WorkspaceApp as WorkspaceAppService,
} from '@tripatlas/core';
import type { SyncConflictView } from '@tripatlas/core/sync';

import { AppRoot } from '../src/index.js';
import { PlanSyncStatusBar } from '../src/local/PlanSyncStatusBar.js';
import { SyncCenterView } from '../src/local/SyncCenterView.js';
import { SyncConflictsView } from '../src/local/SyncConflictsView.js';

afterEach(() => cleanup());

const DISCONNECTED: SyncConnectionView = {
  phase: 'disconnected',
  serverUrl: null,
  instanceId: null,
  protocolVersion: null,
  mergeRulesVersion: null,
  minClientVersion: null,
  clientCompatible: true,
  account: null,
  deviceCredential: null,
  requiresRelogin: false,
  failure: null,
};

const SIGNED_OUT: SyncConnectionView = {
  ...DISCONNECTED,
  phase: 'connected_signed_out',
  serverUrl: 'https://sync.example.test',
  instanceId: 'inst-1',
  protocolVersion: 1,
  mergeRulesVersion: 1,
  minClientVersion: '0.2.0',
};

const SIGNED_IN: SyncConnectionView = {
  ...SIGNED_OUT,
  phase: 'connected_signed_in',
  account: { accountId: 'acc-a', displayName: '小明', email: 'm@example.test' },
  deviceCredential: { deviceId: 'dev-1', label: '我的手机', issuedAt: '2026-12-19T00:00:00.000Z', state: 'active' },
};

const UNBOUND_STATUS: SyncStatusView = {
  binding: 'unbound',
  libraryId: null,
  epoch: null,
  cursorLibrarySeq: 0,
  runtime: { state: 'unbound', reasonCode: null, attemptCount: 0, retryAfterAt: null, lastSuccessAt: null, lastErrorCode: null },
  pendingCount: 0,
  quarantinedCount: 0,
  openConflictCount: 0,
  maintenance: { active: false, reason: null },
  readOnly: false,
  canSync: false,
  failure: null,
};

const BOUND_STATUS: SyncStatusView = {
  ...UNBOUND_STATUS,
  binding: 'bound',
  libraryId: 'lib-1',
  epoch: 1,
  runtime: { state: 'idle', reasonCode: null, attemptCount: 0, retryAfterAt: null, lastSuccessAt: null, lastErrorCode: null },
  pendingCount: 2,
  openConflictCount: 1,
  canSync: true,
};

const PREVIEW: SyncBindPreviewView = {
  bindingSessionId: 'sess-1',
  previewToken: 'preview-token-abc',
  previewHash: 'hash-preview',
  manifestHash: 'hash-manifest',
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
  quota: { maxStorageBytes: 1048576, maxBlobs: 100 },
  estimatedUploadBytes: 2048,
  stagedBlobCount: 1,
  expiresAt: '2026-12-19T01:00:00.000Z',
  confirmation: { title: '合并此空间并开启同步', points: ['将上传整个本地空间'] },
};

const BIND_RESULT: SyncBindResultView = {
  libraryId: 'lib-1',
  epoch: 1,
  librarySeq: 1,
  boundPlanIds: ['plan-1'],
  baselineOps: 3,
  openConflictCount: 0,
  idempotent: false,
};

const PASS_RESULT: SyncPassResultView = {
  outcome: 'pushed',
  pushedOps: 1,
  acceptedAcks: 1,
  pulledOps: 0,
  cursorLibrarySeq: 1,
  changedPlanIds: ['plan-1'],
  failure: null,
};

const DEVICE: SyncDeviceView = {
  credentialId: 'dev-1',
  label: '我的手机',
  tokenHint: 'abc…xyz',
  createdAt: '2026-12-19T00:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  isThisDevice: true,
};

function codeError(code: string, message: string): Error {
  const error = new Error(message);
  (error as Error & { code: string }).code = code;
  return error;
}

function createFakePlatform(online = true): PlatformAdapter & { setOnline: (value: boolean) => void } {
  let value = online;
  const listeners = new Set<(next: boolean) => void>();
  return {
    async isOnline() {
      return value;
    },
    subscribeOnline(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setOnline(next: boolean) {
      value = next;
      for (const listener of listeners) listener(next);
    },
    async saveTextFile() {
      return { uri: '' };
    },
    async shareText() {},
  } as PlatformAdapter & { setOnline: (value: boolean) => void };
}

function createFakeSync(initial: { connection?: SyncConnectionView; status?: SyncStatusView } = {}) {
  const state = {
    connection: initial.connection ?? DISCONNECTED,
    status: initial.status ?? UNBOUND_STATUS,
  };
  const listeners = new Set<(event: SyncChangeEvent) => void>();
  const emit = (event: SyncChangeEvent) => {
    for (const listener of listeners) listener(event);
  };
  const sync = {
    readConnection: vi.fn(async () => state.connection),
    readStatus: vi.fn(async () => state.status),
    connect: vi.fn(async (url: string) => {
      state.connection = { ...SIGNED_OUT, serverUrl: url };
      emit({ type: 'connection', connection: state.connection });
      return state.connection;
    }),
    signIn: vi.fn(async () => {
      state.connection = SIGNED_IN;
      emit({ type: 'connection', connection: state.connection });
      return state.connection;
    }),
    relogin: vi.fn(async () => {
      state.connection = SIGNED_IN;
      emit({ type: 'connection', connection: state.connection });
      return state.connection;
    }),
    signOut: vi.fn(async () => {
      state.connection = SIGNED_OUT;
      emit({ type: 'connection', connection: state.connection });
      return state.connection;
    }),
    negotiate: vi.fn(async () => state.connection),
    beginBind: vi.fn(async () => PREVIEW),
    confirmBind: vi.fn(async () => {
      state.status = BOUND_STATUS;
      emit({ type: 'binding', state: 'bound', libraryId: 'lib-1' });
      emit({ type: 'status', status: state.status });
      return BIND_RESULT;
    }),
    cancelBind: vi.fn(async () => {}),
    syncNow: vi.fn(async () => PASS_RESULT),
    listDevices: vi.fn(async () => [DEVICE]),
    revokeDevice: vi.fn(async () => {}),
    listConflicts: vi.fn(async () => [] as SyncConflictView[]),
    resolveConflict: vi.fn(async (input: { planId: string; register: string; conflictId: string }) => ({
      planId: input.planId,
      register: input.register,
      conflictId: input.conflictId,
      opId: 'op-resolve',
      pushed: true,
    })),
    readMaintenance: vi.fn(async () => ({ active: false, reason: null, readOnly: false })),
    subscribe: vi.fn((listener: (event: SyncChangeEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    unbind: vi.fn(async (input: { mode: 'online' | 'offline_clear_pending' }) => {
      if (input.mode === 'offline_clear_pending') {
        return {
          mode: 'offline_clear_pending',
          clearedPendingOps: 2,
          localDataRetained: true,
          remoteLibraryRetained: true,
          note: '离线说明：待发送修改保留在本机',
        } satisfies SyncUnbindResultView;
      }
      state.status = UNBOUND_STATUS;
      return {
        mode: 'online',
        clearedPendingOps: 2,
        localDataRetained: true,
        remoteLibraryRetained: true,
        note: null,
      } satisfies SyncUnbindResultView;
    }),
    removeLocalCopy: vi.fn(async () => {
      state.status = UNBOUND_STATUS;
    }),
  };
  return { sync: sync as unknown as SyncPort, state, emit };
}

describe('本地同步中心（SyncCenterView）', () => {
  it('连接、登录不触发上传，绑定预览展示令牌/配额/统计，确认后首次同步', async () => {
    const { sync, state } = createFakeSync();
    const platform = createFakePlatform(true);
    const onDataChanged = vi.fn();
    render(
      <SyncCenterView
        sync={sync}
        platform={platform}
        onBack={() => {}}
        onOpenConflicts={() => {}}
        onDataChanged={onDataChanged}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('sync-connection-summary').textContent).toContain('未连接同步服务器'));

    fireEvent.change(screen.getByPlaceholderText('https://sync.example.com'), { target: { value: 'https://sync.example.test' } });
    fireEvent.click(screen.getByRole('button', { name: '连接并协商协议' }));
    await waitFor(() => expect(screen.getByTestId('sync-login-form')).toBeTruthy());
    expect(sync.connect).toHaveBeenCalledWith('https://sync.example.test');
    expect(sync.signIn).not.toHaveBeenCalled();
    expect(sync.syncNow).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'm@example.test' } });
    fireEvent.change(screen.getByLabelText(/^密码/), { target: { value: 'secret-password' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(sync.signIn).toHaveBeenCalledWith({
      email: 'm@example.test',
      password: 'secret-password',
      deviceLabel: '我的手机',
    }));
    expect(sync.beginBind).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('sync-bind-begin')).toBeTruthy());

    fireEvent.click(screen.getByTestId('sync-bind-begin'));
    await waitFor(() => expect(screen.getByTestId('sync-bind-preview-token').textContent).toBe('preview-token-abc'));
    expect(screen.getByTestId('sync-bind-preview').textContent).toContain('相同 ID 0');
    expect(screen.getByTestId('sync-bind-preview').textContent).toContain('1.0 MiB');
    expect(screen.getByTestId('sync-bind-confirmation').textContent).toContain('明文');
    expect(screen.getByTestId('sync-rebind-warning').textContent).toContain('整个本地空间');
    expect(screen.getByTestId('sync-bind-preview').textContent).toContain('2026-12-19T01:00:00.000Z');

    fireEvent.click(screen.getByTestId('sync-bind-confirm'));
    await waitFor(() => expect(sync.confirmBind).toHaveBeenCalledWith({
      bindingSessionId: 'sess-1',
      previewHash: 'hash-preview',
    }));
    await waitFor(() => expect(sync.syncNow).toHaveBeenCalledWith({ reason: 'bind' }));
    expect(state.status.binding).toBe('bound');
    await waitFor(() => expect(screen.getByTestId('sync-bind-result')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('sync-pass-result')).toBeTruthy());
    expect(onDataChanged).toHaveBeenCalled();
    expect(screen.queryByTestId('sync-bind-preview')).toBeNull();
  });

  it('预览过期（PREVIEW_STALE）时自动重新预览并提示重新确认', async () => {
    const { sync } = createFakeSync({ connection: SIGNED_IN });
    (sync.confirmBind as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      codeError('PREVIEW_STALE', '绑定预览已过期，请重新预览后确认'),
    );
    render(<SyncCenterView sync={sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-bind-begin')).toBeTruthy());

    fireEvent.click(screen.getByTestId('sync-bind-begin'));
    await waitFor(() => expect(screen.getByTestId('sync-bind-preview')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sync-bind-confirm'));
    await waitFor(() => expect(screen.getByTestId('sync-error').textContent).toContain('已自动重新生成预览'));
    expect(sync.beginBind).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('sync-bind-preview-token')).toBeTruthy();
  });

  it('切账号被阻断时展示共享说明；设备被撤销后同账号重新登录；退出保留绑定', async () => {
    const { sync, state } = createFakeSync({ connection: SIGNED_OUT });
    (sync.signIn as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      codeError('ACCOUNT_SWITCH_BLOCKED', '当前本地空间已绑定其他账号，请先解绑后再登录新账号'),
    );
    render(<SyncCenterView sync={sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-login-form')).toBeTruthy());

    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'other@example.test' } });
    fireEvent.change(screen.getByLabelText(/^密码/), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(screen.getByTestId('sync-error').textContent).toContain('切换账号会阻断同步'));

    cleanup();
    const paused = {
      ...SIGNED_IN,
      phase: 'connected_paused' as const,
      requiresRelogin: true,
      failure: { code: 'DEVICE_REVOKED' as const, message: '此设备已被撤销', retry: 'reauth' as const },
    };
    const second = createFakeSync({ connection: paused, status: BOUND_STATUS });
    render(<SyncCenterView sync={second.sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-connection-summary').textContent).toContain('登录状态已暂停'));
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'm@example.test' } });
    fireEvent.change(screen.getByLabelText(/^密码/), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: '重新登录并恢复同步' }));
    await waitFor(() => expect(second.sync.relogin).toHaveBeenCalledWith({ email: 'm@example.test', password: 'pw' }));
    await waitFor(() => expect(screen.getByTestId('sync-signout')).toBeTruthy());

    fireEvent.click(screen.getByTestId('sync-signout'));
    await waitFor(() => expect(second.sync.signOut).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('sync-notice').textContent).toContain('退出登录只暂停同步'));
    expect(second.state.status.binding).toBe('bound');
    expect(state.connection.phase).toBe('connected_signed_out');
  });

  it('离线解绑只说明未发送操作去向；在线解绑清同步元数据；移除本机副本需单独确认', async () => {
    const { sync, state } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    const platform = createFakePlatform(false);
    render(
      <SyncCenterView
        sync={sync}
        platform={platform}
        onBack={() => {}}
        onOpenConflicts={() => {}}
        onDataChanged={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('sync-unbind-start')).toBeTruthy());
    expect(screen.getByTestId('sync-devices-card').textContent).toContain('我的手机');

    fireEvent.click(screen.getByTestId('sync-unbind-start'));
    await waitFor(() => expect(screen.getByTestId('sync-unbind-confirm').textContent).toContain('当前离线'));
    expect(screen.getByTestId('sync-unbind-confirm').textContent).toContain('尚未发送给账号计划库的修改不会自动上传');
    fireEvent.click(screen.getByRole('button', { name: '离线解除绑定说明' }));
    await waitFor(() => expect(sync.unbind).toHaveBeenCalledWith({ mode: 'offline_clear_pending' }));
    await waitFor(() => expect(screen.getByTestId('sync-unbind-result').textContent).toContain('离线解除绑定未执行'));
    expect(screen.getByTestId('sync-unbind-result').textContent).toContain('离线说明：待发送修改保留在本机');
    expect(state.status.binding).toBe('bound');

    fireEvent.click(screen.getByTestId('sync-remove-start'));
    await waitFor(() => expect(screen.getByTestId('sync-remove-confirm').textContent).toContain('不会影响远端与其他设备'));
    expect(sync.removeLocalCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '移除本机副本' }));
    await waitFor(() => expect(sync.removeLocalCopy).toHaveBeenCalledWith({ confirmed: true }));
    await waitFor(() => expect(screen.getByTestId('sync-remove-result').textContent).toContain('备份恢复后将保持未绑定'));
  });

  it('维护只读时显示提示并禁用同步、退出、解绑与移除本机副本，维护事件实时生效', async () => {
    const maintenanceStatus: SyncStatusView = {
      ...BOUND_STATUS,
      maintenance: { active: true, reason: 'backup' },
      readOnly: true,
      canSync: false,
    };
    const first = createFakeSync({ connection: SIGNED_IN, status: maintenanceStatus });
    render(<SyncCenterView sync={first.sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-maintenance-notice').textContent).toContain('backup'));
    for (const testId of ['sync-now', 'sync-unbind-start', 'sync-remove-start', 'sync-signout']) {
      expect((screen.getByTestId(testId) as HTMLButtonElement).disabled).toBe(true);
    }
    cleanup();

    const second = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    render(<SyncCenterView sync={second.sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-now')).toBeTruthy());
    expect((screen.getByTestId('sync-now') as HTMLButtonElement).disabled).toBe(false);
    second.state.status = { ...BOUND_STATUS, maintenance: { active: true, reason: 'restore' }, readOnly: true, canSync: false };
    second.emit({ type: 'maintenance', active: true, reason: 'restore' });
    await waitFor(() => expect(screen.getByTestId('sync-maintenance-notice').textContent).toContain('restore'));
    expect((screen.getByTestId('sync-now') as HTMLButtonElement).disabled).toBe(true);
  });

  it('data-changed 各原因展示对应说明并触发计划数据刷新', async () => {
    const { sync, emit } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    const onDataChanged = vi.fn();
    render(<SyncCenterView sync={sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={onDataChanged} />);
    await waitFor(() => expect(screen.getByTestId('sync-unbind-start')).toBeTruthy());

    const cases: Array<{ reason: 'bootstrap' | 'purge' | 'pull' | 'unbind'; expected: string }> = [
      { reason: 'bootstrap', expected: '重新合并 1 个计划' },
      { reason: 'purge', expected: '清理 1 个计划' },
      { reason: 'pull', expected: '已拉取并合并远端修改' },
      { reason: 'unbind', expected: '已解除绑定' },
    ];
    for (const item of cases) {
      emit({ type: 'data-changed', planIds: ['plan-1'], reason: item.reason });
      await waitFor(() => expect(screen.getByTestId('sync-data-notice').textContent).toContain(item.expected));
    }
    expect(onDataChanged).toHaveBeenCalledTimes(4);
  });

  it('已绑定设备撤销当前设备后提示同账号重登恢复，不自动清本机', async () => {
    const { sync } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    render(<SyncCenterView sync={sync} onBack={() => {}} onOpenConflicts={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-devices-card').textContent).toContain('当前设备'));
    fireEvent.click(screen.getByRole('button', { name: '撤销设备' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('确定撤销当前设备凭证');
    fireEvent.click(screen.getByTestId('local-confirm-accept'));
    await waitFor(() => expect(sync.revokeDevice).toHaveBeenCalledWith({ credentialId: 'dev-1' }));
    await waitFor(() => expect(screen.getByTestId('sync-notice').textContent).toContain('同账号重新登录后可恢复同步'));
  });
});

describe('本地冲突视图与计划状态条', () => {
  it('冲突页展示全部候选，显式选择后调用 resolveConflict 并刷新', async () => {
    const conflict: SyncConflictView = {
      conflictId: 'conf-1',
      planId: 'plan-1',
      register: 'plan/title',
      registerKind: 'plan',
      entityId: null,
      fieldLabel: '计划标题',
      title: '计划标题存在并发修改',
      description: '同一项内容在多个端被同时修改，以下是保留的 2 个候选；在显式选择前不会自动覆盖任何一方。',
      candidates: [
        { candidateId: 'op-a', opId: 'op-a', originLabel: '来自副本 r1 · 第 1 次操作', summary: '成都四日', value: '成都四日', valueHash: 'h1' },
        { candidateId: 'op-b', opId: 'op-b', originLabel: '来自副本 r2 · 第 2 次操作', summary: '成都五日', value: '成都五日', valueHash: 'h2' },
      ],
      recommendedCandidateId: null,
      canResolve: true,
      resolutionHint: '选择一个候选作为最终内容。',
    };
    const { sync } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    (sync.listConflicts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([conflict]).mockResolvedValue([]);
    const onDataChanged = vi.fn();
    render(<SyncConflictsView sync={sync} onBack={() => {}} onDataChanged={onDataChanged} />);
    await waitFor(() => expect(screen.getByTestId('sync-conflict-conf-1')).toBeTruthy());
    expect(screen.getByTestId('sync-conflict-conf-1').textContent).toContain('成都五日');
    expect(screen.queryByTestId('sync-conflict-candidate-op-a')).toBeTruthy();

    fireEvent.click(screen.getByTestId('sync-conflict-candidate-op-b'));
    await waitFor(() => expect(sync.resolveConflict).toHaveBeenCalledWith({
      planId: 'plan-1',
      register: 'plan/title',
      conflictId: 'conf-1',
      resolvedCandidateIds: ['op-a', 'op-b'],
      chosen: { candidateId: 'op-b' },
    }));
    await waitFor(() => expect(screen.getByTestId('sync-conflicts-empty')).toBeTruthy());
    expect(screen.getByTestId('sync-conflicts-notice').textContent).toContain('推送到账号计划库');
    expect(onDataChanged).toHaveBeenCalled();
  });

  it('冲突页订阅冲突、绑定与数据变更事件后自动重载，无需手动刷新', async () => {
    const conflict: SyncConflictView = {
      conflictId: 'conf-1',
      planId: 'plan-1',
      register: 'plan/title',
      registerKind: 'plan',
      entityId: null,
      fieldLabel: '计划标题',
      title: '计划标题存在并发修改',
      description: '并发修改。',
      candidates: [
        { candidateId: 'op-a', opId: 'op-a', originLabel: '来自副本 r1 · 第 1 次操作', summary: '旧标题', value: '旧标题', valueHash: 'h1' },
        { candidateId: 'op-b', opId: 'op-b', originLabel: '来自副本 r2 · 第 2 次操作', summary: '新标题', value: '新标题', valueHash: 'h2' },
      ],
      recommendedCandidateId: null,
      canResolve: true,
      resolutionHint: '选择一个候选作为最终内容。',
    };
    const { sync, emit } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    (sync.listConflicts as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([conflict])
      .mockResolvedValueOnce([conflict])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    render(<SyncConflictsView sync={sync} onBack={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-conflict-conf-1')).toBeTruthy());

    emit({ type: 'conflict', openCount: 1 });
    await waitFor(() => expect(sync.listConflicts).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('sync-conflict-conf-1')).toBeTruthy();

    emit({ type: 'data-changed', planIds: ['plan-1'], reason: 'pull' });
    await waitFor(() => expect(screen.getByTestId('sync-conflicts-empty')).toBeTruthy());
    expect(sync.listConflicts).toHaveBeenCalledTimes(3);
  });

  it('候选不足两个时禁用保留按钮，并安全展示不可序列化的候选值', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const single: SyncConflictView = {
      conflictId: 'conf-1',
      planId: 'plan-1',
      register: 'plan/title',
      registerKind: 'plan',
      entityId: null,
      fieldLabel: '计划标题',
      title: '计划标题存在并发修改',
      description: '仅剩 1 个候选。',
      candidates: [
        { candidateId: 'op-a', opId: 'op-a', originLabel: '来自副本 r1 · 第 1 次操作', summary: '成都四日', value: cyclic, valueHash: 'h1' },
      ],
      recommendedCandidateId: null,
      canResolve: false,
      resolutionHint: '当前冲突候选不足两个，暂时无法选择保留项；请刷新冲突列表后再试。',
    };
    const { sync } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    (sync.listConflicts as ReturnType<typeof vi.fn>).mockResolvedValueOnce([single]);
    render(<SyncConflictsView sync={sync} onBack={() => {}} onDataChanged={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('sync-conflict-conf-1')).toBeTruthy());
    const button = screen.getByTestId('sync-conflict-candidate-op-a') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('sync-conflict-unresolvable').textContent).toContain('不足两个');
    expect(screen.getByTestId('sync-conflict-conf-1').textContent).toContain('（无法展示的内容）');
  });

  it('计划状态条仅在已绑定时显示，未绑定保持原界面', async () => {
    const onOpenConflicts = vi.fn();
    const unbound = createFakeSync({ status: UNBOUND_STATUS });
    const first = render(<PlanSyncStatusBar sync={unbound.sync} planId="plan-1" onOpenConflicts={onOpenConflicts} />);
    await waitFor(() => expect(unbound.sync.readStatus).toHaveBeenCalled());
    expect(first.container.innerHTML).toBe('');
    cleanup();

    const bound = createFakeSync({ status: BOUND_STATUS });
    render(<PlanSyncStatusBar sync={bound.sync} planId="plan-1" onOpenConflicts={onOpenConflicts} />);
    await waitFor(() => expect(screen.getByTestId('plan-sync-status').textContent).toContain('已同步计划库'));
    expect(screen.getByTestId('plan-sync-status').textContent).toContain('未解决冲突 1 个');
    fireEvent.click(screen.getByTestId('plan-sync-conflicts'));
    expect(onOpenConflicts).toHaveBeenCalledTimes(1);
    cleanup();

    const maintenance = createFakeSync({
      status: { ...BOUND_STATUS, maintenance: { active: true, reason: 'backup' }, readOnly: true },
    });
    render(<PlanSyncStatusBar sync={maintenance.sync} planId="plan-1" onOpenConflicts={onOpenConflicts} />);
    await waitFor(() => expect(screen.getByTestId('plan-sync-status').textContent).toContain('维护只读'));
  });
});

describe('本地应用壳同步入口', () => {
  const plan: PlanSummary = {
    id: 'plan-1',
    title: '成都四日',
    origin: '上海',
    destinations: ['成都'],
    date_from: '2026-05-01',
    date_to: '2026-05-04',
    travelers: 2,
    preferences: {},
    owner_user_id: 'local-owner',
    created_at: '2026-05-01T00:00:00.000Z',
    updated_at: '2026-05-01T00:00:00.000Z',
    revision: 0,
    my_role: 'owner',
    member_count: 1,
    itinerary_version_count: 0,
    latest_version_no: 0,
    expense_total_cents: 0,
    budget_estimate_yuan: 0,
  };

  function fakeApp() {
    return {
      workspace: {
        async info() {
          return { id: 'ws-1', name: '我的旅行空间', createdAt: '2026-05-01T00:00:00.000Z', mode: 'local' as const };
        },
        async rename(name: string) {
          return { id: 'ws-1', name, createdAt: '2026-05-01T00:00:00.000Z', mode: 'local' as const };
        },
        async deleteAllData() {},
      },
      plans: {
        async list() {
          return [plan];
        },
        async create() {
          return plan;
        },
        async delete() {},
        async restore() {},
      },
      templates: { async list() { return []; } },
      itinerary: { async getBundle() { return { planId: 'plan-1', versions: [], active: null, activeDetail: null }; } },
      ai: {
        async getConfig() {
          return { configured: false, protocol: 'openai_chat', baseUrl: '', model: '', keyHint: null, updatedAt: null };
        },
      },
    } as unknown as WorkspaceAppService;
  }

  it('设置内显示同步入口并可打开同步中心，系统返回键先关闭同步中心', async () => {
    const { sync } = createFakeSync();
    const services: AppServices = {
      capabilities: createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true }),
      probe: { async append() { return {} as never; }, async list() { return []; }, async count() { return 0; } },
      app: fakeApp(),
      platform: createFakePlatform(true),
      sync,
    };
    render(<AppRoot services={services} title="TriAtlas" />);
    await waitFor(() => expect(screen.getByText('成都四日')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    await waitFor(() => expect(screen.getByTestId('settings-sync-entry')).toBeTruthy());
    fireEvent.click(screen.getByTestId('settings-sync-entry'));
    await waitFor(() => expect(screen.getByTestId('sync-center')).toBeTruthy());

    const back = new CustomEvent('tripatlas:back', { cancelable: true });
    fireEvent(window, back);
    expect(back.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('sync-center')).toBeNull());
    expect(screen.getByTestId('settings-sync-card')).toBeTruthy();
  });

  it('data-changed 事件刷新计划列表与当前计划详情；未绑定状态不显示计划同步状态条', async () => {
    let currentTitle = '成都四日';
    let listCalls = 0;
    const baseApp = fakeApp();
    const app = {
      ...baseApp,
      plans: {
        ...baseApp.plans,
        async list() {
          listCalls += 1;
          return [{ ...plan, title: currentTitle }];
        },
      },
    } as unknown as WorkspaceAppService;
    const { sync, emit } = createFakeSync({ connection: SIGNED_IN, status: BOUND_STATUS });
    const services: AppServices = {
      capabilities: createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true }),
      probe: { async append() { return {} as never; }, async list() { return []; }, async count() { return 0; } },
      app: { ...app, workspace: baseApp.workspace, templates: baseApp.templates, itinerary: baseApp.itinerary, ai: baseApp.ai },
      platform: createFakePlatform(true),
      sync,
    };
    render(<AppRoot services={services} title="TriAtlas" />);
    await waitFor(() => expect(screen.getByText('成都四日')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    await waitFor(() => expect(screen.getByTestId('plan-sync-status')).toBeTruthy());

    const callsBefore = listCalls;
    currentTitle = '成都五日';
    emit({ type: 'data-changed', planIds: ['plan-1'], reason: 'pull' });
    await waitFor(() => expect(listCalls).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(screen.getAllByText('成都五日').length).toBeGreaterThan(0));
    cleanup();

    const unbound = createFakeSync({ connection: SIGNED_OUT, status: UNBOUND_STATUS });
    render(
      <AppRoot
        services={{
          capabilities: createCapabilityProfile('local', { remoteConnection: true, ownPlanSync: true }),
          probe: { async append() { return {} as never; }, async list() { return []; }, async count() { return 0; } },
          app: {
            ...baseApp,
            plans: { ...baseApp.plans, async list() { return [plan]; } },
            workspace: baseApp.workspace,
            templates: baseApp.templates,
            itinerary: baseApp.itinerary,
            ai: baseApp.ai,
          } as unknown as WorkspaceAppService,
          platform: createFakePlatform(true),
          sync: unbound.sync,
        }}
        title="TriAtlas"
      />,
    );
    await waitFor(() => expect(screen.getByText('成都四日')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    await waitFor(() => expect(screen.getByText(/还没有行程版本/)).toBeTruthy());
    expect(screen.queryByTestId('plan-sync-status')).toBeNull();
  });
});
