import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const iosRoot = path.resolve(here, '..');
const repoRoot = path.resolve(iosRoot, '../..');

test('iOS 宿主配置关闭桥接日志并声明 iOS 16+ 与 SQLite 链接', () => {
  const config = JSON.parse(readFileSync(path.join(iosRoot, 'capacitor.config.json'), 'utf8'));
  assert.equal(config.appId, 'com.tripatlas.app');
  assert.equal(config.loggingBehavior, 'none');
  assert.equal(config.webDir, 'App/public');
  const project = readFileSync(path.join(iosRoot, 'project.yml'), 'utf8');
  assert.match(project, /iOS: "16\.0"/);
  assert.match(project, /libsqlite3\.tbd/);
  assert.match(project, /capacitor-swift-pm/);
});

test('Swift 原生插件覆盖移动端桥接名称与核心方法', () => {
  const plugins = {
    'TriAtlasSqlitePlugin.swift': ['TriAtlasSqlite', 'open', 'execute', 'query', 'databasePath', 'noBackupDir', 'pruneBackupFiles', 'remove'],
    'TriAtlasSecurePlugin.swift': ['TriAtlasSecure', 'get', 'set', 'remove', 'keys'],
    'TriAtlasFilesPlugin.swift': ['TriAtlasFiles', 'put', 'get', 'delete', 'listIds', 'cleanupTemp', 'removeSpace'],
    'TriAtlasPlatformPlugin.swift': ['TriAtlasPlatform', 'saveTextFile', 'shareText', 'copyText', 'pickFile'],
    'TriAtlasHttpPlugin.swift': ['TriAtlasHttp', 'request'],
    'TriAtlasSyncHttpPlugin.swift': ['TriAtlasSyncHttp', 'request', 'cancel', 'willPerformHTTPRedirection'],
  };
  for (const [file, needles] of Object.entries(plugins)) {
    const text = readFileSync(path.join(iosRoot, 'App/Plugins', file), 'utf8');
    for (const needle of needles) assert.ok(text.includes(needle), `${file} 缺少 ${needle}`);
  }
  const plist = readFileSync(path.join(iosRoot, 'App/Info.plist'), 'utf8');
  assert.match(plist, /\$\(MARKETING_VERSION\)/);
  assert.match(plist, /\$\(CURRENT_PROJECT_VERSION\)/);
});

test('iOS 使用独立手动工作流（单独排期）且在非 macOS 校验不依赖 Xcode', () => {
  const workflowPath = path.join(repoRoot, '.github/workflows/ios.yml');
  assert.ok(existsSync(workflowPath));
  const workflow = readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /workflow_dispatch/);
  assert.doesNotMatch(workflow, /push:\s*\n\s*tags/);
  assert.match(workflow, /macos-latest/);
  assert.match(workflow, /xcodegen/);
  const pkg = JSON.parse(readFileSync(path.join(iosRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.typecheck, 'node scripts/verify-config.mjs');
  assert.equal(pkg.scripts.test, 'node --test test/*.test.mjs');
});
