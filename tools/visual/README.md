# 共享 UI 视觉回归

独立于应用测试的确定性截图比对工具，用于捕获共享 React UI（`@tripatlas/ui/online`）的视觉回归。

## 范围与边界

- 只验证共享 UI 自身：固定 fixtures、能力档案、字体（Noto Sans SC Variable）、时区、时钟、随机数、动画与视口，阻断全部外部网络（地图走共享降级示意图）。
- 基线按视口分别维护：`desktop`（1440×900）与 `mobile`（411×923），各自与自身历史基线比较。
- 不做 Web 与 Android 像素对比：平台能力差异、宿主安全区与原生选择器不属于共享 UI 回归；能力矩阵由行为测试覆盖，Android 宿主差异由宿主布局断言覆盖。
- 覆盖页面：计划列表、行程详情、账单、导入、同步冲突、草稿工作台（改动清单 / 逐日对比 / 完整预览）、公开分享页（`tools/visual/src/fixtureData.ts` 提供静态数据）。

## 使用

本地与 CI 都以固定 Playwright 镜像（`mcr.microsoft.com/playwright:v<package-lock 中的 playwright 版本>-noble`）为唯一渲染环境：

```bash
# 与已提交基线比较（失败时在 tools/visual/artifacts/ 输出实际图与 diff）
npm run visual:docker:test

# 显式更新基线（需要时运行并审阅截图差异后再提交）
npm run visual:docker:update

# 只跑部分视口或页面
npm run visual:docker:test -- --target=desktop --page=itinerary
```

- 需要本机已安装并启动 Docker（Docker Desktop / daemon）；容器内首次运行会按 `package-lock.json` 自动 `npm ci`，依赖缓存于命名卷 `tripatlas-visual-node_modules`。
- `tools/visual/artifacts/` 为临时对比产物，不提交。
- 差异阈值默认 0 像素；可通过 `VISUAL_MAX_DIFF_PIXELS` 临时放宽排查。
- 固定镜像内已包含与依赖版本一致的 Chromium、系统库与字体，Windows 本机无需安装 Playwright 浏览器；**不要用其他浏览器或平台生成/提交基线**。
- 宿主机直跑（本机已安装 Playwright 浏览器时）：`npm run visual:test` / `npm run visual:update`。本地未安装浏览器时可用已装 Edge/Chrome 做快速预览：`VISUAL_CHANNEL=msedge npm run visual:test`；此模式不得用于 `--update`。
- 基线路径：`tools/visual/baseline/<target>/<page>.png`。
