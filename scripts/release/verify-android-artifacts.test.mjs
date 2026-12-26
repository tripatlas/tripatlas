import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeCertSha256,
  parseApkBadging,
  parseApksignerCertDigests,
  verifyAndroidReleaseArtifact,
} from './verify-android-artifacts.mjs';

const CERT_SHA256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const APKSIGNER_OUTPUT = `Verifies
Verified using v2 scheme (APK Signature Scheme v2): true
Signer #1 certificate DN: CN=CI,OU=Test,O=TripAtlas,L=CI,ST=CI,C=CN
Signer #1 certificate SHA-256 digest: ${CERT_SHA256}
Signer #1 certificate SHA-1 digest: 0123456789abcdef0123456789abcdef01234567
`;

const BADGING_OUTPUT = `package: name='com.tripatlas.app' versionCode='10203999' versionName='1.2.3' platformBuildVersionName='16' platformBuildVersionCode='36' compileSdkVersion='36' compileSdkVersionCodename='16'
sdkVersion:'26'
targetSdkVersion:'37'
`;

test('normalizeCertSha256 接受大小写、冒号与 SHA-256 前缀并拒绝非法值', () => {
  const colonSeparated = CERT_SHA256.match(/../g).join(':').toUpperCase();
  assert.equal(normalizeCertSha256(colonSeparated), CERT_SHA256);
  assert.equal(normalizeCertSha256(`SHA-256: ${colonSeparated}`), CERT_SHA256);
  assert.throws(() => normalizeCertSha256(''), /格式无效/);
  assert.throws(() => normalizeCertSha256('abcd'), /格式无效/);
  assert.throws(() => normalizeCertSha256('z'.repeat(64)), /格式无效/);
});

test('解析 apksigner 证书指纹与 aapt2 versionName/versionCode', () => {
  assert.deepEqual(parseApksignerCertDigests(APKSIGNER_OUTPUT), [CERT_SHA256]);
  assert.deepEqual(parseApkBadging(BADGING_OUTPUT), {
    packageName: 'com.tripatlas.app',
    versionCode: 10203999,
    versionName: '1.2.3',
  });
  assert.throws(() => parseApksignerCertDigests('Signer #1 certificate DN: CN=CI'), /未从 apksigner/);
  assert.throws(() => parseApkBadging("package: name='com.tripatlas.app'"), /未从 aapt2/);
});

test('verifyAndroidReleaseArtifact 通过匹配的指纹与版本，并拒绝任一不匹配', () => {
  const base = {
    apksignerOutput: APKSIGNER_OUTPUT,
    badgingOutput: BADGING_OUTPUT,
    expectedCertSha256: CERT_SHA256,
    expectedVersionName: '1.2.3',
    expectedVersionCode: '10203999',
  };
  assert.deepEqual(verifyAndroidReleaseArtifact(base), {
    packageName: 'com.tripatlas.app',
    versionName: '1.2.3',
    versionCode: 10203999,
    certSha256: CERT_SHA256,
  });
  assert.throws(
    () => verifyAndroidReleaseArtifact({ ...base, expectedCertSha256: 'f'.repeat(64) }),
    /签名证书 SHA-256 指纹不匹配/,
  );
  assert.throws(
    () => verifyAndroidReleaseArtifact({ ...base, expectedVersionName: '1.2.4' }),
    /versionName 不匹配/,
  );
  assert.throws(
    () => verifyAndroidReleaseArtifact({ ...base, expectedVersionCode: '10204000' }),
    /versionCode 不匹配/,
  );
  assert.throws(
    () =>
      verifyAndroidReleaseArtifact({
        ...base,
        apksignerOutput: `${APKSIGNER_OUTPUT}Signer #2 certificate SHA-256 digest: ${'a'.repeat(64)}\n`,
      }),
    /只包含一组签名证书/,
  );
});
