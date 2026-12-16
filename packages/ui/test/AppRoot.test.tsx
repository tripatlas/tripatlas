// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createCapabilityProfile,
  createProbeService,
  type AppServices,
  type ProbeRecord,
  type ProbeStore,
} from '@tripatlas/core';

import { AppRoot } from '../src/index.js';

afterEach(() => cleanup());

function createServices(options?: { withDiagnostics?: boolean }): AppServices {
  const rows: ProbeRecord[] = [];
  const store: ProbeStore = {
    async insert(record) {
      rows.push(record);
    },
    async list() {
      return [...rows];
    },
    async count() {
      return rows.length;
    },
  };
  let seq = 0;
  const probe = createProbeService({
    store,
    clock: { nowIso: () => '2026-01-01T00:00:00.000Z' },
    ids: { newId: () => `id-${(seq += 1)}` },
  });
  return {
    capabilities: createCapabilityProfile('local'),
    probe,
    diagnostics: options?.withDiagnostics
      ? {
          drivers: [
            {
              id: 'node',
              label: 'Node 驱动',
              async run() {
                return {
                  driver: 'node:sqlite',
                  totalMs: 5,
                  checks: [
                    { name: 'open_and_version', passed: true, durationMs: 1, detail: 'SQLite 3.x' },
                  ],
                };
              },
            },
          ],
          async runAiProbe() {
            return { ok: true, status: 200, latencyMs: 42, detail: 'ok' };
          },
        }
      : undefined,
  };
}

describe('AppRoot', () => {
  it('appends text through the injected probe service and renders the stored row', async () => {
    render(<AppRoot services={createServices()} />);

    fireEvent.change(screen.getByLabelText('探针内容'), { target: { value: '你好' } });
    fireEvent.click(screen.getByRole('button', { name: '写入 SQLite' }));

    await waitFor(() => expect(screen.getByText(/你好/)).toBeTruthy());
    expect(screen.getByText('本地探针记录（1）')).toBeTruthy();
  });

  it('does not render diagnostics when the entry did not inject them', () => {
    render(<AppRoot services={createServices()} />);
    expect(screen.queryByText('驱动与联网诊断')).toBeNull();
  });

  it('runs injected driver diagnostics and renders check details', async () => {
    const lines: string[] = [];
    render(
      <AppRoot
        services={createServices({ withDiagnostics: true })}
        onDiagnosticsLog={(line) => lines.push(line)}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '运行 Node 驱动' }));

    await waitFor(() => expect(screen.getByText(/SQLite 3\.x/)).toBeTruthy());
    expect(screen.getByText(/通过 · open_and_version/)).toBeTruthy();
    expect(lines.some((line) => line.includes('contract driver=node'))).toBe(true);
  });
});
