import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ANDROID_MAIN = resolve(process.cwd(), 'android/app/src/main');
const JAVA_ROOT = resolve(ANDROID_MAIN, 'java/com/tripatlas/app');

function stripJavaComments(source: string): string {
  let result = '';
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];
    if (ch === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    if (ch === '/' && next === '/') {
      index += 2;
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      index += 1;
      while (index < source.length) {
        const current = source[index];
        result += current;
        index += 1;
        if (current === '\\') {
          if (index < source.length) {
            result += source[index];
            index += 1;
          }
          continue;
        }
        if (current === quote) break;
      }
      continue;
    }
    result += ch;
    index += 1;
  }
  return result;
}

function methodBody(source: string, name: string): string {
  const pattern = new RegExp(
    `\\b(?:public|private|protected)\\s+(?:static\\s+)?(?:final\\s+)?[\\w<>\\[\\],.?]+\\s+${name}\\s*\\([^)]*\\)\\s*(?:throws\\s+[^{;]+)?\\{`,
  );
  const match = pattern.exec(source);
  if (!match) throw new Error(`未找到 Java 方法：${name}`);
  const start = source.indexOf('{', match.index);
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      index += 1;
      while (index < source.length) {
        const current = source[index];
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === quote) break;
        index += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start + 1, index);
    }
  }
  throw new Error(`Java 方法未闭合：${name}`);
}

function readJava(fileName: string): string {
  return stripJavaComments(readFileSync(resolve(JAVA_ROOT, fileName), 'utf8'));
}

const updater = readJava('TriAtlasUpdaterPlugin.java');
const http = readJava('TriAtlasHttpPlugin.java');
const platform = readJava('TriAtlasPlatformPlugin.java');
const sqlite = readJava('TriAtlasSqlitePlugin.java');

describe('Android 更新插件原生契约', () => {
  it('网络与哈希 I/O 通过有界线程池执行，不直接启动裸线程也不阻塞插件线程', () => {
    expect(updater).not.toMatch(/\.start\s*\(\s*\)/);
    expect(updater.match(/new\s+Thread\s*\(/g)).toHaveLength(1);
    expect(methodBody(updater, 'newThread')).toContain('new Thread(runnable, "TriAtlasUpdater-"');
    expect(updater).toMatch(/new\s+ThreadPoolExecutor\s*\(/);
    expect(updater).toMatch(/new\s+ArrayBlockingQueue\s*</);
    expect(updater).toContain('AbortPolicy');
    const schedule = methodBody(updater, 'schedule');
    expect(schedule).toContain('executor.execute(');
    expect(schedule).toContain('RejectedExecutionException');
    for (const name of ['fetchText', 'probe', 'downloadApk', 'installApk']) {
      expect(methodBody(updater, name)).toMatch(/(?:runTask|schedule)\s*\(/);
    }
    const destroy = methodBody(updater, 'handleOnDestroy');
    expect(destroy).toContain('token.cancel()');
    expect(destroy).toContain('executor.shutdownNow()');
  });

  it('同时只允许一个下载任务，可取消并在结束后清理临时文件', () => {
    const download = methodBody(updater, 'downloadApk');
    expect(download).toMatch(/activeDownload\.compareAndSet\s*\(\s*null\s*,/);
    expect(download).toContain('DOWNLOAD_IN_PROGRESS');
    expect(methodBody(updater, 'cancelDownload')).toMatch(/token\.cancel\s*\(\)/);
    const executeDownload = methodBody(updater, 'executeDownload');
    expect(executeDownload).toContain('token.cancelled');
    expect(executeDownload).toContain('"CANCELLED"');
    expect(executeDownload).toMatch(/activeDownload\.compareAndSet\s*\(\s*task\s*,\s*null\s*\)/);
    expect(executeDownload).toMatch(/tempFile\.delete\s*\(\s*\)/);
  });

  it('下载记录校验通过的哈希，安装前重新计算缓存 APK 的 SHA-256 并比对预期值', () => {
    const executeDownload = methodBody(updater, 'executeDownload');
    expect(executeDownload).toMatch(/expectedSha\b/);
    expect(executeDownload).toContain('CHECKSUM_MISMATCH');
    expect(executeDownload).toMatch(/verifiedShaByFile\.put\s*\(/);
    const install = methodBody(updater, 'installApk');
    expect(install).toContain('expectedSha256');
    expect(install).toContain('verifiedShaByFile.get(fileRef)');
    expect(install).toContain('CHECKSUM_REQUIRED');
    const executeInstall = methodBody(updater, 'executeInstall');
    expect(executeInstall).toMatch(/sha256File\s*\(\s*file\s*\)/);
    expect(executeInstall).toMatch(/actualSha\.equals\s*\(\s*expectedSha\s*\)/);
    expect(executeInstall).toContain('CHECKSUM_MISMATCH');
    const shaFile = methodBody(updater, 'sha256File');
    expect(shaFile).toContain('MessageDigest.getInstance("SHA-256")');
    expect(shaFile).toMatch(/new\s+FileInputStream\s*\(\s*file\s*\)/);
    const remove = methodBody(updater, 'removeDownload');
    expect(remove).toContain('verifiedShaByFile.remove(fileRef)');
  });

  it('下载仍禁止自动跟随重定向并逐跳校验主机白名单', () => {
    const redirects = methodBody(updater, 'openFollowingRedirects');
    expect(redirects).toContain('setInstanceFollowRedirects(false)');
    expect(redirects).toMatch(/validateUrl\s*\(\s*next\.toString\s*\(\s*\)\s*,\s*allowedHosts\s*\)/);
    expect(methodBody(updater, 'validateUrl')).toContain('allowedHosts.contains(host)');
  });
});

describe('Android AI 直连 HTTP 插件原生契约', () => {
  it('通过固定大小线程池限并发，不直接启动裸线程', () => {
    expect(http).not.toMatch(/\.start\s*\(\s*\)/);
    expect(http.match(/new\s+Thread\s*\(/g)).toHaveLength(1);
    expect(methodBody(http, 'newThread')).toContain('new Thread(runnable, "TriAtlasHttp-"');
    expect(http).toMatch(/new\s+ThreadPoolExecutor\s*\(/);
    expect(http).toMatch(/new\s+ArrayBlockingQueue\s*</);
    expect(http).toContain('AbortPolicy');
    const schedule = methodBody(http, 'schedule');
    expect(schedule).toContain('executor.execute(');
    expect(schedule).toContain('RejectedExecutionException');
    expect(methodBody(http, 'request')).toMatch(/schedule\s*\(/);
    expect(methodBody(http, 'handleOnDestroy')).toContain('executor.shutdownNow()');
  });

  it('禁止重定向并过滤 Host/Content-Length/Connection 请求头', () => {
    const request = methodBody(http, 'request');
    expect(request).toContain('setInstanceFollowRedirects(false)');
    expect(request).toMatch(/status\s*>=\s*300\s*&&\s*status\s*<\s*400/);
    expect(request).toContain('REDIRECT_BLOCKED');
    const forbidden = methodBody(http, 'isForbiddenRequestHeader');
    expect(forbidden).toMatch(/"host"\.equalsIgnoreCase\s*\(\s*key\s*\)/);
    expect(forbidden).toMatch(/"content-length"\.equalsIgnoreCase\s*\(\s*key\s*\)/);
    expect(forbidden).toMatch(/"connection"\.equalsIgnoreCase\s*\(\s*key\s*\)/);
    expect(request).toContain('isForbiddenRequestHeader(key)');
  });

  it('响应声明长度与流式读取均受上限约束，超限拒绝而非截断', () => {
    const request = methodBody(http, 'request');
    expect(request).toMatch(/getContentLengthLong\s*\(\s*\)/);
    expect(request).toContain('readBounded(stream, maxResponseBytes)');
    expect(request).toContain('RESPONSE_TOO_LARGE');
    const readBounded = methodBody(http, 'readBounded');
    expect(readBounded).toMatch(/total\s*\+\s*read\s*>\s*maxBytes/);
    expect(readBounded).toContain('new ResponseTooLargeException()');
    expect(readBounded).toMatch(/while\s*\(\s*\(read\s*=\s*in\.read\s*\(\s*buffer\s*\)\s*\)\s*!=\s*-1\s*\)/);
  });

  it('仅 HTTPS，http 只在显式回环开关且主机为回环地址时允许', () => {
    const request = methodBody(http, 'request');
    expect(request).toContain('call.getBoolean("allowInsecureLocalhost", false)');
    expect(request).toContain('isLoopbackHost(target.getHost())');
    expect(request).toContain('"https".equalsIgnoreCase(protocol)');
    expect(request).toContain('INSECURE_TRANSPORT');
    const loopback = methodBody(http, 'isLoopbackHost');
    expect(loopback).toContain('"localhost".equals(h)');
    expect(loopback).toContain('"127.0.0.1".equals(h)');
    expect(loopback).toContain('"::1".equals(h)');
  });
});

describe('Android SQLite 回退插件执行结果契约', () => {
  it('无参写入与绑定参数写入都在 execSQL 后查询 changes()', () => {
    const execute = methodBody(sqlite, 'execute');
    expect(execute).toContain('db.execSQL(sql);');
    expect(execute).toContain('db.execSQL(sql, bindArgs);');
    const lastExec = execute.lastIndexOf('db.execSQL(sql, bindArgs);');
    const changesQuery = execute.indexOf('queryLong(db, "SELECT changes()")');
    expect(changesQuery).toBeGreaterThan(lastExec);
    expect(execute).not.toMatch(/else\s*\{[^}]*queryLong\s*\(\s*db\s*,\s*"SELECT changes\(\)"\s*\)/);
    expect(execute).toContain('long changes = queryLong(db, "SELECT changes()");');
  });

  it('INSERT 与 REPLACE 写入都按 changes > 0 返回 lastInsertRowid', () => {
    const execute = methodBody(sqlite, 'execute');
    expect(execute).toContain('if (changes > 0 && looksLikeInsert(sql))');
    expect(execute).toContain('queryLong(db, "SELECT last_insert_rowid()")');
    const looksLikeInsert = methodBody(sqlite, 'looksLikeInsert');
    expect(looksLikeInsert).toContain('toUpperCase(java.util.Locale.ROOT)');
    expect(looksLikeInsert).toMatch(/startsWith\("INSERT"\)/);
    expect(looksLikeInsert).toMatch(/startsWith\("REPLACE"\)/);
  });
});

describe('FileProvider 暴露路径契约', () => {
  it('只暴露缓存目录下的 exports 与 triatlas-updates 子目录', () => {
    const xml = readFileSync(resolve(ANDROID_MAIN, 'res/xml/file_paths.xml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const entries = [...xml.matchAll(/<(external-path|cache-path|files-path|external-files-path|cache-files-path|external-cache-path)\b([^>]*)\/?>/g)]
      .map((match) => ({
        tag: match[1],
        name: /name="([^"]*)"/.exec(match[2] ?? '')?.[1] ?? '',
        path: /path="([^"]*)"/.exec(match[2] ?? '')?.[1] ?? '',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(entries).toEqual([
      { tag: 'cache-path', name: 'exports', path: 'exports/' },
      { tag: 'cache-path', name: 'updates', path: 'triatlas-updates/' },
    ]);
    expect(xml).not.toMatch(/external-path|external-files-path|external-cache-path|files-path/);

    const updaterRoot = /UPDATE_DIR_NAME\s*=\s*"([^"]+)"/.exec(updater)?.[1];
    const exportRoot = /new\s+File\s*\(\s*context\.getCacheDir\s*\(\s*\)\s*,\s*"([^"]+)"\s*\)/.exec(platform)?.[1];
    expect(updaterRoot).toBe('triatlas-updates');
    expect(exportRoot).toBe('exports');
    expect(entries.map((entry) => entry.path)).toEqual(expect.arrayContaining([`${updaterRoot}/`, `${exportRoot}/`]));
    expect(methodBody(updater, 'executeInstall')).toContain('FileProvider.getUriForFile(');
    expect(methodBody(platform, 'shareText')).toContain('FileProvider.getUriForFile(');
  });
});
