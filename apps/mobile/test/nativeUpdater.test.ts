import { describe, expect, it, vi } from 'vitest';
import { createNativeAppUpdatePort, type NativeUpdaterBridge } from '../src/adapters/appUpdate.js';

const EXPECTED_SHA = 'a'.repeat(64);
const DOWNLOAD_REQUEST = {
  url: 'https://github.com/example/tripatlas/releases/download/v1.2.3/app.apk',
  fileName: 'tripatlas-update-1002003.apk',
  expectedSha256: EXPECTED_SHA,
  expectedSize: 2048,
  maxBytes: 4096,
  timeoutMs: 15_000,
  allowedHosts: ['github.com'],
};

function fakeBridge(overrides: Partial<NativeUpdaterBridge>): Partial<NativeUpdaterBridge> {
  return {
    getAppInfo: vi.fn(),
    probe: vi.fn(),
    fetchText: vi.fn(),
    canRequestPackageInstalls: vi.fn(),
    openInstallPermissionSettings: vi.fn(),
    removeDownload: vi.fn(async () => undefined),
    addListener: vi.fn(),
    ...overrides,
  };
}

describe('移动端原生更新适配器', () => {
  it('下载成功后安装时回传已校验的预期哈希供原生层复核缓存 APK', async () => {
    const downloadApk = vi.fn(async () => ({
      fileRef: 'tripatlas-update-1002003.apk',
      sha256: EXPECTED_SHA.toUpperCase(),
      size: 2048,
    }));
    const installApk = vi.fn(async () => undefined);
    const port = createNativeAppUpdatePort(fakeBridge({ downloadApk, installApk }));

    const result = await port.downloadApk(DOWNLOAD_REQUEST);
    expect(result).toEqual({ fileRef: 'tripatlas-update-1002003.apk', sha256: EXPECTED_SHA, size: 2048 });
    expect(downloadApk).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSha256: EXPECTED_SHA,
        allowedHosts: ['github.com'],
        maxBytes: 4096,
        timeoutMs: 15_000,
      }),
    );

    await port.installApk('tripatlas-update-1002003.apk');
    expect(installApk).toHaveBeenCalledWith({
      fileRef: 'tripatlas-update-1002003.apk',
      expectedSha256: EXPECTED_SHA,
    });
  });

  it('未通过下载校验或已清理的安装包不会回传预期哈希，安装由原生层拒绝', async () => {
    const downloadApk = vi.fn(async () => {
      throw new Error('CHECKSUM_MISMATCH: 安装包校验失败');
    });
    const installApk = vi.fn(async () => undefined);
    const removeDownload = vi.fn(async () => undefined);
    const port = createNativeAppUpdatePort(fakeBridge({ downloadApk, installApk, removeDownload }));

    await expect(port.downloadApk(DOWNLOAD_REQUEST)).rejects.toMatchObject({
      message: '安装包校验失败',
      code: 'CHECKSUM_MISMATCH',
    });
    await port.installApk('tripatlas-update-1002003.apk');
    expect(installApk).toHaveBeenLastCalledWith({ fileRef: 'tripatlas-update-1002003.apk' });

    const verifiedDownload = vi.fn(async () => ({
      fileRef: 'tripatlas-update-1002003.apk',
      sha256: EXPECTED_SHA,
      size: 2048,
    }));
    const verifiedPort = createNativeAppUpdatePort(
      fakeBridge({ downloadApk: verifiedDownload, installApk, removeDownload }),
    );
    await verifiedPort.downloadApk(DOWNLOAD_REQUEST);
    await verifiedPort.removeDownload('tripatlas-update-1002003.apk');
    expect(removeDownload).toHaveBeenCalledWith({ fileRef: 'tripatlas-update-1002003.apk' });
    await verifiedPort.installApk('tripatlas-update-1002003.apk');
    expect(installApk).toHaveBeenLastCalledWith({ fileRef: 'tripatlas-update-1002003.apk' });
  });

  it('保留原生安装权限错误码供控制器打开授权设置', async () => {
    const port = createNativeAppUpdatePort(
      fakeBridge({
        installApk: vi.fn(async () => {
          throw new Error('PERMISSION_REQUIRED: 需要允许安装未知来源应用');
        }),
      }),
    );
    await expect(port.installApk('tripatlas-update-1002003.apk')).rejects.toMatchObject({
      message: '需要允许安装未知来源应用',
      code: 'PERMISSION_REQUIRED',
    });
  });
});
