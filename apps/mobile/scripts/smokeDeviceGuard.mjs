/**
 * 冒烟脚本设备安全守卫。
 *
 * 安装 APK、清空应用数据、写入设备文件等破坏性操作默认只允许在模拟器执行
 * （`ro.kernel.qemu=1`）；真机必须显式传入 `--allow-real-device`。
 */
export function isEmulatorQemu(qemu) {
  return String(qemu ?? '').trim() === '1';
}

export function assertSmokeDeviceAllowed({ serial, qemu, allowRealDevice = false, action = '设备冒烟操作' }) {
  const normalized = String(qemu ?? '').trim();
  if (isEmulatorQemu(normalized)) return;
  if (allowRealDevice === true) return;
  const device = serial ? `设备 ${serial}` : '当前设备';
  throw new Error(
    `${action}：仅允许在模拟器执行（${device} ro.kernel.qemu=${normalized || '空'}）；真机请显式传入 --allow-real-device`,
  );
}
