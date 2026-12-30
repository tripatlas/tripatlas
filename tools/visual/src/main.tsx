import '@fontsource-variable/noto-sans-sc/index.css';
import './fixture.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter } from 'react-router-dom';

import { createCapabilityProfile } from '@tripatlas/core';
import { OnlineApp, createOnlineRoutes, getHostPort, setHostPort } from '@tripatlas/ui/online';
import type { AuthPort } from '@tripatlas/ui/online';

import {
  createFixtureServices,
  createFixtureSession,
  parseVisualFixtureMode,
} from './fixtureData.js';

const search = new URLSearchParams(window.location.search);
const path = search.get('path') || '/plans';
const fixtureMode = parseVisualFixtureMode(search.get('fixture'));
const fixtureSession = createFixtureSession(fixtureMode);
if (fixtureMode === 'receipt-long') {
  setHostPort({
    ...getHostPort(),
    pickFiles: async () => [new File(['PDF'], `Invoice${'A123456789'.repeat(17)}.pdf`, { type: 'application/pdf' })],
  });
}

const auth: AuthPort = {
  restoreSession: async () => path === '/login' ? null : fixtureSession,
  signIn: async () => fixtureSession,
  signUp: async () => fixtureSession,
  signOut: async () => undefined,
};

const capabilities = createCapabilityProfile(path === '/settings' ? 'local' : 'cloud');
const router = createMemoryRouter(createOnlineRoutes(capabilities), {
  initialEntries: [path],
});
const days = Number(search.get('days'));
const benchmark = search.get('benchmark');
const services = createFixtureServices(fixtureMode, days === 1 || days === 30 ? days : undefined,
  benchmark ? { plans: 12, billPairs: benchmark === 'ledger' ? 150 : 1 } : undefined);
if (benchmark) {
  const counts: Record<string, number> = {};
  Object.assign(window, { workspaceReads: counts });
  for (const group of [services.itinerary, services.plans, services.members, services.expenses]) {
    for (const [method, read] of Object.entries(group)) {
      if (!/^(get|list)/.test(method) || typeof read !== 'function') continue;
      Object.assign(group, { [method]: (...args: unknown[]) => {
        // 只记录合成样例的请求次数，不记录业务参数。
        const key = `${method}:${args[0] === 'p1' ? 'target' : 'other'}`;
        counts[key] = (counts[key] ?? 0) + 1;
        return read.apply(group, args);
      } });
    }
  }
}

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root');

createRoot(container).render(
  <StrictMode>
    <OnlineApp auth={auth} services={services} capabilities={capabilities} router={router} />
  </StrictMode>,
);
