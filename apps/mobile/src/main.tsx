import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { AppRoot } from '@tripatlas/ui';

import { createMobileServices } from './services.js';
import './styles.css';

const bootMark = performance.now();
const log = (line: string) => {
  console.log(`[PROBE] ${line}`);
};

async function boot(): Promise<void> {
  const container = document.getElementById('root');
  if (!container) throw new Error('缺少 #root 挂载点');
  const services = await createMobileServices(log);
  createRoot(container).render(
    <StrictMode>
      <AppRoot
        services={services}
        title="TriAtlas 阶段 0 真机探针"
        autoRunDiagnostics
        onDiagnosticsLog={log}
      />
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
  if (container) container.textContent = `启动失败：${String(error)}`;
});
