import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  MOBILE_CHUNK_BUDGET_BYTES,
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

describe('移动端构建产物约束', () => {
  it('合规产物通过扫描并统计 JS/CSS 大小', () => {
    withTempDist({ 'index.html': '<div id="root"></div>', 'assets/index-a.js': 'console.log("ok")', 'assets/index-a.css': ':root{}' }, (dir) => {
      const result = scanBuildDir(dir);
      expect(result.ok).toBe(true);
      expect(result.violations).toEqual([]);
      expect(result.jsTotalBytes).toBeGreaterThan(0);
      expect(result.largestChunk).toBe('assets/index-a.js');
    });
  });

  it('含 MUI/Emotion/react-router/online/同步内核痕迹的产物被拒绝', () => {
    withTempDist(
      {
        'assets/index-x.js': [
          'from "@mui/material"',
          'from "@emotion/react"',
          'from "react-router-dom"',
          'from "@tripatlas/ui/online"',
          '@tripatlas/sync',
        ].join('\n'),
      },
      (dir) => {
        const result = scanBuildDir(dir);
        expect(result.ok).toBe(false);
        expect(result.violations.join('\n')).toMatch(/MUI/);
        expect(result.violations.join('\n')).toMatch(/Emotion/);
        expect(result.violations.join('\n')).toMatch(/react-router/);
        expect(result.violations.join('\n')).toMatch(/online UI/);
        expect(result.violations.join('\n')).toMatch(/同步内核/);
      },
    );
  });

  it('单 chunk 超出预算或缺失构建目录时失败', () => {
    withTempDist({ 'assets/huge.js': 'x'.repeat(32) }, (dir) => {
      const result = scanBuildDir(dir, { maxChunkBytes: 16 });
      expect(result.ok).toBe(false);
      expect(result.violations[0]).toContain('JS chunk 超出预算');
    });
    const missing = scanBuildDir(join(tmpdir(), 'tripatlas-not-exist-build-dir'));
    expect(missing.ok).toBe(false);
    expect(MOBILE_CHUNK_BUDGET_BYTES).toBeGreaterThan(500_000);
  });
});
