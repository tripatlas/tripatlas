import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 用例目录约定：packages/shared/test/<module>/*.test.ts
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globals: false,
    setupFiles: ['./test/helpers/zlib-zstd-shim.ts'],
  },
});
