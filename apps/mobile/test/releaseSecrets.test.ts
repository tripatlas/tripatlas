import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import {
  collectViteSecretValues,
  findSecretKinds,
  findSensitiveLogLeaks,
  loadKnownSecrets,
  scanReleaseInputs,
} from '../scripts/check-release-secrets.mjs';

const temps: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tripatlas-release-check-'));
  temps.push(dir);
  return dir;
}

/** 生成最小 ZIP（仅 store/deflate），供 APK/AAB 条目扫描测试使用。 */
function makeZip(entries: Array<{ name: string; data: Buffer; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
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

  it('收集所有敏感 VITE_* 键名的构建期取值，排除公开地图凭证', () => {
    expect(
      collectViteSecretValues({
        VITE_OPENROUTER_KEY: 'build-openrouter-key-1',
        VITE_CUSTOM_API_TOKEN: 'build-custom-token-2',
        VITE_AI_SECRET: 'build-ai-secret-3',
        VITE_EMPTY_PASSWORD: '',
        VITE_AMAP_KEY: 'public-amap-key',
        VITE_AMAP_SECURITY_CODE: 'public-amap-security-code',
        VITE_TENCENT_KEY: 'public-tencent-key',
        VITE_API_BASE_URL: 'https://sync.example.test',
        OTHER_SECRET_KEY: 'not-vite-prefixed',
      }),
    ).toEqual(['build-openrouter-key-1', 'build-custom-token-2', 'build-ai-secret-3']);

    const dir = tempDir();
    writeFileSync(
      join(dir, '.env.local'),
      [
        'VITE_OPENROUTER_KEY="env-openrouter-key"',
        'VITE_EXTRA_SECRET=env-extra-secret-value',
        'VITE_AMAP_KEY=env-public-map-key',
        'VITE_SHORT_KEY=short',
      ].join('\n'),
    );
    writeFileSync(join(dir, '.env'), 'VITE_SESSION_TOKEN=env-session-token-value\n');
    const loaded = loadKnownSecrets(dir);
    expect(loaded).toContain('env-openrouter-key');
    expect(loaded).toContain('env-extra-secret-value');
    expect(loaded).toContain('env-session-token-value');
    expect(loaded).not.toContain('env-public-map-key');
    expect(loaded).not.toContain('short');
  });

  it('APK/AAB 扫描覆盖 resources.arsc 与 classes*.dex 等非文本条目', () => {
    const dir = tempDir();
    const arscSecret = 'custom-resource-secret-123';
    const dexSecret = 'sk-ant-abcdefghijklmnopqrstuv';
    const apk = join(dir, 'app-release.apk');
    writeFileSync(
      apk,
      makeZip([
        { name: 'assets/public/index.html', data: Buffer.from('<html>ok</html>') },
        { name: 'resources.arsc', data: Buffer.from(`xx${arscSecret}yy`, 'utf16le') },
        {
          name: 'classes2.dex',
          data: Buffer.from(`dex\n${dexSecret}\0`, 'utf8'),
          deflate: true,
        },
        { name: 'classes.dex', data: Buffer.from('dex\nclean\0', 'utf8'), deflate: true },
      ]),
    );
    const result = scanReleaseInputs([apk], [arscSecret]);
    expect(result.scanned).toBe(4);
    expect(result.findings).toHaveLength(2);
    expect(result.findings.some((item) => item.includes('!/resources.arsc:'))).toBe(true);
    expect(result.findings.some((item) => item.includes('!/classes2.dex:'))).toBe(true);
    expect(result.findings.join('\n')).not.toContain(arscSecret);
    expect(result.findings.join('\n')).not.toContain(dexSecret);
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
      expect(output).toContain('发现疑似密钥');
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
