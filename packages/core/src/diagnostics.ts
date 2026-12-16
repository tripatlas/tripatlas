export interface CheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly skipped?: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

export interface ContractReport {
  readonly driver: string;
  readonly checks: readonly CheckResult[];
  readonly totalMs: number;
}

/** 阶段 0 诊断端口：每个端的启动入口注入自己的驱动契约与联网探针。 */
export interface DriverDiagnostics {
  readonly id: string;
  readonly label: string;
  run(): Promise<ContractReport>;
}

export interface AiProbeResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly latencyMs: number;
  readonly detail: string;
}

export interface DiagnosticsPort {
  readonly drivers: readonly DriverDiagnostics[];
  runAiProbe(): Promise<AiProbeResult>;
}
