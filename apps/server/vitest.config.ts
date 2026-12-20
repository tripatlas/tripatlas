import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootPackage = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};

export default defineConfig({
  define: {
    __TRIPATLAS_SERVER_VERSION__: JSON.stringify(rootPackage.version),
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globals: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    reporters: ['default'],
    server: {
      deps: {
        /**
         * `node:sqlite` 在 Node ≥ 22.5 是**实验性**内置模块，未登记在
         * `module.builtinModules` 里 —— vite 会把它当成普通裸包去解析并失败。
         * 显式声明为 external，让它走 Node 原生 require 通道。
         */
        external: [/^node:sqlite$/],
      },
    },
  },
});
