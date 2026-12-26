import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootPackage = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};

/**
 * 路由静态装配（不做分页懒加载，避免切页 Suspense 闪动）；按稳定依赖域拆静态分包，
 * 让首屏模块并行加载、命中长期缓存，并把每个 chunk 控制在 check-build 单包预算内。
 */
function manualChunks(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  if (!normalized.includes('node_modules/')) {
    if (normalized.includes('/packages/core/')) return 'core';
    if (normalized.includes('/packages/local-data/') || normalized.includes('/packages/sync/')) {
      return 'local-data';
    }
    return undefined;
  }
  if (
    /node_modules\/(react|react-dom|scheduler)\//.test(normalized)
    || normalized.includes('node_modules/react-router')
  ) {
    return 'vendor-react';
  }
  if (
    normalized.includes('node_modules/@mui/')
    || normalized.includes('node_modules/@emotion/')
    || normalized.includes('node_modules/@popperjs/')
    || normalized.includes('node_modules/stylis/')
    || normalized.includes('node_modules/dayjs/')
    || normalized.includes('node_modules/react-transition-group/')
    || normalized.includes('node_modules/dom-helpers/')
    || normalized.includes('node_modules/hoist-non-react-statics/')
    || normalized.includes('node_modules/prop-types/')
  ) {
    return 'vendor-mui';
  }
  return 'vendor';
}

export default defineConfig({
  // Capacitor 从本机 https://localhost 加载包内资源，使用相对基址。
  base: './',
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(rootPackage.version),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 与 scripts/check-build.mjs 的单 chunk 预算保持一致。
    chunkSizeWarningLimit: 1300,
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
  test: {
    environment: 'jsdom',
  },
});
