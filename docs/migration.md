# 从 platform 迁移记录

## 迁移基线

- 来源仓库：`tripatlas/platform`
- 基线标签：`v0.4.0`（附注 tag，指向提交 `86151f8` `chore(release): 升级平台版本至 0.4.0`）
- 版本状态：platform 根 / `apps/web` / `apps/server` 版本已统一到 0.4.0；`packages/shared` 在本仓迁移后版本为 0.4.0 并设为 `private`
- 原则：按模块迁移，新仓模块接管后 platform 对应模块冻结；业务规则与校验只有一份实现，不复制旧代码

## 已完成迁移

### `packages/shared`

- 来源：`platform/packages/shared`（标签 `v0.4.0`），111 个源文件/脚本/测试文件（含 `__fixtures__`、渲染器运行时生成脚本）
- 变更：package.json 版本 0.4.0 / private；移除 publishConfig 等发布配置；统一 `.js` 说明符；5 处无行为变化 lint 清理及失效 eslint-disable 注释移除
- 验证：typecheck、427 用例 / 33 文件、build、根 lint 全过
- 共享规则抽取（在线收口第一步）：
  - `shared/src/expenses/rules.ts`（导出 `@tripatlas/shared/expenses`）：日期校验、账单更新补丁净化、换汇金额、四种分摊方式份额计算与 `ExpenseRuleError`；服务端 `expenses/service.ts` 改为调用该实现并仅做 `AppError` 映射，本地核心日期校验复用同一日期规则。
  - `shared/src/itinerary/rules.ts`（导出 `@tripatlas/shared/itinerary`）：行程顶层字段白名单、记账域字段黑名单与剥离、入口 CRS 归一化；服务端行程/草稿复用共享实现；本地核心保存行程版本前同样净化（剥离记账字段、拒绝未知字段、CRS 归一化）。
  - `shared/src/budget/index.ts` 新增 `estimateBudgetYuan(input, travelers)`：兼容行程对象与 `data_json` 字符串，过滤结构合法项、非法人数按 1、异常/无数据返回 0，取节俭与舒适合计中点；服务端 `plans/service.ts` 与本地核心 `planService.ts` 的计划摘要 `budget_estimate_yuan` 统一复用该口径（修正本地原先逐项 `high` 相加的偏差）。
  - 新增 14 条共享规则/口径用例；`@tripatlas/server` 260 用例与 `@tripatlas/web` 400 用例回归全过。

### `apps/server` 与 `apps/web` 在线基线

- 来源：`platform/apps/server`、`platform/apps/web`（标签 `v0.4.0`），本阶段保留原在线行为实现作为回归基线
- 变更：包名 `@tripatlas/server` / `@tripatlas/web`、版本 `0.4.0`、依赖本仓 `@tripatlas/shared`；新根 `package-lock.json`；排除原 `backups/`、`data/`、`.env*`；无行为 lint 清理
- 验证：`@tripatlas/server` 24 文件 / 260 用例全过；`@tripatlas/web` 72 文件 / 400 用例全过；根 lint、hygiene 通过
- 说明：web 生产构建按原逻辑要求高德/腾讯地图凭证（测试模式跳过），当前未配置凭证

### `packages/core`（平台无关业务核心）

- 依赖 `@tripatlas/shared`；不依赖 DOM / Node / React / SQLite 驱动 / 平台 API
- 领域端口 `WorkspaceStore`（计划、成员、行程版本、账单、草稿、模板、AI 任务、元数据仓储 + 事务）
- 应用服务 `createWorkspaceApp(deps)` 组合：
  - `plans`：列表摘要、创建（自动生成本地所有者成员）、编辑、软删/恢复
  - `members`：本地成员增改、退出、所有权转让；本地成员仅用于记账与分摊，不是账号系统
  - `itinerary`：版本列表/详情/保存/恢复（新建版本）/删除；自动派生 phases、版本号、生效版本切换
  - `expenses`：记账校验、均摊/自定义分摊（shared split）、自动阶段归属（shared phase）、软删恢复、结算（shared settle）与统计
  - `drafts`：AI 草稿列表、采纳为行程版本、拒绝
  - `templates`：从当前生效行程保存模板、从模板实例化新计划与版本、重命名、删除
  - `ai`：AI 配置（非密钥元数据入库，API Key 走 `SecretStore`）、连通性测试、本地直连生成/编辑、任务幂等记录；使用 `@tripatlas/shared/ai` 的 `parseGenerationOutput` 严格校验输出
  - `data`：导出独立离线 HTML（`@tripatlas/shared/renderer` 的 `renderTripHtml`）、本地导入解析与合并保存（shared parser/merge）、一致性备份导出与整库恢复
  - `workspace`：本地空间信息、重命名、清空

### `packages/local-data`（本地 SQLite）

- `LOCAL_MIGRATIONS`（v1 工作空间表；v2 新增附件表 `attachments`）与 `LOCAL_TABLES` / 列白名单：`meta`、`plans`、`plan_members`、`itinerary_versions`、`expenses`、`drafts`、`templates`、`ai_config`、`ai_jobs`、`attachments`
- `attachments` 表只保存元数据（计划/账单、文件名、MIME、字节数、时间）；文件内容通过 `AttachmentFileStore` 端口存入私有目录（Node 测试用 `createNodeAttachmentFileStore` / `createMemoryAttachmentFileStore`）
- `createSqliteWorkspaceStore(driver)` 实现 `WorkspaceStore`，通过已有 `SqliteDriver` 端口支持事务；`createSqliteBackupPort(driver, nowIso?, files?)` 导出一致性快照（事务读取全部表 + 按元数据内嵌附件 Base64），恢复时校验格式/表/列/附件内容与大小，先写文件再整库事务替换，任一步失败回滚数据库与旧附件文件；旧版无附件备份仍可恢复
- 测试 `test/workspaceApp.test.ts`：真实 `node:sqlite` 驱动跑通计划→行程→账单→结算、关闭重开持久化、HTML 导出/备份恢复、AI 草稿生成幂等与采纳，以及附件保存/读取/删除、备份内嵌、缺失/损坏/超限拒绝、删除空间清理文件、事务失败回滚文件、旧备份兼容

### `packages/ui`（共享本地应用界面）

- 保留阶段 0 `AppRoot` 探针视图（未注入 `services.app` 时使用）
- 新增 `WorkspaceApp`：仅通过注入的 `AppServices.app` 与可选 `platform` 访问能力，不直接 HTTP / SQLite / 浏览器存储
  - 计划列表/新建/编辑/删除/回收站恢复
  - 计划详情：行程版本查看/恢复/删除/存为模板；行程在线地图（Leaflet + OpenStreetMap 瓦片，GCJ-02→WGS-84 纠偏，按天去重标点连线；无坐标/瓦片失败/断网降级为文字行程）；账单记一笔/编辑/删除/恢复/分类统计/每人净额与建议转账；账单收据附件选择/列表/删除；本地成员；AI 草稿查看/采纳/拒绝；导入解析预览与保存版本；AI 生成/编辑；导出离线 HTML（保存/系统分享/复制）
  - 全局模板页与设置页（空间重命名、AI 配置与连接测试、含附件的一致备份导出/恢复、二次确认删除本地数据并同步清理附件文件）
  - 网络状态：通过注入的 `platform.isOnline()` / `platform.subscribeOnline()` 获取（UI 不直接读 `navigator.onLine` 或监听浏览器网络事件）；顶栏显示网络可用/离线中，离线提示横幅区分外部服务（地图/AI）与本地功能，本地核心操作不受影响
  - 系统返回键：监听原生 `tripatlas:back` 可取消事件，依次收起计划详情/新建表单/回收站或返回计划页；根页面不取消时由原生退出应用
- 本地模式能力声明 `createCapabilityProfile('local')` 只包含 externalAi/maps/localExport，界面不提供邀请、多人协作、公开分享链接、平台管理入口
- UI 测试覆盖阶段 0 探针及本地应用壳渲染与无协作/管理入口

### `apps/mobile`（Android 本地 App）

- 阶段 0 探针保留，业务工作空间使用社区 SQLite 驱动的 `tripatlas_workspace` 数据库（打开失败时回退薄插件原生 SQLite），启动时执行迁移
- 升级前若已有数据库且目标版本更高，先 `VACUUM INTO` 生成 `tripatlas_workspace_backup_before_v<版本>_<时间>.db` 副本；备份或迁移失败则抛错停止加载业务数据，原数据库不被覆盖
- 原生插件：
  - `TriAtlasSecure`：Android Keystore 主密钥 + AES-GCM，密文写应用私有 SharedPreferences，用于保存 AI API Key（`SecretStore` 端口）
  - `TriAtlasPlatform`：SAF 系统文件选择器保存文本文件、选择附件文件（上限 5 MB，返回 Base64）；写入缓存目录经 FileProvider + 系统分享面板分享离线 HTML / 备份 JSON（`PlatformAdapter` 端口）
  - `TriAtlasFiles`：附件私有目录 `filesDir/triatlas/attachments` 的原子写入/读取/删除/枚举，仅接受安全 ID，经 `AttachmentFileStore` 端口接入核心
  - `ProbeSqlite`：薄原生 SQLite 备选与阶段 0 诊断
- 原生返回键通过 `@capacitor/app` 监听 `backButton` 并派发可取消事件；网络状态通过 `@capacitor/network` 原生插件读取并订阅 `networkStatusChange`，经 `PlatformAdapter` 注入本地界面；AI 传输 `createFetchAiTransport`：App 内直接请求用户配置的外部模型 API，不经过任何 TriAtlas 服务端或平台代理；未配置 env 时使用 App 内设置，`.env.local` 配置会在首次启动迁移到安全存储
- 本地直连生成使用精简提示词以适配免费推理模型的输出额度；输出仍经共享校验器校验，失败写入任务记录并清晰提示
- 实测（Pixel_10a AVD，API 37）：
  - 首次启动生成本地空间、建库 v1；杀进程重启数据保留，第二次启动 `boot.toDoubleRafMs=216ms` 量级
  - 真机流程：新建计划 → 添加成员 → 导入 L1 TripData → 账单 ¥128.50 均摊（两人各 ¥64.25、建议转账正确）→ 导出离线 HTML（SAF 保存打开系统文件选择器并成功取消提示）→ 备份生成 JSON（9 张表）并整库恢复成功
  - 附件与迁移真机流程（Pixel_10a AVD）：旧 v1 数据库升级到 v2 前生成 `VACUUM INTO` 备份，v2 就绪且原有数据保留；账单行添加附件走系统 DocumentsUI 选择文件，文件写入应用私有目录、元数据入库；生成含附件 Base64 的备份并整库恢复成功（含 1 个附件），文件保留
  - 地图与返回键实测（Pixel_10a AVD）：有坐标的行程版本挂载地图后加载 OpenStreetMap 瓦片成功（3 个地点标记 + 连线），无坐标版本显示文字降级提示；系统返回键先关闭计划详情返回计划列表，根页面再按退出应用
  - 原生网络状态实测（API 37 AVD，debug）：开启飞行模式后 `Network.getStatus()` 立即变为 `connected=false`，界面无需刷新即显示「离线中 · 本地功能可用」与离线横幅；关闭飞行模式待蜂窝网络恢复后自动回到「网络可用」并收起横幅
  - Release/R8 构建验证：`assembleRelease` 成功（`minifyEnabled true`，产物 `app-release-unsigned.apk`，未签名发布包不入库）；用本机调试密钥对产物临时签名后安装到模拟器可正常启动、通过 SQLite/Keystore 等插件加载原有本地数据（正式发布需自行配置发布签名）
  - 真实 OpenRouter 免费模型 `nvidia/nemotron-3.5-lightning:free` 直连生成 4 天草稿成功（约 60 秒），草稿采纳后生成 v2 生效版本；密钥保存到安全存储且不进备份/数据库/日志

## 待迁移 / 后续收口（按 RESTART_PLAN）

1. `apps/web` 页面迁入 `packages/ui` / 注入应用服务，HTTP 适配器接入 `core`，清除页面直接 `api/*` / `data/repository` 导入，并保持现有 Web 400 用例与在线流程不回退。当前已完成第一切片：`@tripatlas/ui/online` 提供注入式 `AuthPort`/`OnlineAuthProvider` 的 `SessionProvider`/`useSession`，以及 `OnlineServices`/`OnlineServicesProvider`/`useOnlineServices`；`LoginPage`、`NotFoundPage`、`PlanFormPage`、`InviteAcceptPage`、`PlanListPage`、`PlanProfilePage`、`AdminPlanDetailPage`（超管只读计划详情）、`AccountPage`（个人 AI 配置与 MCP 令牌卡）已迁入，`AiConfigFields`、`McpAccessCard`、`lib/aiAccess`、`lib/clipboard`、`useMcpAccess`、AI/MCP 视图类型同步迁入共享 UI（`OnlineServices.ai` / `OnlineServices.mcp` 由宿主注入），页面只调用注入服务（错误统一为 `OnlineApiError`）；`lib/date`、`lib/format`、`lib/capabilities`、`useAsyncData`、`EmptyState`、`Icon` 同步迁入共享 UI，Web 侧保留同名再导出包装。`apps/web` 保留 `hooks/useSession.tsx`、`pages/*` 兼容包装与 `services/onlineServices.tsx`（把端口委托现有 repository/api 并将 `ApiError` 映射为 `OnlineApiError`，测试保持通过）。其余页面/组件/hooks 仍为原在线基线实现，待继续迁移
2. `apps/server` 其余业务模块（plans / members / drafts / ai 等）改用共享 `core` 用例与校验，保留 Express 传输、认证、RBAC 执行层、审计、幂等、在线分享、管理、配额、同步；在线专属能力不进本地模式（当前仅 expenses 与 itinerary 的纯规则已抽到 shared 并由服务端复用，完整用例委托尚未完成）
3. 本地端后续增强：API 26 真机/模拟器与低存储/恢复异常测试、正式发布签名与构建流水线
4. 同步、多人协作、桌面端按计划后续设计，首版不引入 outbox / CRDT / 本地远程自动合并

## 已知注意

- 根 typecheck 依赖 `@tripatlas/shared/dist`：新环境或类型报错前先 `npm run build --workspace=@tripatlas/shared`
- platform 的 `apps/server`、`apps/web` 仍依赖 platform 自己的 shared 副本；迁移期避免两边同时修改共享规则
- 迁移下一模块时在高版本 platform `main` 上另行操作，不覆盖已迁移模块
