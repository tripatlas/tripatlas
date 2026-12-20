/**
 * 发布产物清单（latest.json）、固定名 APK 别名与测速探测文件生成。
 *
 * GitHub Release 的版本号资产名带版本号；Web 下载与客户端更新使用固定入口：
 * - `<release>/download/latest.json`：最新稳定版清单（GitHub /releases/latest 自动忽略预发布）
 * - `<release>/download/tripatlas-latest.apk`：固定名 APK 别名
 * - `<release>/download/probe.bin`：固定大小探测文件，供镜像测速与 Range 校验使用
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeAndroidVersionCode, parseVersion } from './version.mjs';

export const MANIFEST_FILE_NAME = 'latest.json';
export const LATEST_APK_ALIAS = 'tripatlas-latest.apk';
export const PROBE_FILE_NAME = 'probe.bin';
export const PROBE_SIZE = 64 * 1024;
export const DEFAULT_REPOSITORY = 'tripatlas/tripatlas';

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** 生成确定性的测速探测字节；内容不含隐私信息。 */
export function renderProbeBytes(size = PROBE_SIZE) {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`探测文件大小必须为正整数：${size}`);
  }
  const pattern = Buffer.from('TriAtlas-Speed-Probe-0123456789ABCDEF\n', 'ascii');
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset < size; offset += 1) {
    buffer[offset] = pattern[offset % pattern.length];
  }
  return buffer;
}

function releaseAssetUrl(repository, tag, fileName) {
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
}

export function buildReleaseManifest(input) {
  const { version, tag, repository, releasedAt, apkFile } = input;
  const versionCode = computeAndroidVersionCode(version);
  const apkSize = statSync(apkFile).size;
  const apkSha256 = sha256File(apkFile);
  const apkFileName = `tripatlas-${version}.apk`;
  const normalizedRepository = String(repository || DEFAULT_REPOSITORY).replace(/^\/+|\/+$/g, '');
  return {
    schemaVersion: 1,
    version,
    versionCode,
    tag,
    releasedAt,
    notesUrl: `https://github.com/${normalizedRepository}/releases/tag/${encodeURIComponent(tag)}`,
    probe: {
      fileName: PROBE_FILE_NAME,
      size: PROBE_SIZE,
      url: releaseAssetUrl(normalizedRepository, tag, PROBE_FILE_NAME),
    },
    artifacts: [
      {
        platform: 'android',
        kind: 'apk',
        fileName: apkFileName,
        aliasFileName: LATEST_APK_ALIAS,
        url: releaseAssetUrl(normalizedRepository, tag, apkFileName),
        aliasUrl: releaseAssetUrl(normalizedRepository, tag, LATEST_APK_ALIAS),
        sha256: apkSha256,
        size: apkSize,
        versionCode,
      },
    ],
  };
}

/**
 * 在发布产物目录生成别名 APK、探测文件与 latest.json。
 *
 * @param {{ assetsDir: string, version: string, tag?: string, repository?: string, releasedAt?: string }} options
 */
export function prepareReleaseAssets(options) {
  const { assetsDir } = options;
  parseVersion(options.version);
  const tag = options.tag || `v${options.version}`;
  const repository = options.repository || DEFAULT_REPOSITORY;
  const releasedAt = options.releasedAt || new Date().toISOString();
  const apkFile = path.join(assetsDir, `tripatlas-${options.version}.apk`);
  if (!existsSync(apkFile)) {
    throw new Error(`缺少 Android 发布产物：${apkFile}`);
  }
  const manifest = buildReleaseManifest({
    version: options.version,
    tag,
    repository,
    releasedAt,
    apkFile,
  });
  copyFileSync(apkFile, path.join(assetsDir, LATEST_APK_ALIAS));
  writeFileSync(path.join(assetsDir, PROBE_FILE_NAME), renderProbeBytes());
  writeFileSync(path.join(assetsDir, MANIFEST_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--assets' || arg === '--version' || arg === '--tag' || arg === '--repository' || arg === '--released-at') {
      const value = argv[i + 1];
      if (!value) throw new Error(`${arg} 需要提供值`);
      const key = {
        '--assets': 'assetsDir',
        '--version': 'version',
        '--tag': 'tag',
        '--repository': 'repository',
        '--released-at': 'releasedAt',
      }[arg];
      result[key] = value;
      i += 1;
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return result;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.assetsDir || !args.version) {
    throw new Error('用法：node scripts/release/manifest.mjs --assets <目录> --version <版本> [--tag <tag>] [--repository <owner/repo>]');
  }
  const manifest = prepareReleaseAssets({
    ...args,
    repository: args.repository || process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY,
  });
  console.log(`已生成 ${MANIFEST_FILE_NAME}：${manifest.version}（${manifest.artifacts[0].fileName}）`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
