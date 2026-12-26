/**
 * 响应式结构机检（jsdom 没有布局引擎，只能验证结构与约定）。
 * 真溢出 / 触控尺寸需人工在 375 / 390 / 768 / 1024 / 1440 五档复核。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', 'src');
const SHARED_ONLINE_UI_ROOT = path.resolve(HERE, '..', '..', '..', 'packages', 'ui', 'src', 'online');

/** 递归收集源码文件。 */
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const tsxFiles = files.filter((file) => file.endsWith('.tsx'));
const sharedUiFiles = walk(SHARED_ONLINE_UI_ROOT);
const sharedTsxFiles = sharedUiFiles.filter((file) => file.endsWith('.tsx'));
const cssFiles = sharedUiFiles.filter((file) => file.endsWith('.css'));
const pageTsxFiles = [...tsxFiles, ...sharedTsxFiles];

describe('响应式结构约定', () => {
  it('页面 / 组件不再写内联固定 gridTemplateColumns（统一走 CSS 工具类）', () => {
    const offenders = pageTsxFiles.filter((file) =>
      /gridTemplateColumns\s*:/.test(readFileSync(file, 'utf8')),
    );
    expect(offenders.map((file) => path.relative(path.join(HERE, '..', '..', '..'), file))).toEqual([]);
  });

  it('所有 <table> 都包在 .ta-tablewrap 横向滚动容器里', () => {
    for (const file of pageTsxFiles) {
      const source = readFileSync(file, 'utf8');
      const tables = source.match(/<table\b/g) ?? [];
      if (tables.length === 0) continue;
      const wrapped = source.match(/className="ta-tablewrap"[\s\S]{0,240}<table\b/g) ?? [];
      expect(wrapped.length, `${path.relative(path.join(HERE, '..', '..', '..'), file)} 有未包裹的表格`).toBe(tables.length);
    }
  });

  it('全局 CSS 断点只有 768 / 420 两档，并定义统一工具类', () => {
    const css = cssFiles.map((file) => readFileSync(file, 'utf8')).join('\n');
    const breakpoints = [...css.matchAll(/@media\s*\(\s*max-width\s*:\s*([^)]+)\)/g)].map(
      (match) => match[1]!.trim(),
    );
    expect(breakpoints.length).toBeGreaterThanOrEqual(2);
    expect([...new Set(breakpoints)].sort()).toEqual(['420px', '768px']);

    for (const className of [
      '.ta-grid2',
      '.ta-pair',
      '.ta-grid-auto',
      '.ta-tablewrap',
      '.ta-filterbar',
      '.ta-rec__act',
      '.ta-rec__panel',
    ]) {
      expect(css, `global.css 缺少 ${className}`).toContain(className);
    }
    // 窄屏单列：.ta-grid2 / .ta-pair 在 768 断点内改为单列
    const mobile = css.slice(css.indexOf('@media (max-width: 768px)'));
    expect(mobile).toContain('.ta-grid2');
    expect(mobile).toContain('.ta-pair');
  });

  it('响应式不依赖第三方库、不新增页面断点', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    expect(pkg.dependencies?.playwright).toBeUndefined();
    expect(pkg.devDependencies?.playwright).toBeUndefined();
  });

  it('覆盖层首帧不透明、记账抽屉单一滚动且无重复标题栏，防止闪动回归', () => {
    const css = cssFiles.map((file) => readFileSync(file, 'utf8')).join('\n');
    const rule = (selector: string): string => {
      const start = css.indexOf(`${selector}{`);
      if (start < 0) return '';
      const open = start + selector.length;
      return css.slice(open + 1, css.indexOf('}', open));
    };
    // 工作区覆盖层：首帧即不透明且不跑动画，绝不透出底层行程。
    const overlay = rule('.ta-shell.ta-focus-shell.ta-plan-overlay');
    expect(overlay).toContain('opacity: 1');
    expect(overlay).toContain('animation: none');
    expect(css).not.toContain('ta-plan-overlay-fade-in');
    expect(css).not.toContain('ta-plan-tab-panel--switch');
    expect(css).not.toContain('ta-sheet-rise-in');
    const slideIn = css.match(/@keyframes\s+ta-sheet-slide-in\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    expect(slideIn).not.toContain('opacity');

    // 移动记账抽屉：内容容器不滚，由表单 body 单层滚动，底栏固定。
    expect(rule('.ta-expense-drawer .ta-expense-dialog__content.MuiDialogContent-root')).toContain(
      'overflow: hidden',
    );
    expect(rule('.ta-expense-drawer .ta-expense-form')).toContain('height: 100%');
    const expenseBody = rule('.ta-expense-drawer .ta-expense-form__body');
    expect(expenseBody).toContain('overflow-y: auto');
    expect(expenseBody).toContain('scrollbar-width: none');
    expect(rule('.ta-expense-drawer .ta-expense-form__actions')).toContain('flex: none');

    const expenseTab = readFileSync(path.join(SHARED_ONLINE_UI_ROOT, 'pages', 'ExpenseTab.tsx'), 'utf8');
    const mobileStart = expenseTab.indexOf('{isMobile ? (');
    const mobileEnd = expenseTab.indexOf(') : (', mobileStart);
    expect(mobileStart).toBeGreaterThan(-1);
    const mobileDrawer = expenseTab.slice(mobileStart, mobileEnd);
    expect(mobileDrawer).not.toContain('<DialogTitle');
    expect(mobileDrawer).toContain('ta-sheet-handle');
    expect(mobileDrawer).toContain('ta-sr-only');

    // 工作区及覆盖层页面静态装配，不再用 lazy/Suspense 在切 URL 后闪 fallback。
    const planDetail = readFileSync(path.join(SHARED_ONLINE_UI_ROOT, 'pages', 'PlanDetailPage.tsx'), 'utf8');
    expect(planDetail).not.toMatch(/\blazy\(/);
    expect(planDetail).not.toContain('fallback={null}');
  });
});
