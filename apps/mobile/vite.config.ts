import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rootPackage = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};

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
  },
  test: {
    environment: 'jsdom',
  },
});
