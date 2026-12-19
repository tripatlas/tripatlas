/** iOS 宿主静态配置校验（不依赖 macOS/Xcode）。 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const iosRoot = path.resolve(here, '..');
const repoRoot = path.resolve(iosRoot, '../..');

const required = [
  'capacitor.config.json',
  'project.yml',
  'App/Info.plist',
  'App/AppDelegate.swift',
  'App/Plugins/TriAtlasSqlitePlugin.swift',
  'App/Plugins/TriAtlasSecurePlugin.swift',
  'App/Plugins/TriAtlasFilesPlugin.swift',
  'App/Plugins/TriAtlasPlatformPlugin.swift',
  'App/Plugins/TriAtlasHttpPlugin.swift',
  'App/Plugins/TriAtlasSyncHttpPlugin.swift',
  'scripts/sync-web.mjs',
  'scripts/build.mjs',
];
const missing = required.filter((file) => !existsSync(path.join(iosRoot, file)));
if (missing.length > 0) {
  console.error(`[ios] 缺少文件：${missing.join(', ')}`);
  process.exit(1);
}
const config = JSON.parse(readFileSync(path.join(iosRoot, 'capacitor.config.json'), 'utf8'));
if (config.appId !== 'com.tripatlas.app' || config.loggingBehavior !== 'none') {
  console.error('[ios] Capacitor 配置必须关闭桥接日志并保持 appId');
  process.exit(1);
}
const project = readFileSync(path.join(iosRoot, 'project.yml'), 'utf8');
if (!project.includes('iOS: "16.0"') || !project.includes('libsqlite3.tbd')) {
  console.error('[ios] XcodeGen 项目需声明 iOS 16 部署目标并链接 libsqlite3');
  process.exit(1);
}
const plist = readFileSync(path.join(iosRoot, 'App/Info.plist'), 'utf8');
if (!plist.includes('$(MARKETING_VERSION)') || !plist.includes('$(CURRENT_PROJECT_VERSION)')) {
  console.error('[ios] Info.plist 版本号必须来自根 package.json 注入的构建设置');
  process.exit(1);
}
const rootVersion = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
if (!rootVersion) {
  console.error('[ios] 根 package.json 缺少版本号');
  process.exit(1);
}
console.log(`[ios] 配置校验通过（version=${rootVersion}）`);
