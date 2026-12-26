// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppHandoffPrompt, OnlineServicesProvider, type OnlineServices } from '../src/online/index.js';

afterEach(cleanup);

function makeService(serverUrl: string | null) {
  const view = {
    pending: true,
    serverUrl,
    phase: 'idle' as const,
    error: null,
    boundConflict: false,
  };
  return {
    subscribe: vi.fn(() => () => undefined),
    getView: vi.fn(() => view),
    confirm: vi.fn(async () => undefined),
    dismiss: vi.fn(),
  };
}

function renderPrompt(serverUrl: string | null) {
  const service = makeService(serverUrl);
  render(
    <OnlineServicesProvider services={{ appHandoff: service } as unknown as OnlineServices}>
      <AppHandoffPrompt />
    </OnlineServicesProvider>,
  );
  return service;
}

describe('AppHandoffPrompt 服务器端点展示', () => {
  it('展示完整的协议、主机、端口与服务器地址', () => {
    renderPrompt('https://tri.example.com:8443/app');
    expect(screen.getByTestId('app-handoff-endpoint')).toBeTruthy();
    expect(screen.getByTestId('app-handoff-scheme').textContent).toBe('https');
    expect(screen.getByTestId('app-handoff-host').textContent).toBe('tri.example.com');
    expect(screen.getByTestId('app-handoff-port').textContent).toBe('8443');
    expect(screen.getByTestId('app-handoff-server').textContent).toBe('https://tri.example.com:8443/app');
  });

  it('未显式指定端口时展示协议默认端口', () => {
    renderPrompt('https://tri.example.com');
    expect(screen.getByTestId('app-handoff-port').textContent).toBe('443');
  });

  it('地址无法解析时仍保留确认弹层但不展示结构化端点', () => {
    renderPrompt('not-a-url');
    expect(screen.getByTestId('app-handoff-dialog')).toBeTruthy();
    expect(screen.queryByTestId('app-handoff-endpoint')).toBeNull();
    expect(screen.getByTestId('app-handoff-confirm')).toBeTruthy();
  });
});
