import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Capacitor 从本机 https://localhost 加载包内资源，使用相对基址。
  base: './',
  plugins: [react()],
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
