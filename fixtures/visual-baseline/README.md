# 两端核心页面视觉基线

本目录保存 Web 与 Android 使用同一套共享 UI（`@tripatlas/ui/online`）与同一来源设计 token（`packages/core/src/styles/tokens.ts`）渲染核心页面的截图基线。

## 页面

| 文件前缀 | 页面 | 路由 |
| --- | --- | --- |
| `plans.png` | 计划列表 | `#/plans` |
| `itinerary.png` | 行程 | `#/plans/:planId/itinerary` |
| `expenses.png` | 账单 | `#/plans/:planId/expenses` |
| `import.png` | 导入 | `#/plans/:planId/import` |
| `conflicts.png` | 同步冲突 | `#/plans/:planId/conflicts` |

Web 存于 `web/`，Android 存于 `android/`；每个文件的尺寸、字节数与 SHA-256 记录在 `manifest.json`。

## 采集环境

- Web：`@tripatlas/web` 生产构建 + 本地测试服务端（`scripts/start.mjs`）；Microsoft Edge headless，1440×900，DPR 1。使用测试账号登录，导入 `apps/web/test/support/data/fixtures/reference-sample.json` 合成样例并记一笔 ¥268 账单。
- Android：Android 17（API 37）`Pixel_10a` 模拟器，WebView 411×923 CSS px，DPR 2.625（全屏截图 1080×2424）；本地无账号模式 debug APK，导入同一份合成样例并记一笔 ¥268 账单。
- 两端数据同源：同一个样例行程（9 天、32 个地点）与同一金额的账单；账号/在线扩展入口按各自能力档案自然裁剪。

## 已知有意差异

- Web 顶部导航，无底部 Tab；Android 顶部栏让出 `env(safe-area-inset-top)`，底部显示三 Tab（我的计划 / 生成行程 / 设置）并让出底部手势安全区。
- Web 行程页右侧为在线地图面板（无头浏览器未加载外网瓦片时显示空白地图容器与版权信息）；Android 本地无地图凭证时走共享的降级示意图组件（`#map-sketch`）。
- Web 计划卡片第三按钮为「分享」，Android 本地为「团队」；Android 无「和 AI 改」「分享」等在线入口。
- 字体渲染与像素密度由平台决定，颜色、圆角、间距、按钮与卡片组件实现保持一致。

## 刷新方式

1. 启动本地服务：`node scripts/start.mjs --skip-build --port 4399 --host 127.0.0.1 --data-dir <临时目录> --foreground`。
2. 用无头浏览器在 1440×900 下登录并导入样例数据后，对各路由截图覆盖 `web/<页面>.png`。
3. 启动 Android 模拟器并安装最新 debug APK，用同一账号数据导入样例后，通过 CDP 切换 hash 路由并用 `adb exec-out screencap -p` 覆盖 `android/<页面>.png`。
4. 重新计算 `manifest.json` 中的 `bytes`、`width`、`height` 与 `sha256`，并在提交说明中写明 UI/样式变更。
