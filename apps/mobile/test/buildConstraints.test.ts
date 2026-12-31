import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  MOBILE_CHUNK_BUDGET_BYTES,
  MOBILE_TOTAL_JS_BUDGET_BYTES,
  scanBuildDir,
} from '../scripts/check-build.mjs';

function withTempDist(files: Record<string, string>, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-build-scan-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      const full = join(dir, name);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const VALID_SHARED_UI_FILES: Record<string, string> = {
  'index.html': '<div id="root"></div>',
  'assets/index-a.js': 'console.log("ta-shell ta-tabbar"); export const main = "index-entry-longer";',
  'assets/index-a.css': '.ta-shell{min-height:100vh}.ta-tabbar{display:flex}',
  'assets/vendor-react-a.js': 'export const r = 1;',
  'assets/vendor-mui-a.js': 'export const m = 1;',
  'assets/core-a.js': 'export const c = 1;',
  'assets/local-data-a.js': 'export const d = 1;',
};

describe('移动端构建产物约束', () => {
  it('共享 UI 壳层与静态分包合规时通过扫描并统计 JS/CSS 大小（不要求按路由懒加载分片）', () => {
    withTempDist(VALID_SHARED_UI_FILES, (dir) => {
      const result = scanBuildDir(dir);
      expect(result.ok).toBe(true);
      expect(result.violations).toEqual([]);
      expect(result.jsTotalBytes).toBeGreaterThan(0);
      expect(result.largestChunk).toBe('assets/index-a.js');
    });
  });

  it('服务端同步内核混入或缺少共享 UI 壳层时被拒绝', () => {
    withTempDist(
      {
        'assets/index-x.js': 'from "@tripatlas/sync"',
      },
      (dir) => {
        const result = scanBuildDir(dir);
        expect(result.ok).toBe(false);
        const text = result.violations.join('\n');
        expect(text).toContain('同步内核');
        expect(text).toContain('共享 UI 壳层标记');
      },
    );
  });

  it('JS 总大小预算跨静态分包累计且超出即失败', () => {
    const baseJsBytes = Object.entries(VALID_SHARED_UI_FILES)
      .filter(([name]) => name.endsWith('.js'))
      .reduce((sum, [, content]) => sum + Buffer.byteLength(content), 0);
    const splitFiller = (totalBytes: number): Record<string, string> => ({
      'assets/extra-a.js': 'x'.repeat(Math.ceil(totalBytes / 2)),
      'assets/extra-b.js': 'x'.repeat(Math.floor(totalBytes / 2)),
    });
    expect(MOBILE_TOTAL_JS_BUDGET_BYTES).toBe(3_000_000);
    withTempDist(
      {
        ...VALID_SHARED_UI_FILES,
        ...splitFiller(MOBILE_TOTAL_JS_BUDGET_BYTES - baseJsBytes),
      },
      (dir) => {
        const result = scanBuildDir(dir);
        expect(result.ok).toBe(true);
        expect(result.jsTotalBytes).toBe(MOBILE_TOTAL_JS_BUDGET_BYTES);
      },
    );
    withTempDist(
      {
        ...VALID_SHARED_UI_FILES,
        ...splitFiller(MOBILE_TOTAL_JS_BUDGET_BYTES - baseJsBytes + 1),
      },
      (dir) => {
        const result = scanBuildDir(dir);
        expect(result.ok).toBe(false);
        expect(result.violations.some((item: string) => item.includes('JS 总大小超出预算'))).toBe(true);
      },
    );
  });

  it('CSS 总大小预算为 224 KiB，超出即失败', () => {
    const cssBudget = 224 * 1024;
    withTempDist(
      {
        ...VALID_SHARED_UI_FILES,
        'assets/index-a.css': 'x'.repeat(cssBudget - 2),
        'assets/lazy.css': '旅', // UTF-8 占 3 字节，合并计算后超出 1 字节。
      },
      (dir) => {
        const result = scanBuildDir(dir);
        expect(result.ok).toBe(false);
        expect(result.cssTotalBytes).toBe(cssBudget + 1);
        expect(result.violations).toContainEqual(expect.stringMatching(/CSS 总大小超出预算.*超出 1 字节/));
      },
    );
    withTempDist(
      {
        ...VALID_SHARED_UI_FILES,
        'assets/index-a.css': '.ta-shell{min-height:100vh}.ta-tabbar{display:flex}'.padEnd(cssBudget, ' '),
      },
      (dir) => {
        const result = scanBuildDir(dir);
        expect(result.ok).toBe(true);
        expect(result.cssTotalBytes).toBe(cssBudget);
      },
    );
  });

  it('单 chunk 超出预算或缺失构建目录时失败', () => {
    withTempDist({ 'assets/huge.js': 'x'.repeat(32) }, (dir) => {
      const result = scanBuildDir(dir, { maxChunkBytes: 16 });
      expect(result.ok).toBe(false);
      expect(result.violations.some((item: string) => item.includes('JS chunk 超出预算'))).toBe(true);
    });
    const missing = scanBuildDir(join(tmpdir(), 'tripatlas-not-exist-build-dir'));
    expect(missing.ok).toBe(false);
    expect(MOBILE_CHUNK_BUDGET_BYTES).toBeGreaterThan(500_000);
  });
});
