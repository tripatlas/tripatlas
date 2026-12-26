import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHarness, type Harness } from './helpers/harness.js';

const FINGERPRINT_A = 'ab'.repeat(32);
const FINGERPRINT_B = 'cd'.repeat(32);
const FINGERPRINT_A_COLON = Array.from({ length: 32 }, () => 'AB').join(':');

describe('Android App Links HTTP 端点', () => {
  let unconfigured: Harness;
  let configured: Harness;

  beforeAll(async () => {
    unconfigured = await createHarness();
    configured = await createHarness({
      config: {
        androidAppLinkPackageName: 'com.example.tripatlas',
        androidAppLinkCertSha256: [FINGERPRINT_A_COLON, 'not-a-fingerprint', FINGERPRINT_B],
      },
    });
  });

  afterAll(async () => {
    await unconfigured?.cleanup();
    await configured?.cleanup();
  });

  it('未配置有效指纹时 assetlinks.json 返回 404', async () => {
    const response = await unconfigured.request().get('/.well-known/assetlinks.json');
    expect(response.status).toBe(404);
  });

  it('配置有效指纹时输出归一化后的 Digital Asset Links（不限制请求 Host）', async () => {
    for (const host of ['trip.example.com', 'selfhosted.example.org']) {
      const response = await configured
        .request()
        .get('/.well-known/assetlinks.json')
        .set('Host', host);
      expect(response.status).toBe(200);
      expect(String(response.headers['content-type'])).toContain('application/json');
      expect(String(response.headers['cache-control'])).toContain('max-age=300');
      expect(response.body).toEqual([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.example.tripatlas',
            sha256_cert_fingerprints: [FINGERPRINT_A, FINGERPRINT_B],
          },
        },
      ]);
    }
  });

  it('/app/open 返回安全转义的 App Link 落地页', async () => {
    const response = await unconfigured
      .request()
      .get(
        '/app/open?code=tth_abcdefgh1234&server=https%3A%2F%2Ftri.example.com%2F%3C%2Fscript%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E',
      )
      .set('Accept', 'text/html');
    expect(response.status).toBe(200);
    expect(String(response.headers['content-type'])).toContain('text/html');
    expect(String(response.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text).toContain('data-testid="app-open-link"');
    expect(response.text).toContain('tripatlas://open?code=tth_abcdefgh1234');
    expect(response.text).not.toContain('</script><script>alert(1)</script>');
  });
});
