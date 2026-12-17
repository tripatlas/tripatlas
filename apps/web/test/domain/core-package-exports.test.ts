/**
 * 内部领域包链接可解析性门禁。
 *
 * 工作区内部包通过 package.json exports 直接指向 TypeScript 源码；
 * 本测试确保入口能被 Web 端解析到真实包，且每个子路径目标文件都存在。
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const require_ = createRequire(import.meta.url);

const CORE_ROOT = dirname(require_.resolve('@tripatlas/core/package.json'));

describe('内部领域包链接与导出目标', () => {
  it('@tripatlas/core 能从 apps/web 解析到真实包', () => {
    expect(existsSync(CORE_ROOT)).toBe(true);
    const pkg = JSON.parse(readFileSync(resolve(CORE_ROOT, 'package.json'), 'utf8')) as {
      name: string;
    };
    expect(pkg.name).toBe('@tripatlas/core');
  });

  it('exports 里声明的每个子路径目标文件都存在', () => {
    const pkg = JSON.parse(readFileSync(resolve(CORE_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, { types?: string; default?: string } | string>;
    };

    const missing: string[] = [];
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (subpath === '.' || subpath === './package.json') continue;
      const rel = typeof target === 'string' ? target : (target.types ?? target.default ?? '');
      const file = resolve(CORE_ROOT, rel);
      if (!existsSync(file)) missing.push(`${subpath} → ${rel}`);
    }
    expect(missing, `exports 子路径目标缺失：\n${missing.join('\n')}`).toEqual([]);
  });
});
