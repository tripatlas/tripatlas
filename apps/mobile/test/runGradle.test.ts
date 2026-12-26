import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { checkJavaVersion, parseJavaVersion, resolveJavaCommand } from '../scripts/java-version.mjs';
import { buildGradleArgs, gradleVersionArgs } from '../scripts/run-gradle.mjs';

function javaVersionResult(stderr: string) {
  return { status: 0, stdout: '', stderr };
}

function fakeSpawn(result: unknown): typeof spawnSync {
  return (() => result) as unknown as typeof spawnSync;
}

describe('Gradle Java 运行环境检查', () => {
  it('解析 java -version 输出版本号', () => {
    expect(
      parseJavaVersion('openjdk version "21.0.2" 2024-01-16\nOpenJDK Runtime Environment'),
    ).toBe('21.0.2');
    expect(parseJavaVersion('openjdk version "25" 2025-09-16')).toBe('25');
    expect(parseJavaVersion('openjdk 25.0.1 2025-10-21')).toBe('25.0.1');
    expect(parseJavaVersion('unexpected output')).toBeNull();
  });

  it('优先使用 JAVA_HOME 下的 java，未设置时回退 PATH', () => {
    expect(resolveJavaCommand({ JAVA_HOME: 'jdk-21' }, 'win32')).toEqual({
      command: path.join('jdk-21', 'bin', 'java.exe'),
      source: 'JAVA_HOME',
    });
    expect(resolveJavaCommand({ JAVA_HOME: 'jdk-21' }, 'linux')).toEqual({
      command: path.join('jdk-21', 'bin', 'java'),
      source: 'JAVA_HOME',
    });
    expect(resolveJavaCommand({}, 'linux')).toEqual({ command: 'java', source: 'PATH' });
  });

  it('JDK 21 通过校验', () => {
    const result = checkJavaVersion({
      env: { JAVA_HOME: 'jdk-21' },
      platform: 'linux',
      spawnSync: fakeSpawn(javaVersionResult('openjdk version "21.0.2" 2024-01-16')),
    });
    expect(result).toEqual({ ok: true, version: '21.0.2', message: '' });
  });

  it('高于 21 的 JDK 25 同样通过校验', () => {
    const result = checkJavaVersion({
      env: { JAVA_HOME: 'jdk-25' },
      platform: 'linux',
      spawnSync: fakeSpawn(javaVersionResult('openjdk version "25" 2025-09-16')),
    });
    expect(result).toEqual({ ok: true, version: '25', message: '' });
  });

  it('低于最低版本时拒绝并提示 JDK 21 及以上', () => {
    const result = checkJavaVersion({
      env: {},
      platform: 'linux',
      spawnSync: fakeSpawn(javaVersionResult('openjdk version "17.0.12" 2024-07-16')),
    });
    expect(result.ok).toBe(false);
    expect(result.version).toBe('17.0.12');
    expect(result.message).toContain('17.0.12');
    expect(result.message).toContain('最低版本 21');
    expect(result.message).toContain('JAVA_HOME');
  });

  it('找不到 java 可执行文件时返回明确错误', () => {
    const result = checkJavaVersion({
      env: {},
      platform: 'linux',
      spawnSync: fakeSpawn({
        error: Object.assign(new Error('spawn java ENOENT'), { code: 'ENOENT' }),
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('未找到可执行的 Java');
    expect(result.message).toContain('JDK 21 及以上');
  });
});

describe('Gradle 版本参数注入', () => {
  function withPackage(pkg: Record<string, unknown>, run: (root: string) => void): void {
    const root = mkdtempSync(path.join(tmpdir(), 'tripatlas-gradle-'));
    try {
      writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg), 'utf8');
      run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('从根 package.json 计算并注入 versionName 与 versionCode', () => {
    withPackage({ version: '1.2.3' }, (root) => {
      expect(gradleVersionArgs(root)).toEqual([
        '-PtripatlasVersionName=1.2.3',
        '-PtripatlasVersionCode=10203999',
      ]);
      expect(buildGradleArgs(['assembleDebug'], root)).toEqual([
        '-PtripatlasVersionName=1.2.3',
        '-PtripatlasVersionCode=10203999',
        'assembleDebug',
      ]);
    });
  });

  it('预发布版本注入同版本名与更低的 versionCode', () => {
    withPackage({ version: '1.2.3-beta.1' }, (root) => {
      expect(gradleVersionArgs(root)).toEqual([
        '-PtripatlasVersionName=1.2.3-beta.1',
        '-PtripatlasVersionCode=10203201',
      ]);
    });
  });

  it('拒绝非法版本号与超出范围的次版本/修订版本', () => {
    withPackage({ version: '01.0.0' }, (root) => {
      expect(() => gradleVersionArgs(root)).toThrow(/语义化版本/);
    });
    withPackage({ version: '1.100.0' }, (root) => {
      expect(() => gradleVersionArgs(root)).toThrow(/次版本与修订版本均不超过 99/);
    });
    withPackage({}, (root) => {
      expect(() => gradleVersionArgs(root)).toThrow(/缺少 version/);
    });
  });
});
