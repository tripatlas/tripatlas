import { describe, expect, it } from 'vitest';
import type {
  SyncBindPreviewView,
  SyncConnectionView,
  SyncPassResultView,
  SyncStatusView,
  SyncUnbindResultView,
} from '../../src/ports/syncPort';
import {
  buildLocalSyncBindPreviewSummary,
  buildLocalSyncConnectionView,
  buildLocalSyncPassSummary,
  buildLocalSyncStatusView,
  buildLocalSyncUnbindSummary,
  describeLocalSyncError,
  localSyncRebindOtherAccountWarning,
  localSyncRuntimeLabel,
} from '../../src/sync/localSyncView';

const connection: SyncConnectionView = {
  phase: 'connected_signed_in',
  serverUrl: 'https://sync.example.test',
  instanceId: 'inst-1',
  protocolVersion: 1,
  mergeRulesVersion: 1,
  minClientVersion: '0.2.0',
  clientCompatible: true,
  account: { accountId: 'acc-1', displayName: '小明', email: 'm@example.test' },
  deviceCredential: { deviceId: 'dev-1', label: '我的手机', issuedAt: '2026-12-19T00:00:00.000Z', state: 'active' },
  requiresRelogin: false,
  failure: null,
};

const preview: SyncBindPreviewView = {
  bindingSessionId: 'sess-1',
  previewToken: 'preview-token-abc',
  previewHash: 'ph-1',
  manifestHash: 'mh-1',
  localPlanCount: 2,
  stats: {
    localPlans: 2,
    remoteOnlyPlans: 1,
    localOnlyPlans: 1,
    sameIdPlans: 1,
    baselineOps: 5,
    equalRegisters: 3,
    localOnlyRegisters: 4,
    concurrentRegisters: 1,
  },
  conflictsIntroduced: 1,
  quota: { maxStorageBytes: 1048576, maxBlobs: 100 },
  estimatedUploadBytes: 2048,
  stagedBlobCount: 2,
  expiresAt: '2026-12-19T01:00:00.000Z',
  confirmation: { title: 'x', points: [] },
};

describe('本地同步纯视图模型', () => {
  it('连接视图区分登录、重登与切账号提示，并保留协议信息', () => {
    const view = buildLocalSyncConnectionView(connection);
    expect(view.phaseLabel).toBe('已登录');
    expect(view.accountText).toContain('小明');
    expect(view.deviceText).toContain('我的手机');
    expect(view.protocolText).toContain('最低客户端 0.2.0');
    expect(view.compatible).toBe(true);
    expect(view.note).toContain('退出登录');

    const signedOut = buildLocalSyncConnectionView({ ...connection, phase: 'connected_signed_out', account: null, deviceCredential: null });
    expect(signedOut.note).toContain('不会上传');
    expect(signedOut.accountText).toBe('未登录');

    const revoked = buildLocalSyncConnectionView({
      ...connection,
      phase: 'connected_paused',
      requiresRelogin: true,
      failure: { code: 'DEVICE_REVOKED', message: 'm', retry: 'reauth' },
    });
    expect(revoked.note).toContain('已被撤销');
    expect(revoked.failureText).toContain('此设备已被撤销');
    expect(localSyncRuntimeLabel('repairing')).toContain('重新预览');
  });

  it('状态视图显示待发与冲突数，维护只读和重置错误都有提示', () => {
    const status: SyncStatusView = {
      binding: 'bound',
      libraryId: 'lib-1',
      epoch: 2,
      cursorLibrarySeq: 42,
      runtime: {
        state: 'repairing',
        reasonCode: 'LIBRARY_EPOCH_CHANGED',
        attemptCount: 0,
        retryAfterAt: null,
        lastSuccessAt: null,
        lastErrorCode: 'LIBRARY_EPOCH_CHANGED',
      },
      pendingCount: 3,
      quarantinedCount: 1,
      openConflictCount: 2,
      maintenance: { active: true, reason: 'backup' },
      readOnly: true,
      canSync: false,
      failure: null,
    };
    const view = buildLocalSyncStatusView(status);
    expect(view.bindingLabel).toContain('已绑定');
    expect(view.runtimeLabel).toContain('重新预览');
    expect(view.pendingText).toContain('3');
    expect(view.conflictText).toContain('2');
    expect(view.readOnlyNotice).toContain('维护');
    expect(view.readOnlyNotice).toContain('backup');
    expect(view.lastErrorText).toContain('账号计划库已重置');
    expect(view.libraryText).toContain('lib-1');
    expect(view.libraryText).toContain('第 2 代');
  });

  it('绑定预览展示令牌、合并统计、配额、预计上传与确认要点', () => {
    const view = buildLocalSyncBindPreviewSummary(preview);
    expect(view.tokenText).toBe('preview-token-abc');
    expect(view.statsText).toContain('相同 ID 1');
    expect(view.statsText).toContain('并发寄存器 1');
    expect(view.quotaText).toContain('1.0 MiB');
    expect(view.quotaText).toContain('100 个 blob');
    expect(view.uploadText).toContain('2.0 KiB');
    expect(view.confirmationPoints.some((point) => point.includes('明文'))).toBe(true);
    expect(view.confirmationTitle.length).toBeGreaterThan(0);
    expect(localSyncRebindOtherAccountWarning(true)).toContain('整个本地空间');
    expect(localSyncRebindOtherAccountWarning(false)).toBeNull();
  });

  it('同步结果与解绑结果保留降级说明、离线待发操作去向与清理统计', () => {
    const pass: SyncPassResultView = {
      outcome: 'pulled',
      pushedOps: 1,
      acceptedAcks: 1,
      pulledOps: 2,
      cursorLibrarySeq: 9,
      changedPlanIds: ['p1'],
      failure: null,
      degraded: true,
      degradedReason: 'bind_rejected:FORBIDDEN',
    };
    const passView = buildLocalSyncPassSummary(pass);
    expect(passView.detailText).toContain('推送 1 条');
    expect(passView.degradedText).toContain('bind_rejected:FORBIDDEN');
    expect(passView.degradedText).toContain('保留待发送修改');

    const online: SyncUnbindResultView = {
      mode: 'online',
      clearedPendingOps: 2,
      localDataRetained: true,
      remoteLibraryRetained: true,
      note: null,
    };
    expect(buildLocalSyncUnbindSummary(online).clearedText).toContain('已清理 2 条');
    const offline: SyncUnbindResultView = {
      mode: 'offline_clear_pending',
      clearedPendingOps: 4,
      localDataRetained: true,
      remoteLibraryRetained: true,
      note: '离线说明',
    };
    const offlineView = buildLocalSyncUnbindSummary(offline);
    expect(offlineView.modeLabel).toContain('未执行');
    expect(offlineView.clearedText).toContain('仍有 4 条');
    expect(offlineView.note).toBe('离线说明');
  });

  it('错误描述优先共享文案，切账号被阻断时附共享提示', () => {
    expect(describeLocalSyncError({ code: 'PREVIEW_STALE' })).toContain('绑定预览已过期');
    const invalidServerUrl = describeLocalSyncError({ code: 'INVALID_SERVER_URL' });
    expect(invalidServerUrl).toContain('同步服务器地址无效');
    expect(invalidServerUrl).toContain('HTTPS');
    expect(invalidServerUrl).not.toContain('没有权限');
    expect(describeLocalSyncError({ code: 'REDIRECT_BLOCKED' })).toContain('重定向被拒绝');
    expect(describeLocalSyncError({ code: 'FORBIDDEN' })).toContain('没有权限执行此操作');
    const blocked = describeLocalSyncError(new Error('当前本地空间已绑定其他账号'));
    expect(blocked).toContain('当前本地空间已绑定其他账号');
    expect(describeLocalSyncError({ code: 'ACCOUNT_SWITCH_BLOCKED', message: '已绑定其他账号' })).toContain('切换账号会阻断同步');
    expect(describeLocalSyncError(new Error('自定义错误'))).toBe('自定义错误');
    expect(describeLocalSyncError('文本错误')).toBe('文本错误');
  });
});
