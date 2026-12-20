/**
 * 当前 App 版本（构建期由根 `package.json` 的 `version` 注入）。
 * 与 Android `versionName` 使用同一来源，用于同步协商的 `client_version` 与更新检查。
 */
declare const __APP_VERSION__: string | undefined;

export const MOBILE_APP_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()
    ? __APP_VERSION__.trim()
    : '0.0.0-dev';
