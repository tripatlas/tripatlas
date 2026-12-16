# TODO

本文件记录尚未完成的工作与后续设计边界。产品定位、配置与验证命令见 [README.md](README.md)，实现约束见 [AGENTS.md](AGENTS.md)。

## Web 在线 UI 收口

- [ ] 将剩余在线页面迁入 `packages/ui/src/online` 并改为只调用注入服务：
  - [ ] `SharePage`（公开分享只读页、分享密码与 `ApiError` 适配）
  - [ ] `ImportPage`、`PlanDetailPage`、`ExpenseTab`、`ItineraryTab`、`DraftReviewPage`
  - [ ] `TemplatePage`、`TeamTab`、`AdminPage`
- [ ] 迁移这些页面依赖的组件与 hooks，并让 `apps/web` 保留薄包装或按需调整测试：
  - [ ] `usePermissions`、`useTripShell`、`useLiveRecord`、`useItineraryEditing`
  - [ ] `TripSurface`、`RecordOverlay`、`MapView`、`VersionSwitcher`、`SettlementPanel`
  - [ ] `ExpenseForm`、`ReceiptDialog`、`ImportPrecheckPanel`
  - [ ] `AiDrawer`、`PlatformAiGeneratePanel`、`PendingDrafts`、`DraftActionBar`、`DraftReview`、`McpConnectionPanel`
  - [ ] `AdminAiSettings`、`AdminMcpSettings`
- [ ] 扩展 `OnlineServices` 与 `AuthPort` 覆盖剩余领域：成员管理（邀请/改角色/移除）、行程版本与草稿工作流、账单与收据、结算、模板、公开分享、平台管理、平台 AI 生成/任务/配额、MCP 管理、管理端 AI 与 MCP 配置。
- [ ] 实现真正连接 `packages/core` 契约的在线 HTTP 适配器，替换当前 `apps/web/src/services/onlineServices.tsx` 对旧 `data/repository`/`api` 的委托；统一错误映射、鉴权头、会话恢复与请求取消。
- [ ] 把在线启动入口、路由、主题与必要外壳统一到共享 UI + 适配器组合；API 基地址支持在启动时注入并让下载、上传、导出地址统一基于该地址。
- [ ] 全部页面迁完后删除 `apps/web` 中重复的旧页面、组件、hooks 与 `data/repository.ts` 中不再使用的数据访问代码，并保持 Web 现有 400 条行为测试不回退。

## 服务端与共享核心

- [ ] 将 `apps/server` 其余业务模块改为调用共享核心用例与校验：`plans`、`members`、`itinerary`、`expenses`、`drafts`、`templates`、`ai`；路由只保留请求解析、鉴权上下文与响应映射。
- [ ] 保留并回归服务端在线专属能力：认证、RBAC 执行、审计、幂等、公开分享、平台管理、MCP、平台 AI 配额与同步；服务端始终重新执行权限与校验。
- [ ] 清理服务端重复的业务实现与已迁出的规则副本，保证本地核心与服务端使用同一套规则；当前已复用共享规则的范围为记账校验与分摊、行程字段净化与 CRS 归一化、计划预算估算。
- [ ] 为服务端补充 `.env.example` 与部署文档，新增 Dockerfile、Compose 以及 PostgreSQL/SQLite 集成测试（仓库当前没有 Docker 相关文件）。

## Android 本地端与发布

- [ ] 在 API 26 模拟器/真机上完成启动、迁移、读写、地图与 AI 实测；当前实测设备为 API 37。
- [ ] 完成设备级异常验收：低存储写入失败、升级失败提示与恢复、恢复替换过程中断、备份损坏、进程被杀后的数据保留。
- [ ] 验证更多外部模型服务的直连兼容性；当 WebView CORS 限制用户配置的模型地址时，提供经原生网络插件的传输回退（不经过平台代理，继续沿用 `AiTransport` 端口）。
- [ ] 补充应用前后台切换、WebView 重建与生命周期恢复验证；检查 WebView 剪贴板受限时的原生剪贴板适配。
- [ ] 配置 Android release 签名（keystore 不入库）与可重复的发布构建流程，产出已签名 APK/AAB；发布前检查构建产物不包含模型密钥。
- [ ] 将关键设备流程纳入可重复的自动化验收或持续集成。

## 后续单独设计

以下内容不属于当前首版本地运行链路，不在本地数据层预留空壳实现：

- [ ] 跨设备同步与可选远程服务端连接：单独设计协议、身份与数据合并规则；远程连接不能自动把本地空间变成账号离线档案。
- [ ] 浏览器端本地离线存储（例如 SQLite WASM/OPFS 适配器）。
- [ ] PC 桌面客户端与 iOS 客户端。
