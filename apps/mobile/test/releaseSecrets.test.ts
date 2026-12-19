import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { findSecretKinds, findSensitiveLogLeaks, scanReleaseInputs } from '../scripts/check-release-secrets.mjs';

const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-release-check-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('发布产物密钥检查', () => {
  it('识别常见模型密钥、构建期注入值与同步设备凭证', () => {
    expect(findSecretKinds('const key = "sk-or-v1-abcdefghijklmnopqrstuvwx";')).toContain(
      'OpenRouter API Key',
    );
    expect(findSecretKinds('Authorization: Bearer ttd_abcdefghijklmnopqrstuvwxyz012345')).toContain(
      '同步设备凭证',
    );
    expect(findSecretKinds('normal bundle without secrets')).toEqual([]);
    expect(findSecretKinds('prefix-custom-secret-value-suffix', ['custom-secret-value'])).toContain(
      '构建期注入的模型密钥',
    );
  });

  it('日志与探针扫描识别令牌、授权头与口令字段', () => {
    expect(findSensitiveLogLeaks('[PROBE] workspace.schema.ready=7')).toEqual([]);
    expect(findSensitiveLogLeaks('Authorization: Bearer abcdefghijklmnop123456')).toContain(
      'Bearer 授权令牌',
    );
    expect(findSensitiveLogLeaks('preview_token=abcdefgh12345678')).toContain(
      '同步预览令牌字段',
    );
    expect(findSensitiveLogLeaks('device token ttd_abcdefghijklmnopqrstuvwxyz')).toContain(
      '同步设备凭证',
    );
  });

  it('扫描目录发现密钥时返回明确位置', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'index.js'), 'const k="sk-ant-abcdefghijklmnopqrstuv";');
    const result = scanReleaseInputs([dir], []);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toContain('index.js');
    expect(result.scanned).toBe(1);
  });

  it('命令行发现密钥时非零退出且不打印密钥明文', () => {
    const dir = tempDir();
    const secret = 'sk-or-v1-0123456789abcdefghijklmnop';
    writeFileSync(join(dir, 'app.js'), `const key="${secret}";`);
    const script = join(process.cwd(), 'scripts', 'check-release-secrets.mjs');
    let failed = false;
    try {
      execFileSync(process.execPath, [script, dir], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      failed = true;
      const output = `${String((error as { stdout?: unknown }).stdout ?? '')}${String(
        (error as { stderr?: unknown }).stderr ?? '',
      )}`;
      expect(output).toContain('发现疑似模型密钥');
      expect(output).not.toContain(secret);
    }
    expect(failed).toBe(true);
  });

  it('干净目录扫描通过并累计嵌套文件数量', () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<html><body>ok</body></html>');
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("ok");');
    const result = scanReleaseInputs([dir], []);
    expect(result.findings).toEqual([]);
    expect(result.scanned).toBe(2);
  });
});
