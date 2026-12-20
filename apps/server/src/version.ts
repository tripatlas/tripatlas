/**
 * 服务端版本号由构建期从仓库根 `package.json` 注入，保证发布 tag、健康检查、
 * 同步协议协商与 MCP 自报版本使用同一事实来源。
 */
declare const __TRIPATLAS_SERVER_VERSION__: string | undefined;

function readInjectedVersion(): string {
  if (typeof __TRIPATLAS_SERVER_VERSION__ === 'string' && __TRIPATLAS_SERVER_VERSION__.trim()) {
    return __TRIPATLAS_SERVER_VERSION__.trim();
  }
  return '0.0.0-dev';
}

export const SERVER_VERSION = readInjectedVersion();
