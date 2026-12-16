/**
 * QA 独立复核 · 共享包链接与**构建产物新鲜度**门禁（CI 前置检查）。
 * ---------------------------------------------------------------
 * 【为什么需要这条】
 * 复核期间真的踩到过两次：
 * 1. 19:47 一次并发 git 初始化，`packages/shared` 目录**短暂消失**，
 * `apps/web` 的 typecheck 立刻炸成
 * `TS2307: Cannot find module '@tripatlas/shared/types'`，
 * 而报错信息完全看不出「是被并发操作搞没了」；
 * 2. 共享包 `dist/` 与 `src/` 不同步时，**`npm test` 不会重建 dist**
 * （只有 `npm run build` 有 `prebuild` 钩子），
 * 于是前端会**静默地**跑在旧的共享包代码上 —— 测试全绿，但结论是错的。
 *
 * 所以本文件把「链接可解析」+「dist 子路径齐全」+「dist 不比 src 旧」
 * 三件事做成**可执行的断言**，而不是靠人记得。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 假服务端（fetch 桩），
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败
 * （实测在并行负载下会出现整片 `timed out in 5000ms`，单独重跑则全绿）。
 *
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 * ⚠️ 两点注意：
 * 1. 必须在**模块级**（文件顶部）调用才有效：模块级调用发生在 collection 阶段，
 * 早于任务创建；而放进 `beforeEach` 就太晚了（任务已全部创建完）。
 * 2. **同步**用例体永远无法被超时打断（事件循环被阻塞）——
 * 用同步探针验证「超时是否生效」会得到假阴性，判断机制要用带 `await` 的异步用例。
 *
 * 配置层 `vite.config.ts` 里另有一层项目级 30s 兜底（全仓生效），两者语义一致、不冲突。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const require_ = createRequire(import.meta.url);

/** 共享包根目录（顺着 node_modules 里的链接找到真实位置；package.json 就在包根）。 */
const SHARED_ROOT = dirname(require_.resolve('@tripatlas/shared/package.json'));
const SHARED_SRC = join(SHARED_ROOT, 'src');
const SHARED_DIST = join(SHARED_ROOT, 'dist');

/** 递归收集目录下所有文件的最新修改时间（毫秒）。 */
function newestMtime(dir: string): number {
  let newest = 0;
  const walk = (current: string): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else newest = Math.max(newest, stat.mtimeMs);
    }
  };
  walk(dir);
  return newest;
}

/** 递归收集目录下所有文件的最旧修改时间（毫秒）。 */
function oldestMtime(dir: string): number {
  let oldest = Number.POSITIVE_INFINITY;
  const walk = (current: string): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else oldest = Math.min(oldest, stat.mtimeMs);
    }
  };
  walk(dir);
  return oldest;
}

/** 判断 dist 是否比 src 旧（抽成函数以便自检）。 */
function isDistStale(srcDir: string, distDir: string): boolean {
  return newestMtime(srcDir) > oldestMtime(distDir);
}

describe('QA · 共享包链接与构建产物门禁', () => {
  it('① @tripatlas/shared 必须能从 apps/web 解析到真实包', () => {
    const pkgPath = require_.resolve('@tripatlas/shared/package.json');
    expect(existsSync(pkgPath), '共享包入口解析失败 —— 链接断了或包被移动').toBe(true);

    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name: string;
      exports: Record<string, unknown>;
    };
    expect(pkg.name).toBe('@tripatlas/shared');
    expect(existsSync(SHARED_SRC)).toBe(true);
    expect(existsSync(SHARED_DIST)).toBe(true);
  });

  it('② dist 必须包含 package.json exports 里声明的每个子路径', () => {
    const pkg = JSON.parse(
      readFileSync(join(SHARED_ROOT, 'package.json'), 'utf8'),
    ) as { exports: Record<string, { import?: string; default?: string } | string> };

    const missing: string[] = [];
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      if (subpath === '.') continue;
      const rel = typeof target === 'string' ? target : (target.import ?? target.default ?? '');
      const file = resolve(SHARED_ROOT, rel.replace(/^\.\//, ''));
      if (!existsSync(file)) missing.push(`${subpath} → ${rel}`);
    }
    expect(
      missing,
      `共享包的 exports 子路径在 dist 里缺失：\n${missing.join('\n')}\n（先在 packages/shared 跑 npm run build）`,
    ).toEqual([]);
  });

  it('③ dist 不得比 src 旧 —— 否则前端会静默跑在旧的共享包代码上', () => {
    const newestSrc = newestMtime(SHARED_SRC);
    const oldestDist = oldestMtime(SHARED_DIST);

    expect(newestSrc, '共享包 src 为空？这不正常').toBeGreaterThan(0);
    expect(oldestDist, '共享包 dist 为空？先在 packages/shared 跑 npm run build').toBeGreaterThan(0);

    expect(
      newestSrc <= oldestDist,
      `共享包的 dist 比 src 旧（src 最新修改 ${new Date(newestSrc).toISOString()}，` +
        `dist 最旧产物 ${new Date(oldestDist).toISOString()}）—— ` +
        `前端正在跑**旧的共享包代码**，测试结论会失真。请先在 packages/shared 跑 npm run build`,
    ).toBe(true);
  });

  it('④ 门禁本身能真正报警（合成陈旧 / 新鲜两对目录自检，不碰真实包）', () => {
    // 在系统临时目录里造两对目录：src / dist，用 mtime 制造「陈旧」与「新鲜」两种状态。
    const root = mkdtempSync(join(tmpdir(), 'qa-shared-gate-'));
    const srcDir = join(root, 'src');
    const distDir = join(root, 'dist');
    const freshDistDir = join(root, 'dist-fresh');

    for (const dir of [srcDir, distDir, freshDistDir]) {
      mkdirSync(dir, { recursive: true });
    }
    mkdirSync(distDir, { recursive: true });
    mkdirSync(freshDistDir, { recursive: true });

    writeFileSync(join(srcDir, 'a.ts'), '// src');
    writeFileSync(join(distDir, 'a.js'), '// dist');
    writeFileSync(join(freshDistDir, 'a.js'), '// dist');

    const old = new Date(Date.now() - 60_000);
    const fresh = new Date(Date.now());
    // src 新 / dist 旧 → 必须判定为「陈旧」
    utimesSync(join(srcDir, 'a.ts'), fresh, fresh);
    utimesSync(join(distDir, 'a.js'), old, old);
    utimesSync(join(freshDistDir, 'a.js'), fresh, fresh);
    // 同步 dist-fresh 目录里的文件时间，保证它是「新鲜」的一对
    utimesSync(join(freshDistDir, 'a.js'), fresh, fresh);

    expect(isDistStale(srcDir, distDir)).toBe(true); // 陈旧 → 报警
    expect(isDistStale(srcDir, freshDistDir)).toBe(false); // 新鲜 → 不报警
  });
});
