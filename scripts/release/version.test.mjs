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

test('computeAndroidVersionCode 按主/次/修订与预发布序号编码并拒绝越界', () => {
  assert.equal(computeAndroidVersionCode('0.1.0'), 100_999);
  assert.equal(computeAndroidVersionCode('1.2.3'), 10_203_999);
  assert.equal(computeAndroidVersionCode('0.1.0-rc.1'), 100_301);
  assert.equal(computeAndroidVersionCode('0.1.0-rc.1'), computeAndroidVersionCode('0.1.0-rc.1'));
  assert.equal(computeAndroidVersionCode('0.1.0+offline.7'), 100_999);
  assert.throws(() => computeAndroidVersionCode('1.100.0'), /不超过 99/);
  assert.throws(() => computeAndroidVersionCode('1.0.100'), /不超过 99/);
  assert.throws(() => computeAndroidVersionCode('210.0.0'), /超出允许范围/);
  assert.throws(() => computeAndroidVersionCode('1.0.0-preview.1'), /alpha、beta、rc/);
  assert.throws(() => computeAndroidVersionCode('1.0.0-rc.100'), /不超过 99/);
});

test('预发布 versionCode 低于同版本正式版且高于前一个补丁版本', () => {
  const codes = [
    computeAndroidVersionCode('0.4.0-alpha.1'),
    computeAndroidVersionCode('0.4.0-beta.1'),
    computeAndroidVersionCode('0.4.0-beta.2'),
    computeAndroidVersionCode('0.4.0-rc.1'),
    computeAndroidVersionCode('0.4.0'),
  ];
  for (let i = 1; i < codes.length; i += 1) {
    assert.ok(codes[i] > codes[i - 1], `${codes[i]} 应大于 ${codes[i - 1]}`);
  }
  assert.ok(computeAndroidVersionCode('0.3.99') < computeAndroidVersionCode('0.4.0-alpha.1'));
  assert.ok(computeAndroidVersionCode('0.4.0') < computeAndroidVersionCode('0.4.1-alpha.1'));
});

test('resolveReleaseVersion 校验 tag 与 package.json 版本一致', () => {
  assert.deepEqual(resolveReleaseVersion('0.1.0', 'v0.1.0'), {
    version: '0.1.0',
    tag: 'v0.1.0',
    versionCode: 100_999,
  });
  assert.deepEqual(resolveReleaseVersion('0.1.0'), {
    version: '0.1.0',
    tag: 'v0.1.0',
    versionCode: 100_999,
  });
  assert.throws(() => resolveReleaseVersion('0.1.0', 'v0.2.0'), /不一致/);
  assert.throws(() => resolveReleaseVersion('0.1.0', '0.1.0'), /必须以 v 开头/);
});
