import { fileURLToPath } from 'node:url';

// 不直接从 'vite' 导入 defineConfig：本目录不声明 vite 依赖，由 run.mjs 解析 apps/web 的 vite 可执行文件。
// 这里只导出纯配置对象，避免 Node 从 tools/visual 解析不到 vite 包。
const root = fileURLToPath(new URL('.', import.meta.url));

export default {
  root,
  base: './',
  esbuild: {
    jsx: 'automatic',
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
};
