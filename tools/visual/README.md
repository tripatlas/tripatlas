# 共享 UI 视觉回归

独立于应用测试的确定性截图比对工具，用于捕获共享 React UI（`@tripatlas/ui/online`）的视觉回归。

## 范围与边界

- 只验证共享 UI 自身：固定 fixtures、能力档案、字体（Noto Sans SC Variable）、时区、时钟、随机数、动画与视口，阻断全部外部网络（地图走共享降级示意图）。
- 基线按视口分别维护：`desktop`（1440×900）与 `mobile`（411×923），各自与自身历史基线比较。
- 不做 Web 与 Android 像素对比：平台能力差异、宿主安全区与原生选择器不属于共享 UI 回归；能力矩阵由行为测试覆盖，Android 宿主差异由宿主布局断言覆盖。
- 覆盖页面：计划列表、行程详情、账单、导入、同步冲突、草稿工作台（改动清单 / 逐日对比 / 完整预览，`tools/visual/src/fixtureData.ts` 提供静态数据）。

## 使用

```bash
# 与已提交基线比较（失败时在 tools/visual/artifacts/ 输出实际图与 diff）
npm run visual:test

# 显式更新基线（需要时运行并审阅截图差异后再提交）
npm run visual:update

# 只跑部分视口或页面
node tools/visual/run.mjs --target=desktop --page=itinerary
```

- `tools/visual/artifacts/` 为临时对比产物，不提交。
- 差异阈值默认 0 像素；可通过 `VISUAL_MAX_DIFF_PIXELS` 临时放宽排查。
- 本地未安装 Playwright 浏览器时可用已装 Edge/Chrome：`VISUAL_CHANNEL=msedge npm run visual:test`；CI 使用与依赖版本一致的固定 Playwright 镜像（`mcr.microsoft.com/playwright:v1.66.1-noble`），基线以该环境生成和比对。
- 基线路径：`tools/visual/baseline/<target>/<page>.png`。
