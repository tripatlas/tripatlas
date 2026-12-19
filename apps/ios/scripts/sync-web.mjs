/** 把共享移动端构建产物同步到 iOS App/public（Capacitor 包内资源目录）。 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const iosRoot = path.resolve(here, '..');
const repoRoot = path.resolve(iosRoot, '../..');
const source = path.join(repoRoot, 'apps/mobile/dist');
const target = path.join(iosRoot, 'App/public');

if (!existsSync(path.join(source, 'index.html'))) {
  console.error('[ios] 缺少 apps/mobile/dist/index.html，请先执行 npm run build --workspace=@tripatlas/mobile');
  process.exit(1);
}
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });
const count = readdirSync(target).length;
console.log(`[ios] 已同步共享 Web 资源到 App/public（${count} 项）`);
