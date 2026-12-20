/**
 * 服务端运行期构建：用 esbuild 把服务端入口与工作区源码打包成 Node 可执行 ESM。
 *
 * 工作区内部包直接导出 TypeScript 源码，不再各自生成 dist；
 * 第三方依赖保持 external，运行时从 node_modules 解析。
 */
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const workspaceRoot = path.resolve(root, '..', '..');
const workspacePkg = JSON.parse(readFileSync(path.join(workspaceRoot, 'package.json'), 'utf8'));
const external = [
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.devDependencies ?? {}),
].filter((name) => !name.startsWith('@tripatlas/'));

await build({
  entryPoints: [
    path.join(root, 'src/index.ts'),
    path.join(root, 'src/db/migrate-cli.ts'),
    path.join(root, 'src/db/wait-for-db.ts'),
    path.join(root, 'src/backup/cli.ts'),
    path.join(root, 'src/instance/recover-cli.ts'),
    path.join(root, 'src/blob/cli.ts'),
    path.join(root, 'src/modules/syncLibrary/projection-cli.ts'),
    path.join(root, 'src/modules/syncLibrary/health-cli.ts'),
    path.join(root, 'src/modules/plans/recycle-bin-cli.ts'),
    path.join(root, 'src/modules/compliance/cli.ts'),
    path.join(root, 'src/modules/auth/account-deletion-cli.ts'),
    path.join(root, 'src/modules/migration/cli.ts'),
  ],
  outdir: path.join(root, 'dist'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  sourcemap: true,
  external,
  define: {
    __TRIPATLAS_SERVER_VERSION__: JSON.stringify(workspacePkg.version),
  },
  logLevel: 'info',
});
console.log('[build] 已打包服务端入口到 dist');
