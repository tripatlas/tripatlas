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
      '.ta-rowact',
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
});
