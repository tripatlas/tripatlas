import { App as CapacitorApp } from '@capacitor/app';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { AppRoot } from '@tripatlas/ui';

import { createMobileServices } from './services.js';
import { installSyncTriggers } from './syncTriggers.js';
import './styles.css';

const bootMark = performance.now();
const log = (line: string) => {
  console.log(`[PROBE] ${line}`);
};

async function boot(): Promise<void> {
  const container = document.getElementById('root');
  if (!container) throw new Error('缺少 #root 挂载点');
  const services = await createMobileServices(log);
  installSyncTriggers({ sync: services.sync, platform: services.platform });
  void CapacitorApp.addListener('backButton', () => {
    const event = new CustomEvent('tripatlas:back', { cancelable: true });
    window.dispatchEvent(event);
    if (!event.defaultPrevented) void CapacitorApp.exitApp();
  });
  log('native.backButton=registered');
  createRoot(container).render(
    <StrictMode>
      <AppRoot services={services} title="TriAtlas" onDiagnosticsLog={log} />
    </StrictMode>,
  );
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      log(`boot.toDoubleRafMs=${Math.round(performance.now() - bootMark)}`);
    });
  });
}

boot().catch((error: unknown) => {
  log(`boot ERROR ${error instanceof Error ? error.message : String(error)}`);
  const container = document.getElementById('root');
  if (container) {
    container.textContent = `启动失败：${error instanceof Error ? error.message : String(error)}`;
  }
});
