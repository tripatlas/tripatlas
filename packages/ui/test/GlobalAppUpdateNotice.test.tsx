// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createCapabilityProfile, type AppUpdateService, type AppUpdateView } from '@tripatlas/core';
import { GlobalAppUpdateNotice } from '../src/online/components/GlobalAppUpdateNotice.js';
import { OnlineServicesProvider, type OnlineServices } from '../src/online/services.js';
import { CapabilityProvider } from '../src/online/appCapabilities.js';
import { createStubServices } from './support/serviceStubs.js';

function makeView(phase: AppUpdateView['phase']): AppUpdateView {
  return {
    phase,
    currentVersion: '1.0.0',
    currentVersionCode: 1,
    autoCheck: true,
    update:
      phase === 'available'
        ? {
            version: '1.1.0',
            versionCode: 2,
            size: 1024,
            releasedAt: null,
            notesUrl: null,
            sourceId: 'github',
            sourceLabel: 'GitHub',
          }
        : null,
    download: null,
    permissionRequired: false,
    error: null,
  };
}

function makeUpdateService(initial: AppUpdateView): AppUpdateService & { emit: () => void } {
  let view = initial;
  const listeners = new Set<() => void>();
  const service = {
    getView: () => view,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    initialize: vi.fn(async () => undefined),
    autoCheckIfDue: vi.fn(async () => undefined),
    checkNow: vi.fn(async () => undefined),
    setAutoCheck: vi.fn(async () => undefined),
    selectSource: vi.fn(),
    downloadAndInstall: vi.fn(async () => undefined),
    installDownloaded: vi.fn(async () => undefined),
    openInstallPermissionSettings: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    dispose: vi.fn(),
    emit: () => {
      view = makeView('available');
      act(() => listeners.forEach((listener) => listener()));
    },
  } satisfies AppUpdateService & { emit: () => void };
  return service;
}

function renderNotice(service: AppUpdateService) {
  const fail = async (): Promise<never> => {
    throw new Error('测试未提供该服务');
  };
  const services = { ...createStubServices(fail), appUpdate: service } as OnlineServices;
  return render(
    <CapabilityProvider capabilities={createCapabilityProfile('local', { appUpdate: true })}>
      <OnlineServicesProvider services={services}>
        <GlobalAppUpdateNotice />
      </OnlineServicesProvider>
    </CapabilityProvider>,
  );
}

afterEach(cleanup);

describe('全局应用更新提示', () => {
  it('发现新版本后显示提示，支持关闭和下载安装', () => {
    const service = makeUpdateService(makeView('available'));
    renderNotice(service);

    expect(screen.getByTestId('app-update-notice').textContent).toContain('v1.1.0');
    fireEvent.click(screen.getByTestId('app-update-notice-download'));
    expect(service.downloadAndInstall).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('app-update-notice-close'));
    expect(screen.queryByTestId('app-update-notice')).toBeNull();
  });

  it('没有可用版本时不渲染，收到新版本事件后渲染', () => {
    const service = makeUpdateService(makeView('up-to-date'));
    renderNotice(service);
    expect(screen.queryByTestId('app-update-notice')).toBeNull();

    service.emit();
    expect(screen.getByTestId('app-update-notice')).toBeTruthy();
  });
});
