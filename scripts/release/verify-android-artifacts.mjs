/**
 * 校验 Android Release APK 的签名证书 SHA-256 指纹与 versionName/versionCode。
 *
 * 指纹期望值由 workflow 传入：正式发布来自仓库变量，演练模式来自临时测试证书；
 * 版本期望值来自 scripts/release/version.mjs。任一不匹配即失败。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function normalizeCertSha256(value) {
  const raw = String(value ?? '').trim();
  const cleaned = raw.replace(/^sha-?256:/i, '').replace(/[\s:]/g, '').toLowerCase();
  if (!SHA256_PATTERN.test(cleaned)) {
    throw new Error(`签名证书 SHA-256 指纹格式无效：${raw || '（空）'}`);
  }
  return cleaned;
}

export function parseApksignerCertDigests(output) {
  const text = String(output ?? '');
  const digests = [];
  for (const match of text.matchAll(/Signer\s+#\d+\s+certificate\s+SHA-256\s+digest:\s*([0-9A-Fa-f:]+)/g)) {
    const digest = normalizeCertSha256(match[1]);
    if (!digests.includes(digest)) digests.push(digest);
  }
  if (digests.length === 0) {
    throw new Error('未从 apksigner 输出中解析到签名证书 SHA-256 指纹');
  }
  return digests;
}

export function parseApkBadging(output) {
  const match = /^package:\s+name='([^']*)'\s+versionCode='([^']*)'\s+versionName='([^']*)'/m.exec(
    String(output ?? ''),
  );
  if (!match) {
    throw new Error('未从 aapt2 输出中解析到 package versionCode/versionName');
  }
  if (!/^[1-9]\d*$/.test(match[2])) {
    throw new Error(`aapt2 输出的 versionCode 非法：${match[2] || '（空）'}`);
  }
  if (!match[3]) {
    throw new Error('aapt2 输出的 versionName 为空');
  }
  return { packageName: match[1], versionCode: Number(match[2]), versionName: match[3] };
}

export function verifyAndroidReleaseArtifact(input) {
  const expectedCertSha256 = normalizeCertSha256(input.expectedCertSha256);
  const expectedVersionName = String(input.expectedVersionName ?? '').trim();
  const expectedVersionCode = Number(input.expectedVersionCode);
  if (!expectedVersionName) {
    throw new Error('缺少期望的 versionName');
  }
  if (!Number.isInteger(expectedVersionCode) || expectedVersionCode < 1) {
    throw new Error(`期望的 versionCode 非法：${input.expectedVersionCode}`);
  }

  const digests = parseApksignerCertDigests(input.apksignerOutput);
  if (digests.length !== 1) {
    throw new Error(`APK 应只包含一组签名证书，实际解析到 ${digests.length} 组`);
  }
  if (digests[0] !== expectedCertSha256) {
    throw new Error(`APK 签名证书 SHA-256 指纹不匹配：期望 ${expectedCertSha256}，实际 ${digests[0]}`);
  }

  const badging = parseApkBadging(input.badgingOutput);
  if (badging.versionName !== expectedVersionName) {
    throw new Error(`APK versionName 不匹配：期望 ${expectedVersionName}，实际 ${badging.versionName}`);
  }
  if (badging.versionCode !== expectedVersionCode) {
    throw new Error(`APK versionCode 不匹配：期望 ${expectedVersionCode}，实际 ${badging.versionCode}`);
  }
  return {
    packageName: badging.packageName,
    versionName: badging.versionName,
    versionCode: badging.versionCode,
    certSha256: digests[0],
  };
}

function parseArgs(argv) {
  const result = {};
  const valueOptions = new Map([
    ['--apk', 'apk'],
    ['--build-tools', 'buildTools'],
    ['--apksigner', 'apksigner'],
    ['--aapt2', 'aapt2'],
    ['--expected-cert-sha256', 'expectedCertSha256'],
    ['--expected-version-name', 'expectedVersionName'],
    ['--expected-version-code', 'expectedVersionCode'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const key = valueOptions.get(arg);
    if (!key) throw new Error(`未知参数：${arg}`);
    const value = argv[i + 1];
    if (!value) throw new Error(`${arg} 需要提供值`);
    result[key] = value;
    i += 1;
  }
  return result;
}

function runTool(command, args, label) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`无法执行 ${label}：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
    throw new Error(`${label} 校验失败（退出码 ${result.status}）：${detail}`);
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.apk || !args.expectedCertSha256 || !args.expectedVersionName || !args.expectedVersionCode) {
    throw new Error(
      '用法：node scripts/release/verify-android-artifacts.mjs --apk <apk> --build-tools <目录> --expected-cert-sha256 <指纹> --expected-version-name <版本> --expected-version-code <versionCode>',
    );
  }
  const apksigner = args.apksigner || (args.buildTools ? path.join(args.buildTools, 'apksigner') : undefined);
  const aapt2 = args.aapt2 || (args.buildTools ? path.join(args.buildTools, 'aapt2') : undefined);
  if (!apksigner || !aapt2) {
    throw new Error('需要提供 --build-tools，或同时提供 --apksigner 与 --aapt2');
  }
  const apksignerOutput = runTool(apksigner, ['verify', '--verbose', '--print-certs', args.apk], 'apksigner');
  const badgingOutput = runTool(aapt2, ['dump', 'badging', args.apk], 'aapt2');
  const verified = verifyAndroidReleaseArtifact({
    apksignerOutput,
    badgingOutput,
    expectedCertSha256: args.expectedCertSha256,
    expectedVersionName: args.expectedVersionName,
    expectedVersionCode: args.expectedVersionCode,
  });
  console.log(
    `Android 发布包校验通过：${verified.packageName} ${verified.versionName}（${verified.versionCode}），证书 SHA-256 ${verified.certSha256}`,
  );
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
