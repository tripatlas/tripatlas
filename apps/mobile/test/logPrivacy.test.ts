import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { findSensitiveLogLeaks } from '../scripts/check-release-secrets.mjs';

const SRC_ROOT = resolve(process.cwd(), 'src');
const ANDROID_SRC_ROOT = resolve(process.cwd(), 'android/app/src/main/java');

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) listFiles(full, out);
    else if (/\.(ts|tsx|java|kt)$/.test(full)) out.push(full);
  }
  return out;
}

const LOG_LINE_PATTERN = /(console\.(log|info|warn|error|debug)\s*\(|log\s*\(|Log\.[dviwe]\s*\()/;

function collectLogLines(root: string): Array<{ file: string; line: number; text: string }> {
  const lines: Array<{ file: string; line: number; text: string }> = [];
  for (const file of listFiles(root)) {
    const content = readFileSync(file, 'utf8').split(/\r?\n/);
    content.forEach((text, index) => {
      if (LOG_LINE_PATTERN.test(text) && !text.trim().startsWith('*') && !text.trim().startsWith('//')) {
        lines.push({ file: relative(root, file), line: index + 1, text: text.trim() });
      }
    });
  }
  return lines;
}

describe('移动端探针与日志隐私扫描', () => {
  it('源码中的探针/日志调用不记录令牌、口令、密钥或授权头', () => {
    const logLines = collectLogLines(SRC_ROOT);
    expect(logLines.length).toBeGreaterThan(0);
    const offenders = logLines.filter((entry) => findSensitiveLogLeaks(entry.text).length > 0);
    expect(offenders).toEqual([]);
  });

  it('原生 Java 代码不把敏感内容写入 logcat', () => {
    const logLines = collectLogLines(ANDROID_SRC_ROOT);
    const offenders = logLines.filter((entry) => findSensitiveLogLeaks(entry.text).length > 0);
    expect(offenders).toEqual([]);
  });

  it('探针启动记录不包含工作空间名称或用户业务内容', () => {
    const services = readFileSync(join(SRC_ROOT, 'services.ts'), 'utf8');
    expect(services).not.toMatch(/workspace\.info[^\n]*name=/);
  });
});
