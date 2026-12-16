import { describe, expect, it } from 'vitest';
import { parseArgs, resolveApkPath } from '../scripts/device-smoke.mjs';

describe('设备冒烟脚本参数', () => {
  it('默认参数指向 debug APK 与 9222 端口', () => {
    expect(parseArgs([])).toEqual({
      serial: '',
      port: 9222,
      apk: 'apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk',
      install: false,
      write: false,
      lifecycle: false,
    });
  });

  it('支持指定设备、端口、写检查与生命周期检查，并拒绝非法端口', () => {
    expect(parseArgs(['--serial', 'emulator-7400', '--port', '9333', '--install', '--write', '--lifecycle'])).toMatchObject({
      serial: 'emulator-7400',
      port: 9333,
      install: true,
      write: true,
      lifecycle: true,
    });
    expect(() => parseArgs(['--port', '0'])).toThrow('--port');
  });

  it('APK 相对路径从仓库根目录解析，绝对路径保持原样', () => {
    expect(resolveApkPath('apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk')).toMatch(
      /[\\/]apps[\\/]mobile[\\/]android[\\/]app[\\/]build[\\/]outputs[\\/]apk[\\/]debug[\\/]app-debug\.apk$/,
    );
    expect(resolveApkPath('C:/tmp/app-debug.apk')).toBe('C:/tmp/app-debug.apk');
  });
});
