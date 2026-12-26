import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const gradle = readFileSync(resolve(root, 'android/app/build.gradle'), 'utf8');
const manifest = readFileSync(resolve(root, 'android/app/src/main/AndroidManifest.xml'), 'utf8');

describe('Android App Links 构建配置', () => {
  it('Gradle 通过部署参数注入 manifest placeholders，默认不启用 autoVerify', () => {
    expect(gradle).toContain('TRIPATLAS_APP_LINK_HOST');
    expect(gradle).not.toContain('TRIPATLAS_APP_LINK_PATH_PREFIX');
    expect(gradle).toContain('manifestPlaceholders');
    expect(gradle).toContain('appLinkHost: appLinkHost');
    expect(gradle).not.toContain('appLinkPathPrefix');
    expect(gradle).toContain('appLinkAutoVerify: appLinkAutoVerify');
  });

  it('Manifest 声明 HTTPS autoVerify intent-filter 并保留自定义 scheme', () => {
    expect(manifest).toContain('android:autoVerify="${appLinkAutoVerify}"');
    expect(manifest).toContain('android:scheme="https"');
    expect(manifest).toContain('android:host="${appLinkHost}"');
    expect(manifest).toContain('android:pathPrefix="/app/open"');
    expect(manifest).toContain('android:scheme="tripatlas"');
    expect(manifest).toContain('android:host="open"');
  });
});
