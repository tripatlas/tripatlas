/**
 * 发布版本校验与 Android versionCode 计算。
 *
 * 版本号唯一来源是仓库根 package.json；tag 使用 `v<version>`，
 * Android versionName 直接使用该版本；versionCode 编码为
 * `主版本 * 10_000_000 + 次版本 * 100_000 + 修订版本 * 1_000 + 预发布序号`：
 * 正式版预发布序号固定为 999，预发布按 alpha < beta < rc < 正式版递增，
 * 保证同一版本重复构建得到相同 versionCode，且按 semver 顺序严格递增。
 */
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ANDROID_VERSION_CODE_MAX = 2_100_000_000;
const ANDROID_MINOR_PATCH_MAX = 99;
const PRERELEASE_TRACKS = Object.freeze({ alpha: 1, beta: 2, rc: 3 });
const PRERELEASE_SEQUENCE_MAX = 99;
const STABLE_PRERELEASE_RANK = 999;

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

function computePrereleaseRank(version) {
  const withoutBuild = version.split('+')[0];
  const dashIndex = withoutBuild.indexOf('-');
  if (dashIndex === -1) return STABLE_PRERELEASE_RANK;
  const tokens = withoutBuild.slice(dashIndex + 1).split('.');
  const track = PRERELEASE_TRACKS[tokens[0]];
  if (!track || tokens.length > 2) {
    throw new Error(`Android versionCode 仅支持 alpha、beta、rc 预发布标识：${version}`);
  }
  const rawSequence = tokens[1];
  if (rawSequence !== undefined && !/^(0|[1-9]\d*)$/.test(rawSequence)) {
    throw new Error(`Android versionCode 预发布序号必须为非负整数：${version}`);
  }
  const sequence = rawSequence === undefined ? 0 : Number(rawSequence);
  if (sequence > PRERELEASE_SEQUENCE_MAX) {
    throw new Error(`Android versionCode 预发布序号不超过 ${PRERELEASE_SEQUENCE_MAX}：${version}`);
  }
  return track * 100 + sequence;
}

export function computeAndroidVersionCode(version) {
  const { major, minor, patch } = parseVersion(version);
  if (minor > ANDROID_MINOR_PATCH_MAX || patch > ANDROID_MINOR_PATCH_MAX) {
    throw new Error(`Android versionCode 换算要求次版本与修订版本均不超过 ${ANDROID_MINOR_PATCH_MAX}：${version}`);
  }
  const prereleaseRank = computePrereleaseRank(version);
  const versionCode = major * 10_000_000 + minor * 100_000 + patch * 1_000 + prereleaseRank;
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
