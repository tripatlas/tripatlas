// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BASE_TOKENS } from '@tripatlas/core/styles';
import {
  OnlineApp,
  TOKENS_CSS,
  ensureTokensInjected,
  type OnlineServices,
} from '../src/online/index.js';
import { createStubServices } from './support/serviceStubs.js';

afterEach(() => {
  cleanup();
  document.getElementById('ta-tokens')?.remove();
});

function makeServices(): OnlineServices {
  const fail = vi.fn(async (): Promise<never> => {
    throw new Error('not mocked');
  });
  const base = createStubServices(fail);
  return {
    ...base,
    plans: { ...base.plans, listPlans: vi.fn(async () => []) },
  };
}

describe('共享应用根注入设计令牌', () => {
  it('挂载 OnlineApp 时注入完整 ta-tokens，重复挂载与重复调用保持幂等', () => {
    const services = makeServices();
    const first = render(<OnlineApp services={services} />);

    const style = document.getElementById('ta-tokens');
    expect(style?.tagName).toBe('STYLE');
    expect(style?.textContent).toBe(TOKENS_CSS);
    expect(style?.textContent).toContain(`--bg:${BASE_TOKENS['--bg']}`);
    expect(style?.textContent).toContain(`--card:${BASE_TOKENS['--card']}`);
    expect(document.head.contains(style)).toBe(true);

    first.unmount();
    render(<OnlineApp services={services} />);
    expect(document.querySelectorAll('#ta-tokens')).toHaveLength(1);

    ensureTokensInjected();
    expect(document.querySelectorAll('#ta-tokens')).toHaveLength(1);
  });
});
