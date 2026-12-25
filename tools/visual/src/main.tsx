import '@fontsource-variable/noto-sans-sc/index.css';
import './fixture.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter } from 'react-router-dom';

import { OnlineApp, createOnlineRoutes } from '@tripatlas/ui/online';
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

const auth: AuthPort = {
  restoreSession: async () => fixtureSession,
  signIn: async () => fixtureSession,
  signUp: async () => fixtureSession,
  signOut: async () => undefined,
};

const router = createMemoryRouter(createOnlineRoutes(), { initialEntries: [path] });
const services = createFixtureServices(fixtureMode);

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root');

createRoot(container).render(
  <StrictMode>
    <OnlineApp auth={auth} services={services} router={router} />
  </StrictMode>,
);
