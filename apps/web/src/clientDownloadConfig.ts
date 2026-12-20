/**
 * Web 客户端下载配置。
 *
 * 仓库固定为 `tripatlas/tripatlas`，Android APK 固定入口与内置镜像前缀随代码维护；
 * 只声明 Android APK 这一项可用产物，其它平台在发布对应客户端后，由配置增加 artifact 即可。
 * 下载线路始终保留 GitHub 直连，镜像前缀为 ghproxy 风格：`prefix + 固定 GitHub 资产 URL`。
 */
import type {
  ClientDownloadArtifact,
  ClientDownloadConfig,
  ClientDownloadSource,
} from '@tripatlas/core';

export const DEFAULT_CLIENT_APK_URL =
  'https://github.com/tripatlas/tripatlas/releases/latest/download/tripatlas-latest.apk';
export const DEFAULT_CLIENT_RELEASES_URL =
  'https://github.com/tripatlas/tripatlas/releases/latest';
export const DEFAULT_CLIENT_PROBE_URL =
  'https://github.com/tripatlas/tripatlas/releases/latest/download/probe.bin';
export const DEFAULT_CLIENT_PROBE_SIZE = 64 * 1024;
/** 内置公开镜像前缀：只保留发布前实测可用的 ghproxy 风格代理。 */
export const DEFAULT_CLIENT_MIRROR_PREFIXES: readonly string[] = [
  'https://gh-proxy.com/',
  'https://ghproxy.xyz/',
  'https://ghproxy.io/',
  'https://fastgit.cc/',
];

function mirrorLabel(prefix: string): string {
  try {
    return new URL(prefix).hostname;
  } catch {
    return prefix;
  }
}

function mirrorId(prefix: string): string {
  const label = mirrorLabel(prefix).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `mirror-${label || 'proxy'}`;
}

/** 返回 Web 端内置客户端下载配置。 */
export function resolveWebClientDownloadConfig(): ClientDownloadConfig {
  const artifact: ClientDownloadArtifact = {
    platform: 'android',
    kind: 'apk',
    fileName: 'tripatlas-latest.apk',
    url: DEFAULT_CLIENT_APK_URL,
    version: 'latest',
    notesUrl: DEFAULT_CLIENT_RELEASES_URL,
  };
  const sources: ClientDownloadSource[] = [
    { id: 'github', label: 'GitHub 直连', prefix: '' },
    ...DEFAULT_CLIENT_MIRROR_PREFIXES.map((prefix) => ({
      id: mirrorId(prefix),
      label: mirrorLabel(prefix),
      prefix,
    })),
  ];
  return {
    artifacts: [artifact],
    sources,
    probe: { url: DEFAULT_CLIENT_PROBE_URL, size: DEFAULT_CLIENT_PROBE_SIZE },
  };
}
