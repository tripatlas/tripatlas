import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildReleaseManifest,
  LATEST_APK_ALIAS,
  MANIFEST_FILE_NAME,
  prepareReleaseAssets,
  PROBE_FILE_NAME,
  PROBE_SIZE,
  renderProbeBytes,
} from './manifest.mjs';

function tempAssets() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-release-'));
  writeFileSync(path.join(dir, 'tripatlas-0.2.0.apk'), Buffer.from('fake-apk-bytes'));
  return dir;
}

test('renderProbeBytes 生成确定性的固定大小探测文件', () => {
  const first = renderProbeBytes(1024);
  const second = renderProbeBytes(1024);
  assert.equal(first.length, 1024);
  assert.equal(PROBE_SIZE, 64 * 1024);
  assert.deepEqual(first, second);
  assert.throws(() => renderProbeBytes(0), /正整数/);
});

test('prepareReleaseAssets 生成别名 APK、探测文件与 latest.json', () => {
  const dir = tempAssets();
  try {
    const manifest = prepareReleaseAssets({
      assetsDir: dir,
      version: '0.2.0',
      tag: 'v0.2.0',
      repository: 'tripatlas/tripatlas',
      releasedAt: '2026-01-01T00:00:00.000Z',
    });
    const expectedSha = createHash('sha256').update('fake-apk-bytes').digest('hex');
    assert.deepEqual(readFileSync(path.join(dir, LATEST_APK_ALIAS)), Buffer.from('fake-apk-bytes'));
    assert.equal(readFileSync(path.join(dir, PROBE_FILE_NAME)).length, PROBE_SIZE);
    const written = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE_NAME), 'utf8'));
    assert.deepEqual(written, manifest);
    assert.equal(manifest.version, '0.2.0');
    assert.equal(manifest.versionCode, 200_999);
    assert.equal(manifest.releasedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(manifest.artifacts.length, 1);
    const [artifact] = manifest.artifacts;
    assert.equal(artifact.platform, 'android');
    assert.equal(artifact.kind, 'apk');
    assert.equal(artifact.fileName, 'tripatlas-0.2.0.apk');
    assert.equal(artifact.sha256, expectedSha);
    assert.equal(artifact.size, 14);
    assert.equal(artifact.url, 'https://github.com/tripatlas/tripatlas/releases/download/v0.2.0/tripatlas-0.2.0.apk');
    assert.equal(artifact.aliasUrl, 'https://github.com/tripatlas/tripatlas/releases/download/v0.2.0/tripatlas-latest.apk');
    assert.equal(manifest.notesUrl, 'https://github.com/tripatlas/tripatlas/releases/tag/v0.2.0');
    assert.equal(manifest.probe.url, 'https://github.com/tripatlas/tripatlas/releases/download/v0.2.0/probe.bin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缺少 APK 产物时拒绝生成清单', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tripatlas-release-'));
  try {
    assert.throws(
      () => prepareReleaseAssets({ assetsDir: dir, version: '0.2.0' }),
      /缺少 Android 发布产物/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildReleaseManifest 校验版本号并支持自定义仓库', () => {
  const dir = tempAssets();
  try {
    const manifest = buildReleaseManifest({
      version: '0.2.0',
      tag: 'v0.2.0',
      repository: 'example/mirror-source',
      releasedAt: '2026-01-01T00:00:00.000Z',
      apkFile: path.join(dir, 'tripatlas-0.2.0.apk'),
    });
    assert.match(manifest.artifacts[0].url, /^https:\/\/github\.com\/example\/mirror-source\/releases\/download\/v0\.2\.0\//);
    assert.throws(
      () =>
        buildReleaseManifest({
          version: 'bad',
          tag: 'v0.1.0',
          repository: 'tripatlas/tripatlas',
          releasedAt: '2026-01-01T00:00:00.000Z',
          apkFile: path.join(dir, 'tripatlas-0.2.0.apk'),
        }),
      /语义化版本/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
