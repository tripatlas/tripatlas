# TODO

本文件记录尚未完成的工作与后续设计边界。产品定位、配置与验证命令见 [README.md](README.md)，实现约束见 [AGENTS.md](AGENTS.md)。

## Web 在线 UI 收口

- [x] 将剩余在线页面迁入 `packages/ui/src/online` 并改为只调用注入服务：
  - [x] `SharePage`（公开分享只读页、分享密码与 `ApiError` 适配）
  - [x] `ImportPage`
  - [x] `DraftReviewPage`
  - [x] `PlanDetailPage`、`ExpenseTab`、`ItineraryTab`
  - [x] `TemplatePage`
  - [x] `TeamTab`
  - [x] `AdminPage`
- [x] 迁移这些页面依赖的组件与 hooks，并让 `apps/web` 保留薄包装或按需调整测试：
  - [x] `useTripShell`、`useLiveRecord`、`useItineraryEditing`、`usePermissions`
  - [x] `RecordOverlay`、`TripSurface`、`MapView`、`VersionSwitcher`、`SettlementPanel`
  - [x] `ExpenseForm`、`ReceiptDialog`、`ImportPrecheckPanel`
  - [x] `AiDrawer`、`PlatformAiGeneratePanel`、`PendingDrafts`、`DraftActionBar`、`DraftReview`、`DraftChangeList`、`DraftPreview`、`SandboxPreview`、`McpConnectionPanel`、`McpPromptBlock`
  - [x] `AdminAiSettings`、`AdminMcpSettings`
- [x] 扩展 `OnlineServices` 与 `AuthPort` 覆盖剩余领域：成员管理（邀请/改角色/移除）、行程版本与草稿工作流、账单与收据、结算、模板、公开分享、平台管理、平台 AI 生成/任务/配额、MCP 管理、管理端 AI 与 MCP 配置。
- [x] 实现在线 HTTP 适配器（`apps/web/src/services/http/`），替换旧 `data/repository`/`api` 委托；统一错误映射（`ApiError` 继承 `OnlineApiError`）、鉴权头与分享口令头、会话恢复（`persistSession(null)` 清理令牌并中止进行中请求）、请求取消与 API 基地址派生。
- [x] 把在线启动入口、路由、主题与必要外壳统一到共享 UI + 适配器组合；API 基地址支持在启动时注入并让下载、上传、导出地址统一基于该地址。
- [x] 全部页面迁完后清理 `apps/web` 中重复的旧页面、组件、hooks 与旧数据访问层：删除 `data/repository.ts` 与整个 `api/` 目录，Web 仅保留共享实现的薄包装、在线 HTTP 适配器（`services/http/`）以及少量测试用类型/会话/夹具包装；Web 现有 415 条行为测试保持通过。

## 服务端与共享核心

- [x] 将 `apps/server` 业务模块收敛到共享核心用例与校验：`plans`、`members`、`itinerary`、`expenses`、`drafts`、`ai` 统一复用 `@tripatlas/core` / `@tripatlas/shared` 的计划日期与预算校验、计划摘要指标聚合、成员称呼与联系方式规则、行程入口规则与 SHA-256 指纹、记账基础校验与分摊/金额规则、草稿状态/过期/冲突/记账字段提示规则、AI 配置校验与协议请求/响应规则以及机器可读行程文本渲染；路由只保留请求解析、鉴权上下文与响应映射。服务端保留自有 PostgreSQL/SQLite 仓储适配实现在线查询与在线专属语义，不在共享核心中引入 HTTP、数据库或平台依赖；`templates` 服务端当前没有独立模块。
- [x] 保留并回归服务端在线专属能力：认证、RBAC 执行、审计、幂等、公开分享、平台管理、MCP、平台 AI 配额与同步；服务端始终重新执行权限与校验，现有服务端测试覆盖这些在线专属能力（认证、RBAC、审计、幂等、公开分享、平台管理、MCP、平台 AI 配额与同步共 26 个测试文件）。
- [x] 清理服务端重复的业务实现与已迁出的规则副本，保证本地核心与服务端使用同一套规则：记账校验与分摊/金额换算、行程字段净化与 CRS 归一化、行程结构校验与统一 SHA-256 指纹、计划预算估算与摘要指标、成员称呼/联系方式、草稿状态/过期/冲突与记账字段提示、AI 配置校验与协议请求/响应提取、机器可读行程文本渲染均复用共享规则；服务端仅保留在线专属的鉴权、RBAC、审计、幂等、邀请、SSRF 出网校验、配额与响应映射。
- [x] 为服务端补充 `.env.example` 与部署文档，新增 `Dockerfile`、`docker-compose.yml`、`.dockerignore`、`docker/` 启动/备份脚本，以及 `apps/server/test/db-integration.test.ts` 的 SQLite / PostgreSQL 集成测试（PostgreSQL 需设置 `TEST_DATABASE_URL`）。

## Android 本地端与发布

- [x] 在 API 37 模拟器上完成启动、迁移、读写、地图与 AI 实测；minSdk 保持 26，通过 Android Lint `NewApi` 与代码兼容约束维护最低版本兼容，不单独准备 API 26 模拟器做最低版本验收。已实测：启动与 SQLite v2 迁移、计划创建 / 杀进程持久化、参考行程导入 v1、文字行程与 Leaflet OSM 33 地点地图、账单写入与结算、备份生成 / 复制 / 保存 / 损坏提示 / 整库恢复、断网降级与恢复、模板页、前后台切换；真实外部模型使用 OpenCode Go 网关（`https://opencode.ai/inference/go/openai/v1`）免费模型 `subq-savant-1.4-free` 实测连接测试 200 且模型回复 OK，并成功生成「草稿已生成（2 天）」的待审草稿（共享 AI 协议已支持 Go 网关稳定会话头，本地提示词已补齐当前契约字段、提醒分类与预算 `node_key` 约束）。
- [x] 完成设备级异常验收：低存储写入失败、升级失败提示与恢复、恢复替换中断、备份损坏、进程被杀后的数据保留。已在 API 37 模拟器验证：填满 `/data` 后创建计划报 `database or disk is full (code 13)`、既有计划保持完好，释放空间后写入恢复成功；将本地库置为 `user_version=1` 并制造 v2 迁移冲突后，启动显示「本地数据库升级失败」并停止加载业务数据，原库与 `tripatlas_workspace_backup_before_v2_*.db` 升级前备份保留，恢复原备份后正常启动且计划数据完整；用含重复主键的备份触发恢复事务中途失败并完整回滚，现有计划不变；损坏 JSON 备份提示「备份文件不是有效的 JSON」且不影响现有数据；强制停止并重启 WebView 后计划数据保留。
- [x] 验证更多外部模型服务的直连兼容性；当 WebView CORS 限制用户配置的模型地址时，提供经原生网络插件的传输回退（不经过平台代理，继续沿用 `AiTransport` 端口）。已完成：新增 `TriAtlasHttp` 原生传输与 `createFallbackAiTransport`（fetch 失败后经原生插件直连，双通道失败合并提示），补移动端单测；API 37 模拟器已用不可达地址验证 fetch 失败后进入原生回退并合并双通道错误；另以 OpenCode Go 网关 + 免费模型 `subq-savant-1.4-free` 实测连接成功并成功生成待审草稿。
- [x] 补充应用前后台切换、WebView 重建与生命周期恢复验证；检查 WebView 剪贴板受限时的原生剪贴板适配。已完成：`PlatformAdapter.writeClipboardText` 端口与 `TriAtlasPlatform.copyText` 原生实现，本地 UI 复制优先走平台端口并回退 WebView，补单测；API 37 模拟器验证后台 / 前台切换、强制停止后重建 WebView 的计划数据与 Capacitor 配置保持，以及禁用 WebView `navigator.clipboard` 后复制备份 JSON 改走原生剪贴板（系统剪贴板内容长度与备份一致，不再依赖 WebView 剪贴板权限）。
- [x] 配置 Android release 签名（keystore 不入库）与可重复的发布构建流程，产出已签名 APK/AAB；发布前检查构建产物不包含模型密钥。已完成：`keystore.properties` 签名配置（实例模板入库、密钥文件忽略）、`android:release` 脚本与 `check-release-secrets.mjs`（扫描 Web 资源与 APK/AAB 条目并累加扫描计数，补单测）；已用临时测试 keystore 验证 `android:release` 产出签名 APK/AAB 并通过 `apksigner` 签名校验与密钥扫描。正式发布时在 `keystore.properties` 配置你自己的 keystore 即可复用同一流程。
- [ ] 将关键设备流程纳入可重复的自动化验收或持续集成：已把移动端 AI 传输回退、剪贴板适配、发布密钥扫描纳入工作区测试；`apps/mobile/scripts/device-smoke.mjs`（`npm run device:smoke --workspace=@tripatlas/mobile -- --serial <设备> [--write] [--lifecycle] [--install]`）通过 adb + WebView CDP 验证 20 项：启动与本地模式、Capacitor 日志关闭、插件注册、原生剪贴板写入、前后台切换、主要 Tab、备份快照生成、WebView 剪贴板受限时复制备份 JSON，以及强制停止后 WebView 重建、数据保留与 Capacitor 配置恢复；API 37 模拟器已通过。低存储、升级失败与恢复事务中途失败目前通过设备侧故障注入实测，尚未纳入一键脚本。

## 合并 platform 后续提交（基线 86151f8）

- [x] 合并 `tripatlas-platform` 在 `86151f8` 之后的提交：`579112e`（城际交通分类、节点级预算归属与费用面板联动）与 `7bd9796`（空行程入口与模板包导回入口）；先完成合并，再继续 `TripSurface`/`MapView` 在线 UI 迁移，避免重复改动同一批文件。
- [x] 手工合并与 tripatlas 分叉的文件：`packages/shared/src/constants/enums.ts`、`packages/shared/src/budget/index.ts`、`apps/web/src/components/TripSurface.tsx`、`RecordOverlay.tsx`、`apps/web/src/lib/promptTemplate.ts`、`apps/web/test/ai-mcp-create.test.tsx`；保留 tripatlas 的共享规则抽取与测试稳定性修复。
- [x] 同步平台新契约到本地核心与界面：统一当前 `CostCategory`，更新 `packages/core`、`packages/local-data` 与 `packages/ui` 中的类别与预算项处理，移除旧行程数据迁移与类别重写兼容，相关测试按当前契约覆盖。
- [x] 补充并回归平台新增测试与渲染基线：`packages/shared/test/live/attribution.test.ts`、`apps/web/test/expense-attribution.test.ts`、`apps/web/test/expense-form-date.test.tsx` 及更新后的快照/夹具；同步 `README.md`/`AGENTS.md` 的费用类别与归属口径。
- [x] 移植 `86151f8` 之后的平台提交并映射到当前分层：`f82a5f1` 修正 MUI 间距、`fd0e713` 统一当前契约并移除旧行程迁移兼容、`b950a7c` 对齐导出 HTML 与地图交互、`598fcdd` 补齐账单日期测试成员字段、`9c09e52` 移除契约附录入口、`edef26f` 统一 MUI X DatePicker、`779defa` 修复导出地图弹窗与费用顺序并补过渡动画；渲染基线更新到 renderer 1.5。
- [x] 建立后续 platform 新代码合并约定：记录已合并的 platform 基线提交；每次合并按 `packages/shared` → `packages/core`/`local-data` → `packages/ui` → `apps/web` 薄包装的顺序进行，已迁入共享 UI 的页面改动只落到共享 UI，已抽入共享包的规则同步服务端与本地核心，避免再次分叉。当前已合并 platform 基线：`86151f8` 之后的 `579112e`、`7bd9796`、`f82a5f1`、`fd0e713`、`b950a7c`、`598fcdd`、`9c09e52`、`edef26f`、`779defa`。

## 后续单独设计

以下内容不属于当前首版本地运行链路，不在本地数据层预留空壳实现：

- [ ] 跨设备同步与可选远程服务端连接：单独设计协议、身份与数据合并规则；远程连接不能自动把本地空间变成账号离线档案。
- [ ] 浏览器端本地离线存储（例如 SQLite WASM/OPFS 适配器）。
- [ ] PC 桌面客户端与 iOS 客户端。
