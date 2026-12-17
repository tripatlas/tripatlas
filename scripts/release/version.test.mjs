import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAndroidVersionCode,
  parseVersion,
  resolveReleaseVersion,
  versionFromTag,
} from './version.mjs';

test('parseVersion 接受普通版本与预发布版本', () => {
  assert.deepEqual(parseVersion('0.1.0'), { version: '0.1.0', major: 0, minor: 1, patch: 0 });
  assert.deepEqual(parseVersion('1.2.3-rc.1'), {
    version: '1.2.3-rc.1',
    major: 1,
    minor: 2,
    patch: 3,
  });
  assert.equal(parseVersion('2.0.0+build.7').version, '2.0.0+build.7');
});

test('parseVersion 拒绝非法版本', () => {
  for (const value of ['', '1.0', 'v1.0.0', '1.0.0.0', '01.0.0', 'abc']) {
    assert.throws(() => parseVersion(value), /语义化版本/);
  }
});

test('versionFromTag 只接受 v 前缀 tag', () => {
  assert.equal(versionFromTag('v1.2.3'), '1.2.3');
  assert.equal(versionFromTag('v0.2.0-rc.1'), '0.2.0-rc.1');
  assert.throws(() => versionFromTag('1.2.3'), /必须以 v 开头/);
  assert.throws(() => versionFromTag('release-1.2.3'), /必须以 v 开头/);
});

test('computeAndroidVersionCode 按 主*1000000+次*1000+修订 计算并拒绝越界', () => {
  assert.equal(computeAndroidVersionCode('0.1.0'), 1000);
  assert.equal(computeAndroidVersionCode('1.2.3'), 1_002_003);
  assert.equal(computeAndroidVersionCode('0.1.0-rc.1'), 1000);
  assert.throws(() => computeAndroidVersionCode('1.1000.0'), /不超过 999/);
  assert.throws(() => computeAndroidVersionCode('1.0.1000'), /不超过 999/);
});

test('resolveReleaseVersion 校验 tag 与 package.json 版本一致', () => {
  assert.deepEqual(resolveReleaseVersion('0.1.0', 'v0.1.0'), {
    version: '0.1.0',
    tag: 'v0.1.0',
    versionCode: 1000,
  });
  assert.deepEqual(resolveReleaseVersion('0.1.0'), {
    version: '0.1.0',
    tag: 'v0.1.0',
    versionCode: 1000,
  });
  assert.throws(() => resolveReleaseVersion('0.1.0', 'v0.2.0'), /不一致/);
  assert.throws(() => resolveReleaseVersion('0.1.0', '0.1.0'), /必须以 v 开头/);
});
