/** 全局展示自动更新检查发现的新版本。 */
import { useState, useSyncExternalStore } from 'react';
import Button from '@mui/material/Button';
import { useAppFeature } from '../appCapabilities.js';
import { useContextAppServices } from '../services.js';
import { FloatingNotice, FloatingNotices } from './FloatingNotice.js';

export function GlobalAppUpdateNotice(): JSX.Element | null {
  const enabled = useAppFeature('appUpdate');
  const services = useContextAppServices();
  const service = services?.appUpdate;
  const view = useSyncExternalStore(
    (listener) => (service ? service.subscribe(listener) : () => undefined),
    () => service?.getView() ?? null,
  );
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const updateVersion = view?.update?.version ?? null;

  if (!enabled || !service || !view || view.phase !== 'available' || !view.update) return null;
  if (view.update.version === dismissedVersion) return null;

  return (
    <FloatingNotices testId="app-update-notices">
      <FloatingNotice
        open
        tone="info"
        autoHideMs={0}
        onClose={() => setDismissedVersion(view.update?.version ?? null)}
        closeLabel="关闭更新提示"
        closeTestId="app-update-notice-close"
        testId="app-update-notice"
        action={
          <Button
            size="small"
            variant="outlined"
            onClick={() => void service.downloadAndInstall()}
            data-testid="app-update-notice-download"
          >
            下载并安装
          </Button>
        }
      >
        发现新版本 v{view.update.version}，可以立即更新。
      </FloatingNotice>
    </FloatingNotices>
  );
}

export default GlobalAppUpdateNotice;
