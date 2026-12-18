import type { CapabilityProfile } from '../capabilities.js';
import type { DiagnosticsPort } from '../diagnostics.js';
import type { PlatformAdapter } from '../ports/platform.js';
import type { SyncPort } from '../ports/syncPort.js';
import type { ProbeService } from './probe.js';
import type { WorkspaceApp } from './workspaceApp.js';

/**
 * UI 唯一依赖的应用服务集合。
 * 具体能力在端侧装配：本地模式注入 SQLite 工作空间应用，在线模式注入 HTTP 适配器。
 */
export interface AppServices {
  readonly capabilities: CapabilityProfile;
  readonly probe: ProbeService;
  readonly diagnostics?: DiagnosticsPort;
  /** 完整业务应用（本地模式）。未注入时 UI 只显示诊断探针骨架。 */
  readonly app?: WorkspaceApp;
  /** 平台文件/分享能力（导出本地 HTML、备份等）。 */
  readonly platform?: PlatformAdapter;
  /** 同步端口：由组合根装配（local-data 的 createSyncPort + 端侧适配器）；未注入 = 无同步入口。 */
  readonly sync?: SyncPort;
}
