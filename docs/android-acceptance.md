# Android 模拟器验收记录

日期：2026-12-19

## 环境

- 设备：Android Studio 自带模拟器 `Pixel_10a`，Android 17（API 37），x86_64，1080×2424，density 420；WebView `com.google.android.webview 149.0.7827.5`。
- 双端同步冒烟同时运行两台只读实例：`emulator-5554`（CDP 9222）与 `emulator-5556`（CDP 9223）。
- 渲染：模拟器无窗口运行，SurfaceFlinger 使用 `Android Emulator OpenGL ES Translator (Google SwiftShader)` 软件渲染。
- 构建：`npm run android:assemble --workspace=@tripatlas/mobile`（JDK 使用 Android Studio 自带 JBR，debug APK）。

## 验收项

| 验收项 | 结果 | 说明 |
| --- | --- | --- |
| 无账号首次启动 | 通过 | `pm clear` 后启动直接进入共享 UI `#/plans` 空态；底部只有「我的计划 / 生成行程 / 设置」，无登录、注册、平台管理入口；`history.state.idx=0`。 |
| 升级迁移 | 通过 | 用 `adb install -r` 覆盖安装旧本地壳 APK，保留原 SQLite；共享 UI 计划列表直接读出旧空间 6 个计划。 |
| 返回键 | 通过 | 行程详情页按返回键回到计划列表；在根路由（`idx=0`）按返回键回到系统桌面。地图浮层历史通过宿主 `overlayHistory` 端口接入。 |
| 安全区 | 通过（修复后） | 竖屏 `env(safe-area-inset-top/bottom)=55px/24px`，横屏为 `53px/24px/55px`（上/下/左）。实测顶栏曾与系统状态栏重叠，已修复 `.ta-topbar` 高度与顶部内边距并从截图复核。 |
| 软键盘 | 通过 | 开启 `show_ime_with_hard_keyboard=1` 后聚焦设置页空间名称输入框，IME 显示，WebView 视口高度 923→587 CSS px，输入框保持可见且页面可滚动。 |
| 横竖屏 | 通过 | 411×923 与 923×411 切换正常；横屏无横向溢出，宽屏下自动切换为顶部导航并预留刘海左右安全区。 |
| 44px 触控目标 | 通过 | 实测可见按钮、IconButton、底部 Tab 链接最小高度均为 44px（新建计划、更多、打开行程、多行操作按钮）。 |
| 离线读写 | 通过 | 开启飞行模式后修改计划标题并保存，计划列表立即显示新标题；关闭飞行模式后继续使用。 |
| 地图降级 | 通过 | 本地无地图凭证时渲染 `ta-map-degraded` + `#map-sketch` 示意图（样例行程 32 个地点），不加载高德/腾讯外部脚本。 |
| 剪贴板 | 通过 | 原生插件直接写入验证之外，通过 UI 路径「生成行程 → 交给外部 AI → 复制提示词」触发 `host.copyText`；`dumpsys clipboard` 文本长度 `T(2763)` 与提示词长度一致（Android 17 隐藏来源包名）。 |
| 备份导出/恢复 | 通过 | SAF 导出备份到 `/sdcard/Download`，隐藏文件输入注入恢复后整页重载且计划数据保留；坏备份（重复主键）显示 UNIQUE 约束错误且原数据无损。 |
| 升级/低存储故障 | 通过 | 升级失败停止加载业务数据并保留原库；填满 `/data` 后注入大备份触发 `database or disk is full (code 13)`，清理后数据完好并可继续新建计划。 |
| 行程导入与草稿采纳 | 通过（修复后） | 导入 47,714 字节合成样例（9 天、34 地点、38 条预算）并采纳为 v1；记账表单新增 ¥268 账单并正确结算。 |
| 显式绑定同步与冲突解决 | 通过 | 两个模拟器运行 `sync-https-smoke.mjs` 全部 9 步 39 项：登录不改远端、绑定预览与 409 自动重预览、断网/维护窗口收敛、并发冲突双端可见并保留候选解决、回前台自动同步并刷新冲突页、解绑、备份恢复后未绑定。 |

## 验收中发现并修复的问题

1. `3873434 fix(ui): 绑定预览过期时自动重新预览`：共享同步中心补齐 409 `PREVIEW_STALE` 后自动重新预览，并要求用户重新确认。
2. `7eb85a3 fix(ui): 同步端口事件驱动冲突视图刷新`：Android WebView 回前台不可靠触发 `focus/visibilitychange`；冲突页与入口改为订阅本地 `SyncPort` 的 `data-changed / conflict / binding` 事件自动刷新。
3. `ab158a9 fix(local-data): 事务内权限校验复用同执行器绑定`：真机路径下，草稿采纳 / 模板实例化 / 行程导入在同步写入桥事务内调用权限校验，经原生串行 SQLite 驱动队列二次查询造成死锁；改为在事务仓储上携带同执行器 `operatorBinding`，并增加串行驱动回归测试。
4. `b3a0f57 fix(ui): 顶栏预留顶部安全区`：全屏 WebView 下顶栏未让出状态栏，竖屏/横屏均与系统图标重叠；顶栏高度与 `padding-top` 计入 `env(safe-area-inset-top)`。

## 性能基线（模拟器，SwiftShader）

> 仅代表当前 API 37 x86_64 无窗口模拟器的软件渲染基线，不等同于低/中端真机。低/中端真机复测仍是 TODO 项。

### 冷启动（3 次，`am force-stop` 后启动）

| 指标 | 第 1 次 | 第 2 次 | 第 3 次 |
| --- | --- | --- | --- |
| `am start -W` TotalTime | 2250 ms | 2514 ms | 2299 ms |
| `am start -W` WaitTime | 2255 ms | 2517 ms | 2306 ms |
| WebView `performance.now()` 至计划列表可交互 | 6041 ms | 5661 ms | 5967 ms |
| 宿主机从发起 start 到可交互（含 adb/CDP 轮询） | 8245 ms | 8001 ms | 8237 ms |

另有两次重复运行：TotalTime 2274–2538 ms，页面内可交互 5573–6104 ms，宿主机 7672–8378 ms。启动耗时主要为 WebView 初始化、JS 解析与 SQLite 首次读取，`am start -W` 仅覆盖到 Activity 首帧显示。

### 长行程页滚动（9 天样例，`.trip-render-host` 可滚动高度 13,336 px）

| 场景 | 平均帧间隔 | 平均 FPS | P95 帧间隔 | >24ms 慢帧占比 |
| --- | --- | --- | --- | --- |
| 匀速滚动 2,000 px / 2.5 s（约 800 px/s） | 24.3–27.5 ms | 36.4–41.1 | 33.4–49.9 ms | 45.6%–59.8% |
| 全程滚动 13,336 px / 2.5 s（约 5,333 px/s） | 28.8–29.5 ms | 33.9–34.8 | 33.4–49.9 ms | 66.7%–72.4% |

软件渲染下滚动明显低于 60fps；后续优化方向为减少行程渲染器同时挂载的节点/重绘面积，避免在长列表上叠加高成本 `backdrop-filter` 或大面积阴影，并在真机复测。

## 复现命令

```powershell
$env:JAVA_HOME = '<Android Studio 自带 JBR 路径>'
$env:ANDROID_HOME = '<Android SDK 路径>'
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:ANDROID_AVD_HOME = '<AVD 目录>'
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_HOME\platform-tools;$env:ANDROID_HOME\emulator;$env:Path"

npm run android:assemble --workspace=@tripatlas/mobile

# 先启动第一台到 boot_completed，再启动第二台；同一 AVD 需 -read-only
emulator -avd Pixel_10a -read-only -port 5554 -no-boot-anim -no-snapshot-save -no-window
emulator -avd Pixel_10a -read-only -port 5556 -no-boot-anim -no-snapshot-save -no-window

npm run device:smoke --workspace=@tripatlas/mobile -- --serial emulator-5554 --install --write --lifecycle --faults --low-storage
npm run sync:https:smoke --workspace=@tripatlas/mobile -- --install --clear
```

## 视觉基线

两端核心页面（计划列表、行程、账单、导入、同步冲突）的截图基线存于 `fixtures/visual-baseline/`，说明与校验清单见 `fixtures/visual-baseline/README.md` 与 `manifest.json`。

## 限制

- 当前环境没有低/中端 Android 真机，模拟器使用 SwiftShader 软件渲染；性能与触控手感仍建议在真机按 TODO 复测。
- 模拟器为无窗口只读实例，测试数据不跨实例重启保留；截图与验收数据来自 debug 构建。
- 已绑定空间的在线协作/分享扩展端口仍为占位，不在本次验收范围。
