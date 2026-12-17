import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 用例目录约定：packages/sync/test/**/*.test.ts
    include: ['test/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
});
