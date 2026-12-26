/** 桌面端静态配置校验：不依赖本机 Rust/Tauri 工具链。 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const repoRoot = path.resolve(desktopRoot, '../..');

const required = [
  'src-tauri/tauri.conf.json',
  'src-tauri/Cargo.toml',
  'src-tauri/src/main.rs',
  'src-tauri/host.js',
  'src-tauri/capabilities/default.json',
  'scripts/build.mjs',
];
const missing = required.filter((file) => !existsSync(path.join(desktopRoot, file)));
if (missing.length > 0) {
  console.error(`[desktop] 缺少文件：${missing.join(', ')}`);
  process.exit(1);
}

const config = JSON.parse(readFileSync(path.join(desktopRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
const targets = Array.isArray(config.bundle?.targets) ? config.bundle.targets : [];
if (!targets.includes('appimage')) {
  console.error('[desktop] bundle.targets 必须包含 Linux AppImage');
  process.exit(1);
}
if (!targets.includes('dmg') || !targets.includes('nsis')) {
  console.error('[desktop] bundle.targets 必须包含 macOS dmg 与 Windows nsis');
  process.exit(1);
}
if (config.identifier !== 'com.tripatlas.desktop') {
  console.error('[desktop] identifier 不符合约定');
  process.exit(1);
}
const iconFiles = Array.isArray(config.bundle?.icon) ? config.bundle.icon : [];
const missingIcons = iconFiles.filter((file) => !existsSync(path.join(desktopRoot, 'src-tauri', file)));
if (iconFiles.length === 0 || missingIcons.length > 0) {
  console.error(`[desktop] bundle.icon 未声明或图标文件缺失：${missingIcons.join(', ') || '(未声明)'}`);
  process.exit(1);
}
const frontend = path.resolve(path.join(desktopRoot, 'src-tauri'), config.build?.frontendDist ?? '');
const webDist = path.resolve(repoRoot, 'apps/web/dist');
if (frontend !== webDist) {
  console.error('[desktop] frontendDist 必须指向共享 Web 构建产物 apps/web/dist');
  process.exit(1);
}
const rootVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
if (!rootVersion) {
  console.error('[desktop] 根 package.json 缺少版本号');
  process.exit(1);
}
const host = readFileSync(path.join(desktopRoot, 'src-tauri/host.js'), 'utf8');
if (!host.includes('__TRIATLAS_NATIVE_HOST__') || !host.includes('desktop_save_file')) {
  console.error('[desktop] 原生宿主桥未正确声明');
  process.exit(1);
}
console.log(`[desktop] 配置校验通过（version=${rootVersion}，targets=${targets.join(',')}）`);
