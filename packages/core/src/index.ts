export { AppError, type AppErrorCode } from './errors.js';
export type { ActorContext, PlatformRole } from './context.js';
export {
  createCapabilityProfile,
  hasFeature,
  type AppFeature,
  type AppMode,
  type CapabilityProfile,
} from './capabilities.js';
export type { Clock, IdGenerator } from './ports/clock.js';
export type { ProbeRecord, ProbeStore } from './ports/probe.js';
export type { AiHttpRequest, AiHttpResponse, AiTransport } from './ports/ai.js';
export type { PlatformAdapter, SecretStore } from './ports/platform.js';
export type {
  AiProbeResult,
  CheckResult,
  ContractReport,
  DiagnosticsPort,
  DriverDiagnostics,
} from './diagnostics.js';
export { createProbeService, type ProbeService, type ProbeServiceDeps } from './services/probe.js';
export type { AppServices } from './services/appServices.js';
