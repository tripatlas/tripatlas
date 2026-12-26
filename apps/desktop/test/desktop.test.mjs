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

test('Tauri 打包配置声明应用图标且图标文件格式有效', () => {
  const config = JSON.parse(readFileSync(path.join(desktopRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.ok(Array.isArray(config.bundle.icon));
  const required = [
    'icons/32x32.png',
    'icons/128x128.png',
    'icons/128x128@2x.png',
    'icons/icon.png',
    'icons/icon.icns',
    'icons/icon.ico',
  ];
  for (const file of required) {
    assert.ok(config.bundle.icon.includes(file), `缺少图标声明：${file}`);
  }
  for (const file of config.bundle.icon) {
    assert.equal(existsSync(path.join(desktopRoot, 'src-tauri', file)), true, `图标文件不存在：${file}`);
  }
  const tauriDir = path.join(desktopRoot, 'src-tauri');
  const icns = readFileSync(path.join(tauriDir, 'icons/icon.icns'));
  assert.equal(icns.subarray(0, 4).toString('ascii'), 'icns');
  assert.equal(icns.readUInt32BE(4), icns.length);
  const ico = readFileSync(path.join(tauriDir, 'icons/icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.readUInt16LE(4) >= 5);
  for (const [file, size] of [['icons/32x32.png', 32], ['icons/128x128.png', 128], ['icons/128x128@2x.png', 256], ['icons/icon.png', 512]]) {
    const png = readFileSync(path.join(tauriDir, file));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), size, `${file} 宽度`);
    assert.equal(png.readUInt32BE(20), size, `${file} 高度`);
  }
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

test('桌面原生宿主桥与 Rust 保存命令存在，宿主骨架不进入正式发布流程', () => {
  const rust = readFileSync(path.join(desktopRoot, 'src-tauri/src/main.rs'), 'utf8');
  assert.match(rust, /desktop_save_file/);
  assert.match(rust, /host\.js/);
  assert.match(rust, /initialization_script/);
  const config = JSON.parse(readFileSync(path.join(desktopRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(config.app.windows, undefined);
  const host = readFileSync(path.join(desktopRoot, 'src-tauri/host.js'), 'utf8');
  assert.match(host, /__TRIATLAS_NATIVE_HOST__/);
  assert.doesNotMatch(host, /if \(!internals \|\| typeof internals\.invoke !== 'function'\) return;/);
  const releaseWorkflow = readFileSync(path.join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  assert.doesNotMatch(releaseWorkflow, /dist:linux|dist:windows|dist:macos|tauri/);
  const ciWorkflow = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.doesNotMatch(ciWorkflow, /apps\/desktop|cargo check/);
  assert.equal(existsSync(path.join(repoRoot, '.github/workflows/ios.yml')), false);
});
