import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = readFileSync(resolve(process.cwd(), 'scripts', 'layout-smoke.mjs'), 'utf8');
const packageJson = JSON.parse(
  readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
) as { scripts: Record<string, string> };

describe('Android 宿主布局冒烟脚本约束', () => {
  it('注册为独立脚本并限制在模拟器运行', () => {
    expect(packageJson.scripts['layout:smoke']).toBe('node scripts/layout-smoke.mjs');
    expect(script).toContain("getprop', 'ro.kernel.qemu");
    expect(script).toContain('布局冒烟仅允许在模拟器运行');
  });

  it('覆盖竖屏与横屏的安全区、44px 触控目标和横向溢出断言', () => {
    for (const name of [
      '竖屏无横向溢出',
      '竖屏顶栏预留顶部安全区',
      '竖屏底部导航预留底部安全区',
      '竖屏触控目标不小于 44px',
      '地图浮层触控目标不小于 44px',
      '横屏无横向溢出',
      '横屏顶栏预留顶部与侧边安全区',
      '横屏触控目标不小于 44px',
    ]) {
      expect(script).toContain(name);
    }
    expect(script).toContain('under44');
    expect(script).toContain('[role="button"]:not(.spot-link)');
  });

  it('导入固定样例行程后验证地图降级与软键盘 visualViewport', () => {
    expect(script).toContain('reference-sample.json');
    expect(script).toContain('[data-testid="import-file"]');
    expect(script).toContain('[data-testid="inbox-adopt"]');
    expect(script).toContain('[data-testid="trip-map-overlay"]');
    expect(script).toContain('[data-testid="map-sketch"]');
    expect(script).toContain('amap|qq\\\\.com|openstreetmap');
    expect(script).toContain('show_ime_with_hard_keyboard');
    expect(script).toContain('visualViewport');
    expect(script).toContain('软键盘弹出时输入框仍在可视区域内');
    expect(script).toContain('收起软键盘后布局恢复');
  });
});
