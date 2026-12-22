import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { assertMapCredentials } from './src/mapCredentials';

/**
 * 地图凭证强制校验插件。
 *
 * 高德（`VITE_AMAP_KEY`）与腾讯（`VITE_TENCENT_KEY`）必须二选一：缺配置会让线上
 * 退回示意图，同时配置则供应商依赖隐式优先级。这里在 dev / build 的配置阶段
 * 直接失败，把问题挡在产物之前。
 *
 * 测试模式例外：用例会自己 `vi.stubEnv` 驱动不同供应商与降级路径，
 * 且应在存在真实 key 的 `.env.local` 时仍保持可复现。
 */
function mapCredentialsPlugin() {
  return {
    name: 'tripatlas-map-credentials',
    config(_config: unknown, env: { mode: string }): void {
      if (env.mode === 'test') return;
      // 用 `'.'` 作 envDir（运行时解析为 cwd），避免触碰本文件类型环境中
      // 未声明的 `process` 全局（见下方 sourcemap 注释）。
      const loaded = loadEnv(env.mode, '.', '');
      assertMapCredentials({
        VITE_AMAP_KEY: loaded['VITE_AMAP_KEY'],
        VITE_TENCENT_KEY: loaded['VITE_TENCENT_KEY'],
      });
    },
  };
}

/**
 * Vite 配置（Web 前端）。
 *
 * - `@tripatlas/core` 通过 npm workspaces 本地链接消费（走其 `exports` 字段），
 *   **不在前端重新实现任何业务逻辑**。
 * - Tailwind 的 preflight 被关闭（架构 §6）：同源渲染器自持 `renderer.css`，
 *   第三方 reset 会污染导出产物与 App 的一致性。
 */
export default defineConfig({
  plugins: [react(), mapCredentialsPlugin()],
  server: {
    port: 5173,
    strictPort: false,
  },
  preview: {
    port: 4173,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    /**
     * 【生产不开 sourcemap】产物会随镜像分发到用户自托管环境，附带 map 会暴露
     * 完整源码并增大产物体积。需要排障时**临时**把这里改成 `true` 单独构建一次即可。
     *
     * 【不通过 `process.env` 读取开关】本文件的 `types` 只含 `vite/client`
     * （见 tsconfig.json），不声明 Node 全局 `process`，避免配置依赖宿主环境注入的类型。
     */
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  test: {
    // 测试目录约定：apps/web/test/**（详见 apps/web/README.md）
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx', 'src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./test/setup.ts'],
    restoreMocks: true,
    /**
     * 超时上限统一配在配置层：单一真相源，对所有文件（含测试专用目录）生效。
     *
     * 【为什么要放宽】部分用例要渲染完整页面并读写 IndexedDB，
     * 在 CI 满负载或并行执行时可能超过 vitest 默认的**单用例 5 秒**上限而被误判为失败。
     * 30s 只是上限，正常用例仍是毫秒级完成，不会拖慢整体。
     *
     * ⚠️ 关于「验证超时是否生效」：per-file 的 `vi.setConfig({ testTimeout })`
     *    对**异步**用例体同样有效（注册顺序无所谓），但**同步**用例体永远无法被超时打断 ——
     *    用同步探针验证会得到**假阴性**（误以为超时配置没生效）。
     *    验证时必须用带 `await` 的异步用例。
     */
    testTimeout: 30000,
    hookTimeout: 30000,
    /**
     * 【测试环境固定清空地图凭证 + API 基地址】
     * 地图 key / 安全密钥可能存在于私有文件 `.env.local`。如果让测试读到真实 key，
     * 用例会真的去加载高德 SDK：jsdom 里加载不完成 → 地图区域既不渲染示意图也不渲染列表，
     * 断言随环境配置而变。这里固定为空，需要 key 的用例自己 `vi.stubEnv`。
     * `VITE_API_BASE_URL` 同理：配置变化会让 `API_BASE_URL` 漂移，测试断言跟着变。
     */
    env: {
      VITE_AMAP_KEY: '',
      VITE_AMAP_SECURITY_CODE: '',
      VITE_TENCENT_KEY: '',
      VITE_API_BASE_URL: '',
    },
  },
});
