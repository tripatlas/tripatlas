/**
 * 应用更新宿主端口。
 *
 * 原生层只提供通用能力：读取应用版本、HTTPS 文本/流式下载（受限大小与主机）、
 * 校验哈希、调起系统安装器与未知来源安装权限设置；版本比较与更新策略在核心层。
 */

/** 当前安装包版本信息。 */
export interface AppUpdateAppInfo {
  readonly versionName: string;
  readonly versionCode: number;
}

/** 单条线路测速结果。 */
export interface AppUpdateProbeResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly bytesPerSecond?: number;
}

/** 计算校验与大小的下载结果。 */
export interface AppUpdateDownloadResult {
  readonly fileRef: string;
  readonly sha256: string;
  readonly size: number;
}

/** 支持 Range 探测与流式下载的原生更新端口。 */
export interface AppUpdatePort {
  getAppInfo(): Promise<AppUpdateAppInfo>;
  probe(
    url: string,
    options: { timeoutMs: number; rangeBytes: number },
  ): Promise<AppUpdateProbeResult>;
  fetchText(
    url: string,
    options: { timeoutMs: number; maxBytes: number; allowedHosts: string[] },
  ): Promise<string>;
  downloadApk(request: {
    url: string;
    fileName: string;
    expectedSha256: string;
    expectedSize?: number;
    maxBytes: number;
    timeoutMs: number;
    allowedHosts: string[];
    onProgress?: (received: number, total: number | null) => void;
  }): Promise<AppUpdateDownloadResult>;
  canRequestPackageInstalls(): Promise<boolean>;
  openInstallPermissionSettings(): Promise<void>;
  installApk(fileRef: string): Promise<void>;
  removeDownload(fileRef: string): Promise<void>;
}
