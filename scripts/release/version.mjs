/**
 * 发布版本校验与 Android versionCode 计算。
 *
 * 版本号唯一来源是仓库根 package.json；tag 使用 `v<version>`，
 * Android versionName 直接使用该版本，versionCode 由 semver 主/次/修订号换算，
 * 保证同一版本重复构建得到相同 versionCode，且新版本严格递增。
 */
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ANDROID_VERSION_CODE_MAX = 2_100_000_000;

export function parseVersion(value) {
  const raw = String(value ?? '').trim();
  const match = SEMVER_PATTERN.exec(raw);
  if (!match) {
    throw new Error(`版本号不符合语义化版本格式：${raw || '（空）'}`);
  }
  return {
    version: raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function versionFromTag(tag) {
  const raw = String(tag ?? '').trim();
  if (!raw.startsWith('v')) {
    throw new Error(`发布 tag 必须以 v 开头：${raw || '（空）'}`);
  }
  const version = raw.slice(1);
  parseVersion(version);
  return version;
}

export function computeAndroidVersionCode(version) {
  const { major, minor, patch } = parseVersion(version);
  if (minor > 999 || patch > 999) {
    throw new Error(`Android versionCode 换算要求次版本与修订版本均不超过 999：${version}`);
  }
  const versionCode = major * 1_000_000 + minor * 1_000 + patch;
  if (versionCode < 1 || versionCode > ANDROID_VERSION_CODE_MAX) {
    throw new Error(`Android versionCode 超出允许范围：${version} -> ${versionCode}`);
  }
  return versionCode;
}

export function resolveReleaseVersion(packageVersion, tag) {
  parseVersion(packageVersion);
  if (tag !== undefined && tag !== null && tag !== '') {
    const tagVersion = versionFromTag(tag);
    if (tagVersion !== packageVersion) {
      throw new Error(`发布 tag ${tag} 与根 package.json 版本 ${packageVersion} 不一致`);
    }
  }
  return {
    version: packageVersion,
    tag: `v${packageVersion}`,
    versionCode: computeAndroidVersionCode(packageVersion),
  };
}

function readRootPackageVersion(root) {
  const packagePath = path.join(root, 'package.json');
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new Error(`${packagePath} 缺少 version 字段`);
  }
  return pkg.version;
}

function parseArgs(argv) {
  let tag;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag') {
      tag = argv[i + 1];
      i += 1;
      if (!tag) throw new Error('--tag 需要提供 tag 值');
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return { tag };
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { tag } = parseArgs(process.argv.slice(2));
  const release = resolveReleaseVersion(readRootPackageVersion(root), tag);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${release.version}\ntag=${release.tag}\nversion_code=${release.versionCode}\n`,
    );
  }
  console.log(`发布版本 ${release.version}，tag ${release.tag}，Android versionCode ${release.versionCode}`);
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
