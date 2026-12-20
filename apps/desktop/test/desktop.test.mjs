import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const repoRoot = path.resolve(desktopRoot, '../..');

test('Tauri 配置声明三平台打包目标并优先 Linux AppImage', () => {
  const config = JSON.parse(readFileSync(path.join(desktopRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(config.identifier, 'com.tripatlas.desktop');
  assert.deepEqual(config.bundle.targets, ['nsis', 'dmg', 'appimage']);
  assert.equal(config.bundle.linux.appimage.bundleMediaFramework, false);
  assert.equal(path.resolve(desktopRoot, 'src-tauri', config.build.frontendDist), path.join(repoRoot, 'apps/web/dist'));
});

test('构建脚本默认在 Linux 打 AppImage 并读取根版本号', () => {
  const script = readFileSync(path.join(desktopRoot, 'scripts/build.mjs'), 'utf8');
  assert.match(script, /process\.platform === 'linux'/);
  assert.match(script, /--bundles', 'appimage'/);
  assert.match(script, /package\.json/);
  const pkg = JSON.parse(readFileSync(path.join(desktopRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['dist:linux'], 'node scripts/build.mjs --bundles appimage');
  assert.equal(pkg.scripts['dist:macos'], 'node scripts/build.mjs --bundles dmg');
  assert.equal(pkg.scripts['dist:windows'], 'node scripts/build.mjs --bundles nsis');
});

test('桌面原生宿主桥与 Rust 保存命令存在且发布工作流覆盖三平台', () => {
  const rust = readFileSync(path.join(desktopRoot, 'src-tauri/src/main.rs'), 'utf8');
  assert.match(rust, /desktop_save_file/);
  assert.match(rust, /host\.js/);
  assert.match(rust, /initialization_script/);
  const config = JSON.parse(readFileSync(path.join(desktopRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(config.app.windows, undefined);
  const host = readFileSync(path.join(desktopRoot, 'src-tauri/host.js'), 'utf8');
  assert.match(host, /__TRIATLAS_NATIVE_HOST__/);
  assert.doesNotMatch(host, /if \(!internals \|\| typeof internals\.invoke !== 'function'\) return;/);
  const workflowPath = path.join(repoRoot, '.github/workflows/release.yml');
  const workflow = readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /ubuntu-latest/);
  assert.match(workflow, /windows-latest/);
  assert.match(workflow, /macos-latest/);
  assert.match(workflow, /desktop:build:linux|dist:linux/);
  assert.match(workflow, /tauri/);
  assert.ok(existsSync(path.join(repoRoot, '.github/workflows/ios.yml')));
});
