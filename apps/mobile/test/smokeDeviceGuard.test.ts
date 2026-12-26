import { describe, expect, it } from 'vitest';

import { parseArgs as parseDeviceSmokeArgs } from '../scripts/device-smoke.mjs';
import { parseArgs as parseLayoutSmokeArgs } from '../scripts/layout-smoke.mjs';
import { parseArgs as parseSyncHttpsSmokeArgs } from '../scripts/sync-https-smoke.mjs';
import { assertSmokeDeviceAllowed, isEmulatorQemu } from '../scripts/smokeDeviceGuard.mjs';

describe('冒烟脚本模拟器守卫', () => {
  it('仅 ro.kernel.qemu=1 视为模拟器', () => {
    expect(isEmulatorQemu('1')).toBe(true);
    expect(isEmulatorQemu(' 1\n')).toBe(true);
    expect(isEmulatorQemu('0')).toBe(false);
    expect(isEmulatorQemu('')).toBe(false);
    expect(isEmulatorQemu(undefined)).toBe(false);
  });

  it('模拟器放行，真机默认拒绝并提示显式开启参数', () => {
    expect(() =>
      assertSmokeDeviceAllowed({ serial: 'emulator-5554', qemu: '1', action: '安装 APK' }),
    ).not.toThrow();
    expect(() =>
      assertSmokeDeviceAllowed({ serial: 'R5CT123', qemu: '0', action: '安装 APK' }),
    ).toThrow(/安装 APK：仅允许在模拟器执行.*R5CT123.*ro\.kernel\.qemu=0.*--allow-real-device/);
    expect(() => assertSmokeDeviceAllowed({ serial: 'R5CT123', qemu: '', action: '安装 APK' })).toThrow(
      /安装 APK：仅允许在模拟器执行.*ro\.kernel\.qemu=空.*--allow-real-device/,
    );
  });

  it('真机显式传入 --allow-real-device 时放行', () => {
    expect(() =>
      assertSmokeDeviceAllowed({ serial: 'R5CT123', qemu: '', allowRealDevice: true, action: '恢复备份写入' }),
    ).not.toThrow();
  });

  it('三个冒烟脚本都支持 --allow-real-device，且默认关闭', () => {
    expect(parseDeviceSmokeArgs([]).allowRealDevice).toBe(false);
    expect(parseDeviceSmokeArgs(['--allow-real-device']).allowRealDevice).toBe(true);
    expect(parseLayoutSmokeArgs([]).allowRealDevice).toBe(false);
    expect(parseLayoutSmokeArgs(['--allow-real-device']).allowRealDevice).toBe(true);
    expect(parseSyncHttpsSmokeArgs([]).allowRealDevice).toBe(false);
    expect(parseSyncHttpsSmokeArgs(['--allow-real-device']).allowRealDevice).toBe(true);
  });
});
