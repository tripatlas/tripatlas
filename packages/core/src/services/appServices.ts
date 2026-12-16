import type { CapabilityProfile } from '../capabilities.js';
import type { DiagnosticsPort } from '../diagnostics.js';
import type { ProbeService } from './probe.js';

/**
 * UI 唯一可依赖的应用服务集合。
 * 各端启动入口负责组装具体适配器（本地 SQLite / 远程 HTTP）；正式领域用例接入时在此按域扩展。
 */
export interface AppServices {
  readonly capabilities: CapabilityProfile;
  readonly probe: ProbeService;
  readonly diagnostics?: DiagnosticsPort;
}
