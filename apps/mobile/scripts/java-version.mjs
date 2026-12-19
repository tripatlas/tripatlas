import { spawnSync } from 'node:child_process';
import path from 'node:path';

export const MIN_JAVA_MAJOR = 21;

/**
 * 从 `java -version` 输出提取版本号字符串（如 `21.0.2`、`25`）。
 *
 * @param {string} versionOutput
 * @returns {string | null}
 */
export function parseJavaVersion(versionOutput) {
  const text = String(versionOutput ?? '');
  const match = /version\s+"([^"]+)"/i.exec(text) ?? /(?:openjdk|java)\s+(\d[\w.+-]*)/i.exec(text);
  return match ? match[1] : null;
}

/**
 * 解析当前应使用的 java 可执行文件：优先 `JAVA_HOME`，否则回退 `PATH` 中的 `java`。
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} platform
 * @returns {{ command: string, source: 'JAVA_HOME' | 'PATH' }}
 */
export function resolveJavaCommand(env = process.env, platform = process.platform) {
  const rawHome = env.JAVA_HOME?.trim() ?? '';
  const javaHome =
    rawHome.startsWith('"') && rawHome.endsWith('"') ? rawHome.slice(1, -1) : rawHome;
  if (javaHome) {
    return {
      command: path.join(javaHome, 'bin', platform === 'win32' ? 'java.exe' : 'java'),
      source: 'JAVA_HOME',
    };
  }
  return { command: 'java', source: 'PATH' };
}

/**
 * 校验运行 Gradle 的 Java 版本不低于 21。
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   spawnSync?: typeof spawnSync,
 * }} [options]
 * @returns {{ ok: boolean, version: string | null, message: string }}
 */
export function checkJavaVersion(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const run = options.spawnSync ?? spawnSync;
  const { command, source } = resolveJavaCommand(env, platform);
  const result = run(command, ['-version'], { encoding: 'utf8', windowsHide: true });

  if (result.error) {
    const detail =
      /** @type {NodeJS.ErrnoException} */ (result.error).code === 'ENOENT'
        ? `未找到可执行的 Java（${command}）`
        : `执行 Java 失败：${result.error.message}`;
    return {
      ok: false,
      version: null,
      message: `${detail}。Gradle 构建需要 JDK 21 及以上，请安装 JDK 21 或更高版本并将 JAVA_HOME 指向其安装目录。`,
    };
  }

  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const version = parseJavaVersion(output);
  const major = version ? Number.parseInt(version, 10) : Number.NaN;
  if (!version || !Number.isInteger(major)) {
    return {
      ok: false,
      version,
      message: `无法识别 Java 版本（来源：${source}）。Gradle 构建需要 JDK 21 及以上，请安装 JDK 21 或更高版本并将 JAVA_HOME 指向其安装目录。`,
    };
  }
  if (major < MIN_JAVA_MAJOR) {
    return {
      ok: false,
      version,
      message: `当前 Java 版本为 ${version}（来源：${source}），低于 Gradle 构建要求的最低版本 ${MIN_JAVA_MAJOR}；请安装 JDK 21 或更高版本并将 JAVA_HOME 指向其安装目录。`,
    };
  }
  return { ok: true, version, message: '' };
}
