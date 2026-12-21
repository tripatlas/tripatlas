# TODO

本文件只记录尚未开始或尚未完成的待办事项，不保留已完成记录；按工作方向组织，完成后直接移除。项目说明见 [README.md](README.md)，开发约束见 [AGENTS.md](AGENTS.md)。

## 外部 AI 交互体验优化

- [ ] `feat(ui)`：外部 AI 面板步骤化引导，提示词展示包含范围（相关天 / 地点 / 全部住宿与预算摘要），修改要求变化时提示重新复制；「和 AI 改」与「生成行程」共用引导组件。
- [ ] `feat(ui)`：补丁卡片粘贴即校验并展示改动摘要，支持选择 JSON 文件、切换「整份 Trip v1 JSON」修改兜底，解析/校验失败时一键复制纠错提示词。
- [ ] `feat(drafts)`：草稿保存 AI 修改说明（`ai_reply`），评审页展示；打回回话补充可执行修改指向。
- [ ] `feat(mcp)`：MCP 直写正式版本工具（`create_version` / `adopt_draft`）默认不暴露，由超管显式开启后才可用；补充 MCP 状态与排障引导。
- [ ] `perf(ui)`：移动端外部 AI 补丁卡固定操作栏并精简长提示词展示。
- [ ] `test(ai)`：收集真实模型输出样本作为补丁解析回归用例，并按失败类型做统计埋点。

## 暂不纳入当前方案

以下事项暂不纳入当前方案，后续根据产品规划与迭代需要重新评估：

- [ ] 端到端加密。
- [ ] 本地数据库加密。
- [ ] 在线无停机回填与双写。
- [ ] 多应用实例与共享限流。
- [ ] 附件断点续传与分块上传（保持 5 MiB 单请求上限）。
- [ ] 本地模式不引入后台常驻同步、定时器或 Worker；同步仅在回前台、网络恢复与手动操作时触发。
- [ ] PC 桌面端（Windows / macOS / Linux）：以 Android 为功能基线，暂不纳入当前方案。当前 `apps/desktop` 仅为 Tauri 2 在线 Web 壳，后续按以下任务重构：
  - [ ] 删除现有 Tauri 在线 Web 壳旧代码：移除 `apps/desktop/src-tauri`、`host.js`、Tauri 配置与构建脚本、相关静态测试、依赖引用及文档中的 Tauri 桌面壳说明。
  - [ ] 技术选型改为 Electron + TypeScript 共享本地客户端运行时：主进程承载本地 SQLite、文件、安全存储与同步 HTTP，渲染进程复用共享 UI 与共享本地客户端服务层；不要求用户安装 Node，不启动本地 HTTP 服务，不复制业务规则。
  - [ ] 抽取平台无关的本地客户端运行时：将 `apps/mobile/src` 中共享的服务装配、SyncPort、在线扩展与同步触发等下沉为共享模块，Android/iOS 保持复用，桌面仅提供宿主适配器。
  - [ ] Electron 宿主适配层：基于 `packages/local-data` SQLite 驱动的本地数据库、事务、迁移与备份恢复；系统安全存储（OS 凭据库/`safeStorage`）；附件与文件选择/保存/分享；剪贴板；网络状态与前后台/回前台触发；原生同步 HTTP 通道（严格 TLS、禁止跨源重定向、大小/超时/取消限制与鉴权头保护）。
  - [ ] 共享 UI 桌面适配与验收：窗口缩放、键盘/快捷键、菜单、桌面布局、地图与离线降级行为与共享 UI 一致。
  - [ ] Electron 安全基线：启用 `contextIsolation` 与 `sandbox`、关闭 `nodeIntegration`、仅暴露最小 preload IPC 白名单并校验参数、严格 CSP、禁止加载远端页面与不安全权限；自动更新必须校验签名。
  - [ ] 打包与发布：Electron 打包配置（Windows NSIS、macOS DMG、Linux AppImage/deb）、代码签名/notarization、自动更新源与校验；完成跨平台 CI 构建与端到端测试后再接入正式发布流程。
  - [ ] 测试与对标：逐项验证本地空间与 SQLite 迁移、离线编辑与同步、冲突解决、附件、备份恢复、导入导出、地图/AI 与多端收敛；补 Electron 端到端测试及三平台冒烟。
- [ ] iOS 客户端：以 Android 为功能基线，暂不纳入当前方案。当前 `apps/ios` 已有宿主插件与静态测试，后续按以下任务补齐：
  - [ ] 补齐 iOS 原生插件集成：显式链接 Capacitor App/Network 或通过端口自研实现，移除共享层对 Android `backButton` 的假设。
  - [ ] 明确 SQLite 驱动策略：iOS 默认使用原生 `TriAtlasSqlite`（或正式接入社区插件），取消“社区插件失败后回退”的异常驱动路径，并在 iOS 上运行驱动契约测试。
  - [ ] 建立真实 iOS 构建门禁：macOS/Xcode 编译、模拟器测试、Swift 插件测试与共享 JS 集成测试，替换纯源码字符串断言。
  - [ ] 真机冒烟：本地空间、SQLite 迁移与备份恢复、Keychain、附件/文件选择与保存分享、同步 HTTPS（TLS/重定向/取消/超时）、前后台与网络恢复触发、安全区/键盘/深链。
  - [ ] 完成签名、TestFlight/App Store 分发资料与审核配置。
  - [ ] 恢复独立 iOS CI 与发布流程前，先通过上述对标验收。
