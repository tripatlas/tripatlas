# AGENTS.md

本文件约束 `tripatlas` 单仓内的开发协作与实现边界。产品定位、运行配置、构建发布和验证入口见 [README.md](README.md)，尚未完成的事项见 [TODO.md](TODO.md)。

## 协作与提交

- 提交信息与 PR 标题遵循 Conventional Commits（如 `fix(mobile): 修复…`、`feat(release): 增加…`），类型使用 `feat`/`fix`/`perf`/`refactor`/`docs`/`test`/`build`/`ci`/`chore`/`deps`/`revert` 之一，描述使用中文写清改了什么、为什么；不要添加 `Co-Authored-By` 等 AI 或工具署名。
- 一次提交只包含当前任务涉及的文件，完成后及时提交，不混入无关改动。
- 发布版本号唯一来源是根 `package.json` 的 `version`（语义化版本），发布 tag 为 `v<version>`；Android `versionName`/`versionCode` 由 `scripts/release/version.mjs` 从根版本号计算，并经 `apps/mobile/scripts/run-gradle.mjs` 注入 Gradle，不单独手改。`CHANGELOG.md`、发布 PR 与 tag 由 Release Please 维护，发布流程见 README.md。
- 不提交 `.env.local`、真实 API Key 或令牌、数据库、附件、备份文件、构建产物和签名文件。
- 文档、注释与测试不写本机绝对路径、真实密钥或机器相关的用户目录；路径使用仓库内相对路径。
- 文档与注释描述当前事实和原因，不保留历史变更、阶段编号或与旧实现对比；对外废弃入口按下方规则使用 `@deprecated` 标注替代方案与移除版本。`CHANGELOG.md` 与 GitHub Release 是发布历史记录的唯一例外。
- 新行为需要对应测试；数据库结构或仓储行为改动要同步更新白名单与测试，不能只改实现。

## 文档与验证资产

- 文档只承载长期有效、可维护的架构、契约、运行与规范知识；一次性验收记录、环境相关数据、临时产物、性能数字与操作日志不作为仓库文档，也不从 README 或规范文档引用。
- 测试基线由测试工具管理，必须能够确定性生成、比对并在需要时显式更新；没有自动比对与更新流程的静态快照不作为基线入库。
- README 只保留稳定的架构、运行与验证入口，不记录易过期的检查项数量或单次执行结果。
- 新增文档或 README 链接前确认其长期维护价值与维护责任；同一事实只保留一个权威来源，避免重复维护。

## 事实来源、生命周期与清理

- 执行事实以 `.github/workflows/*`、根 `package.json` scripts、`scripts/` 与 `apps/*/scripts/` 为准；本文件只写长期不变量、约束与人工判断，README 只提供入口并链接对应工作流或脚本，不逐步复述命令、job 列表、PR 类型或 Secrets 清单。
- 代码按对外影响分两轨：无对外影响的死代码、未引用导出、重复实现、过期兼容分支与只描述旧实现的注释/测试直接删除；有对外影响（旧客户端、HTTP API、错误码、同步协议、数据库或备份格式、环境变量/配置键、CLI、原生桥接、MCP 等）在 1.0.0 正式发布前不保留旧入口或旧客户端兼容，直接删除并同步当前客户端与测试。自 1.0.0 正式发布起，已对外契约的入口保留边界薄适配并加 `@deprecated` JSDoc，写清替代方案、原因与最早移除版本，同时保留契约测试；小版本只标记，大版本移除。数据迁移采用 expand/migrate/contract，不修改已发布迁移。
- 周期性大版本发布前执行清理：盘点并移除到期废弃、验证受支持的旧客户端/旧数据/升级与回滚路径、为破坏性变更提供迁移说明、删除无对外影响的遗留实现与临时产物；机器验证、构建、签名和发布命令只引用工作流与 package scripts。
- 临时文件放在系统临时目录或已忽略目录，任务结束前删除；`.slim/deepwork/` 等 harness 本机状态不入库、不被文档引用、不纳入卫生扫描，也不由清理脚本删除。
- `npm run clean` 只按白名单删除可再生的构建、视觉回归与 Android 同步/构建产物，支持 `npm run clean -- --dry-run` 只列出目标；严禁删除 `.env*`、`apps/server/data`、`node_modules`、`.slim/deepwork`、密钥/签名、`keystore.properties`、`local.properties` 或 Android `.gradle`。

## 架构边界

| 位置 | 职责与约束 |
| --- | --- |
| `packages/core` | 纯 TypeScript 的领域核心：契约、金额、分摊、结算、阶段、导入解析、渲染器、预算、权限矩阵、AI 协议与共享规则，以及平台无关的业务用例和端口定义（计划、成员、行程版本、账单、结算、草稿、模板、附件元数据、数据导入导出、AI 任务）。`@tripatlas/core/sync` 提供不依赖 React/MUI 的同步错误码文案、错误提示映射、冲突视图模型、计划类型×路由×能力矩阵与用户文案。不依赖 React、SQLite 驱动或平台 API。 |
| `packages/sync` | 客户端与服务端共用的纯 TypeScript 同步内核：规范寄存器、操作信封、因果上下文、确定性合并与冲突、fork 合并、私有草稿 LWW 规则、协议版本/最低客户端版本协商、计划同步资格条件与统一同步错误码。只由本地数据层与服务端命令层/同步层使用，UI 不直接依赖；不依赖 React、MUI、Node 或平台 API。 |
| `packages/local-data` | 本地 SQLite 数据库的实现细节：迁移、仓储、事务、备份与附件文件存储；通过 `SqliteDriver` 端口支持不同运行环境。Node 驱动只从 `@tripatlas/local-data/node` 子路径导出，供测试和工具使用。 |
| `packages/ui` | 共享 React UI：Web 与移动端（Android/iOS）共用同一套页面、组件、路由、样式与主题；只依赖注入的应用服务与平台端口（含 `@tripatlas/core` 契约与 `@tripatlas/core/sync` 纯视图模型）。共享 UI 自持样式并引用统一 token，不依赖 `apps/web` 或 `apps/mobile` 的全局样式；不得新增第二套平行页面壳。 |
| `apps/mobile` | 移动端共享 JS 运行时与 Capacitor Android 启动入口、原生插件与适配器装配：挂载共享 UI，注入本地应用服务适配器、本地无账号会话、能力档案与平台端口；只承载宿主能力，不实现业务规则。 |
| `apps/ios` | Capacitor iOS 宿主骨架（暂不纳入当前方案，待真机验收与签名分发）：XcodeGen 工程与 Swift 原生插件（SQLite、Keychain、附件、平台文件/剪贴板、HTTP/同步 HTTPS 桥），复用 `apps/mobile` 共享构建产物与共享 UI；只承载宿主能力，不维护独立 CI/发布流水线。 |
| `apps/desktop` | Tauri 2 桌面宿主旧骨架（暂不纳入当前方案，后续计划改用 Electron 重构）：当前仅复用 `apps/web` 在线共享 UI 与宿主端口，注入原生宿主桥（文件保存/剪贴板/重载）；本地优先能力尚未对标 Android，不维护独立 CI/发布流水线。 |
| `apps/web` | Web 启动入口、HTTP 适配器（`services/http/`）与浏览器能力适配：挂载共享 UI，注入共享领域/在线扩展服务、认证端口与路由；只承载宿主入口与适配器，页面、组件与数据访问全部位于共享 UI 与注入服务。 |
| `apps/server` | Express 传输层、认证、RBAC、数据库驱动、审计、幂等、在线分享、平台管理与 AI 配额等在线能力。 |

统一 UI 硬约束：

- 只维护一套页面与组件：Web 与移动端（Android/iOS）共用 `packages/ui` 的实现；禁止在 `apps/web`、`apps/mobile` 或新包中复制平行页面/组件/路由/样式。差异只允许存在于响应式布局、`CapabilityProfile`、注入的服务/平台端口与少量宿主样式。后续完善或新增客户端以 Android 为能力基线，复用共享 UI 与端口设计，不复制业务规则或维护平行页面。
- 统一契约与规则：UI 只依赖 core 定义的共享领域契约与按能力注入的在线扩展端口；禁止在 UI 维护与 core 并行的 DTO、权限矩阵、支付方式、金额/分摊/结算规则或常量副本。在线专属能力缺失时不注入、不渲染入口。
- 平台能力只走端口：剪贴板、文件保存/选择、分享、下载、地图、确认对话框、外链基址、路由历史与返回键必须经端口或共享组件；禁止页面直接使用 `window.confirm`、`navigator.clipboard`、`document.createElement('a')` 下载、`window.location.origin` 拼分享链接或直接操作 `window.history`。需要新能力时先扩展端口并补齐两端实现；页面不得判断 Capacitor/Web 环境来隐藏按钮或改变流程，只读取 `CapabilityProfile` 与核心返回的状态/可执行操作。
- 样式与构建：共享 UI 样式与主题随 `packages/ui` 维护，MUI 主题与 CSS 变量从 `packages/core/src/styles` 同一语义 token 派生，禁止新增硬编码颜色/圆角；移动端构建打包共享 UI 及其依赖，在线专属页面经路由懒加载不进入首屏，禁止复制第二套页面/组件。
- 需求与上述约束冲突时，先修改对应规范文档（如 `docs/sync-design.md`）并取得确认，不得先在 `apps/*` 扩散实现。ESLint 与 `npm run check:architecture` 拦截违规。
- 先复用再新增：新增界面或交互前先检索共享 UI 中已有的组件、样式变量与交互模式；能扩展现有共享能力就不另起一套，确需新增时优先沉淀到共享层，由各页面组合使用。
- 跨页面或跨端重复出现的展示与交互模式必须下沉为共享组件或组合式封装，不在页面内各写一份；共享组件只通过参数与回调表达差异，不绑定具体业务页面。
- 同一语义在各端保持一致的用户体验语言（状态、文案口径、反馈与错误提示），布局与触控尺寸按端响应式适配，不因端不同改变操作流程。
- 共享 UI 的改动需同时验证桌面与移动布局，并补充对应的交互测试或视觉检查；组件 API、尺寸规范与操作步骤写入组件说明或功能文档，不写入本文件。

- 内部包 `@tripatlas/core`、`@tripatlas/sync`、`@tripatlas/local-data`、`@tripatlas/ui` 的 `exports` 均直接指向 TypeScript 源码，不需要单独编译或预构建；应用在自身构建阶段打包（服务端用 esbuild 打包到 `dist`，Web 与移动端用 Vite）。`@tripatlas/core` 的子路径导出（如 `@tripatlas/core/budget`、`@tripatlas/core/expenses`、`@tripatlas/core/sync`）同样指向 `src`。
- 领域规则统一放在 `packages/core`，由本地核心与服务端共同复用，不得各自维护一份有差异的规则。预算与账单共用 `CostCategory`，预算项与账单的关联及有效归属统一由 `@tripatlas/core/live` 的 `resolveExpenseAttribution()` 计算；行程数据只接受当前契约，类别与预算项字段按当前规则校验。
- 导出 HTML 内联的渲染器运行时脚本由 `packages/core` 的 `npm run gen:runtime` 生成到已提交的 `packages/core/src/renderer/runtimeScript.generated.ts`；`npm run check:runtime` 在根校验中比对生成结果。修改 `runtimeProgram` 等运行时源码后必须重新生成并提交。
- 模型供应商与模型的思考强度能力来自 `models.dev` 目录：`packages/core/data/models-dev.snapshot.json.gz` 是随包数据源，`packages/core` 的 `npm run gen:ai-catalog` 将其生成到已提交的 `packages/core/src/services/aiCatalog.generated.ts`，`npm run check:ai-catalog` 在根校验中比对生成结果；在线服务通过 `packages/core/src/services/aiCatalogSource.ts` 的共享构造器从目录源定时刷新并缓存到数据目录，失败时保留当前目录。能力判断、保存校验与预算解析统一走核心目录解析（按服务地址与模型 ID 查找当前生效目录），不在 UI、服务端或协议层按服务商、主机名或模型名写特例；更新随包快照用生成脚本的 `--update` 并提交快照与生成物。
- UI 只通过注入的应用服务访问数据与平台能力，不直接 `fetch`/XHR、不直接访问 SQLite、不直接读写浏览器存储或调用 Capacitor 插件，也不直接 import `@tripatlas/sync` 的操作信封、发件箱或合并引擎。共享 UI 只使用注入的共享领域/在线扩展服务、`AuthPort` 与会话/能力上下文，不直接 import `apps/web` 或 `apps/mobile` 的数据层、API 模块或适配器。
- 页面入口由能力档案决定：未绑定本地空间的能力由 `createCapabilityProfile('local')` 声明，云模式由 `createCapabilityProfile('cloud')` 声明；绑定并处于统一账号会话时，移动入口从服务端 `GET /api/capabilities` 获取账号与计划级能力清单，用 `withServerCapabilities()` 合并后动态裁剪路由与导航；解绑或退出后回退本地静态档案。统一账号会话由设备凭证经 `POST /api/auth/device-session` 换取普通会话，在线扩展适配器复用该会话并通过同步 HTTP 通道访问服务端。在线专属能力（账号登录/注册、邀请协作、公开分享链接、平台管理、平台 AI 配额、MCP 等）只在能力存在且对应扩展端口注入时出现。账号计划库同步作为本地空间的显式扩展能力接入后，页面根据核心返回的同步状态/可执行操作决定绑定、退出、解绑与冲突解决入口，不在页面复制资格矩阵或判断是否处于 Capacitor 环境来隐藏按钮。

## 本地运行、生命周期与隔离

- 移动端客户端不运行 Node，也不启动本地 HTTP 服务。WebView 加载随包构建的 React 资源，React UI 与 `packages/core` 在 WebView 内运行，SQLite 通过 Capacitor 原生插件读写。
- App 不内置任何 TriAtlas 远程服务端地址。未登录、未绑定账号计划库时，应用不向任何 TriAtlas 服务发请求，仅按需访问地图瓦片、用户配置的外部 AI 服务，以及为客户端更新检查与下载访问公开的 GitHub Releases 与配置的镜像地址（仅版本相关 GET，不携带账号或行程数据，不经过自托管服务端；自动检查可在「版本与更新」中关闭）；账号计划库同步只允许连接用户显式配置的自托管服务端地址，且只有用户显式确认「合并此空间并开启同步」后才建立绑定、上传或下载数据。登录、连接服务端本身不改变本地空间、不上传任何数据；同步请求必须经注入的同步端口/服务发出，并遵守 `docs/sync-design.md` 的离线优先、退出只暂停同步、切换账号不推送旧空间等不变量。
- 启动入口是 `apps/mobile/src/services.ts`：打开业务工作空间数据库（优先社区 SQLite 驱动，失败回退原生 SQLite 插件），检查并迁移结构，最后创建应用服务并加载 UI。开发构建在启动时会向独立 `app_probe` 库追加诊断记录；正式构建的探针只保存在内存中，不额外创建诊断数据库。
- 打开数据库、迁移或创建服务失败时，启动流程必须抛出明确错误并停止加载业务数据；禁止吞掉错误后以空库继续启动，禁止自动删除或重建数据库。`apps/mobile/src/main.tsx` 负责展示启动失败原因。
- 用户数据写入必须经过业务用例并提交到 SQLite/附件目录后才算完成；不要依赖常驻后台进程执行未等待的写操作。WebView 重建或进程被回收后，已提交的数据必须保留。
- 应用操作与文件读写失败、外部地图/AI 失败分开提示；外部服务不可用不能导致本地数据不可读或阻塞核心操作。
- 网络状态只通过 `PlatformAdapter` 的 `isOnline`/`subscribeOnline` 获取；移动端适配器使用 `@capacitor/network`，UI 不直接依赖 `navigator.onLine` 或窗口 `online/offline` 事件。

## 原生桥接规则

- 原生层只提供通用宿主能力：SQLite 执行与事务、安全存储、应用私有文件、文件导出与系统分享、返回键、网络状态、生命周期。业务规则、业务表结构与结算逻辑不进入 Java/原生代码。
- 现有插件：`TriAtlasSqlite` 负责原生 SQLite 执行与数据库路径（社区驱动不可用时的回退通道），`TriAtlasSecure` 负责密钥安全存储，`TriAtlasPlatform` 负责文件保存/选择、系统分享与剪贴板，`TriAtlasFiles` 负责附件私有文件，`TriAtlasHttp` 负责模型请求的原生 HTTP 回退，`TriAtlasSyncHttp` 负责同步与在线扩展专用的 HTTPS 通道（GET/POST/PUT/PATCH/DELETE、二进制上限读取、超时/取消、TLS-only、禁止重定向），`TriAtlasUpdater` 负责读取安装版本、白名单 HTTPS 清单文本与测速探测、带 SHA-256 校验的 APK 流式下载、打开未知来源安装权限设置与调起系统安装器；Capacitor 的 `App` 插件用于返回键事件、深链打开与回前台触发同步/更新检查。
- 新增桥接按以下顺序接入：在 `packages/core/src/ports` 定义端口；在 `apps/mobile/src/adapters` 实现适配器；需要原生插件时在插件类和 `MainActivity` 注册；通过 `createWorkspaceApp` 或 `createMobileServices` 注入；补充失败与降级测试。
- 页面不直接调用 Capacitor 插件。宿主能力缺失时由适配器降级或返回明确错误，不让 UI 感知具体插件。
- Android 最低 API 26，`compileSdk`/`targetSdk` 37；工程允许中文路径（`android.overridePathCheck=true`）。原生代码保持 Java/Groovy 即可，确需自定义插件时可用 Kotlin。最低版本兼容通过 Android Lint `NewApi` 与代码兼容约束维护，不单独准备 API 26 模拟器；设备实测覆盖 API 37 模拟器。

## 本地空间、身份与能力差异

- 首次启动创建一个默认本地空间，单用户直接使用，不需要账号、注册或登录。所有者成员由本地核心在创建计划时自动维护，空间名称可在设置中修改。
- 未绑定本地空间的基线能力是 `externalAi`、`maps`、`localExport`；账号计划库同步（`sync`）接入后，本地空间在用户主动登录并显式确认绑定时成为账号计划库的完整离线副本，同步表与业务表同库，离线修改可直接读写并在联网后收敛。账号自有可同步计划要求：未删除、当前账号为 `owner_user_id`、存在且仅存在一个与账号绑定的 active owner 成员、无其他账号关联成员、无未完成邀请、无存活公开分享链接（匿名成员允许）。未绑定时计划页不显示同步状态与冲突入口，不自动上传、下载或合并；设置中的账号同步入口仅用于连接、登录与显式绑定。接口幂等与合并规则由共享内核和服务端命令层负责，UI 不实现合并逻辑。
- 登录状态与本地空间解耦：登录只换取设备凭证，不建立绑定；「绑定」是空间级、仅一个本地空间绑定一个账号计划库；「入同步库 / 已同步计划」是计划级。退出登录只暂停同步并清理本机同步凭证，保留绑定关系、本地副本、游标、冲突与待发操作；切换账号不得把原空间或待发操作推给新账号。解除绑定保留本地数据为独立空间；移除本机副本与清除远端计划库分开确认。备份不包含绑定关系、设备身份、凭证、游标、待发操作、已应用回执、冲突缓存与草稿的账号归属，恢复后回到未绑定状态。当前不做端到端加密，服务端与备份可见明文；详情与用户文案以 `packages/core/src/sync/` 与 `docs/sync-design.md` 为准。
- 本地分享是导出的独立 HTML 快照：明确提示文件包含行程/账单等数据且不会随本地数据更新，不生成依赖服务端的公开链接；已绑定计划的公开分享创建由服务端能力矩阵拒绝。
- 草稿属于「计划 × 作者账号」，仅作者本人及其同账号设备可见；不展示给其他协作者，不进入共享副本、公开分享、版本历史、计划导出与计划寄存器，唯一对外出口是采纳生成的正式版本。私有草稿通过 `/api/sync/v1/private-drafts/{push,pull}` 在作者账号的设备间按 LWW（撤回 > 采纳 > 放弃 > 待确认/打回）收敛，未绑定或凭证失效时仅保存在本机；服务端明文可见，文案不承诺端到端加密，详见 `docs/sync-design.md` §13.4。
- 每个本地空间数据保存在应用私有目录的 SQLite 与附件目录中；实体与计划 ID 全局唯一且创建后不变，本地空间 ID 仅属于本机、不上传。账号计划库绑定时按计划 ID 取并集合并（本地独有上传、账号独有下载、同 ID 走 fork 合并、同名不同 ID 保留两份、缺失不等于删除），不按名称匹配。
- 删除空间或清空数据需要二次确认并明确告知不可恢复；卸载应用会清除沙箱数据，设置页要说明先导出备份。退出、改名或切换设置不得静默删除数据。

## 数据、迁移、备份与安全

- 本地业务表结构、迁移和查询全部由 `packages/local-data` 管理，页面与 `packages/core` 不持有 SQL。迁移定义在 `LOCAL_MIGRATIONS`，每个版本在事务中执行并写入 `PRAGMA user_version`；结构基线在单个版本内一次建好，结构变更直接更新基线与对应测试。改动业务表时同步更新 `LOCAL_TABLES`、`LOCAL_TABLE_COLUMNS` 与相应测试。版本不可变（`plans.active_version_id` 单指针、派生版本与墓碑）、统一成员/附件/账单模型与 `importLevel` 规则等长期约束见 `docs/sync-design.md` §9.6。
- 已有数据库需要升级时，先通过 `VACUUM INTO` 在应用私有 `no_backup/triatlas` 目录生成可恢复副本 `tripatlas_workspace_backup_before_v<目标版本>_<时间戳>.db`，再执行迁移（按前缀保留最近 3 份备份）。备份或迁移失败时抛出中文错误并停止服务启动，保留原数据库与备份，提示用户不要卸载或清除应用数据。
- 数据库备份由 `createSqliteBackupPort` 生成一致快照（`format: "tripatlas-local-backup"`，`formatVersion: 2`），在事务内按列白名单读取业务数据，并把可读取的附件文件以 Base64 内嵌到 `files`；元数据存在但内容未取回的活跃附件记录在 `missingFiles`。不允许在数据库运行期间直接复制数据库与 WAL 文件作为备份。
- 恢复只接受 `formatVersion: 2`，拒绝其它版本；`missingFiles` 记录元数据存在但内容未取回的附件，允许仅元数据恢复。恢复前校验表名、列白名单、附件大小与哈希，拒绝重复/未知/矛盾文件；恢复时先缓存现有附件，写入新附件并在事务中替换数据库，任一步失败都要回滚数据库并恢复原有附件。恢复与清空同时清理 `SYNC_TABLES`，得到未绑定空间。
- 附件元数据存 SQLite，文件实际存放在应用私有目录 `files/triatlas/attachments`。单个附件最大 5 MiB，写入前校验所属计划与账单未删除、清理文件名并检查 MIME；文件写入失败时回滚元数据。删除数据或清空空间时同时清理不再引用的附件文件。
- AI API Key 等敏感凭证只允许通过 `SecretStore` 读写。Android 端由 `TriAtlasSecure` 使用 Android Keystore 主密钥 + AES-GCM 加密后存放在应用私有 SharedPreferences；密钥不得进入 SQLite 明文字段、备份 JSON、日志、诊断输出、文档、测试或仓库。Capacitor 配置固定 `loggingBehavior: 'none'`，禁止桥接日志打印插件参数与返回值（会包含安全存储写入的密钥）。非密钥的 AI 配置（协议、地址、模型）存业务数据库，生成任务状态与结果存任务表。同步设备凭证通过 `SecretStore` 按实例、空间与账号命名空间（`sync:<instanceId>[:<spaceId>]:<accountId>:<key>`）存放，退出、解绑与移除本机副本只清理同步凭证，不触碰 AI Key；Android 关闭系统云备份与设备迁移，详见 `docs/sync-design.md` §9.6。
- AI 生成由本地核心直接调用用户配置的外部模型地址，不经过平台代理；请求超时、输出格式不合法或未返回正文时记录为失败任务并在界面给出原因，不伪装成功。连接测试使用较小输出上限，避免推理模型耗尽输出额度。
- 构建期 `VITE_OPENROUTER_KEY` 等变量会被 Vite 内联进 WebView 资源。`.env.local` 已被忽略，但包含密钥的构建产物或 APK 不能对外分享；分享前删除密钥配置重新构建，或吊销并更换密钥。用户也可以不配置构建变量，直接在 App 设置的 AI 服务配置中填写，密钥只进入安全存储。

## 在线端与服务端边界

- `apps/server` 使用 Express 处理请求解析、认证、RBAC、审计、幂等与响应映射；服务端必须重新执行权限、计划同步资格、基线校验与合并校验，不能信任前端能力判断。公开分享、邀请协作、平台管理、MCP、平台 AI 配额等在线能力以服务端为权威；账号计划库同步由客户端共享内核（`@tripatlas/sync`）与服务端命令层/合并引擎共同实现，已绑定计划只允许命令层写入：未接入命令层的写路由及直接票据写入由中心守卫拒绝（`PLAN_BOUND_COMMAND_ONLY`）。未绑定计划删除单张票据使用 `DELETE /api/plans/:planId/receipts/:receiptId`（需 `expense:update`，participant 仅限自己付款的账单）。分享令牌只以带盐 HMAC 哈希存储，盐缺失时拒绝查询；公开分享 API 与 `/s/:token` 预渲染统一遵守 `frozen` 版本、撤销/过期、最大访问次数与访问计数，`/s/:token` 与公开分享 API 独立限流。管理员重置密码只在响应中返回一次性 `reset_token`，公开端点 `POST /api/admin/password-reset/consume` 凭令牌设置新密码并撤销全部凭证；临时封禁到期后在登录、会话与设备鉴权时自动恢复为 `active`，永久封禁不自动恢复。服务端遵守单实例约束与 `instance_id`/`epoch` 控制文件、受控恢复 CLI 与一致性备份流程，见 `docs/sync-design.md`。
- `apps/web` 保持现有在线功能与接口契约。共享 UI 位于 `packages/ui`，只使用注入端口；Web 适配器位于 `apps/web/src/services/http/`，统一负责请求传输、wire ↔ 领域映射、错误映射为 `OnlineApiError`、鉴权与分享口令请求头、会话恢复和请求取消，不新增页面/组件/hooks 兼容包装或独立数据访问门面副本。
- Web 的 API 基地址来自 `VITE_API_BASE_URL`（空值表示同源，绝对地址需服务端配置 `CORS_ORIGINS`，相对路径用于反向代理）；下载与导出地址必须与所选基地址一致。
- Web 生产构建与开发模式要求配置一组在线地图凭证（高德或腾讯）；测试模式跳过凭证校验，组件测试应为地图适配器提供替身或走降级路径。
- 共享 UI 与各宿主的测试走生产同路径装配；关键页面保留桌面布局与移动端 WebView 的视觉/截图、触摸尺寸、安全区、键盘、返回键、离线与冷启动验收。

## 验证

直接执行根验证或对应工作区命令，无需预先构建内部包：

| 命令 | 用途 |
| --- | --- |
| `npm ci` | 按锁文件安装依赖（Node.js 24+）。 |
| `npm run verify` | 根校验：typecheck、lint、运行时脚本校验、AI 模型目录生成物校验、全部工作区测试、发布脚本测试、仓库卫生检查与架构门禁。 |
| `npm run check:architecture` | 架构门禁：无 Web 兼容包装/第二套 UI 壳、共享 UI 不直连浏览器宿主 API、无硬编码颜色、权限映射引用 core、移动端挂载共享应用根。 |
| `npm run gen:runtime` | 重新生成 `packages/core/src/renderer/runtimeScript.generated.ts`。 |
| `npm run check:runtime` | 校验已提交的运行时脚本与源码生成结果一致。 |
| `npm run gen:ai-catalog` | 从已提交的 `models.dev` 快照重新生成思考强度能力目录。 |
| `npm run check:ai-catalog` | 校验已提交的 AI 能力目录与快照生成结果一致。 |
| `TEST_DATABASE_URL=postgres://... npm test --workspace=@tripatlas/server` | 额外执行 PostgreSQL 迁移集成测试；未设置时仅执行 SQLite 集成测试。 |
| `npm run check:hygiene` | 扫描受版本控制的文本，拦截本机绝对路径、用户目录与模型密钥。 |
| `npm run clean` | 按白名单删除可再生的构建、视觉回归与 Android 同步/构建产物；`-- --dry-run` 只列出目标。 |
| `npm run typecheck --workspace=@tripatlas/<包>` | 单包类型检查。 |
| `npm test --workspace=@tripatlas/<包>` | 单包测试；`@tripatlas/web` 测试不需要地图密钥。 |
| `npm test --workspace=@tripatlas/sync` | 共享同步内核测试（规范寄存器、因果、合并、fork、协议、资格条件与错误码覆盖）。 |
| `npm test --workspace=@tripatlas/core` | 领域核心测试（含 `test/sync/` 下的错误文案、冲突视图模型、能力矩阵与用户文案）。 |
| `npm run build --workspace=@tripatlas/server` | 用 esbuild 打包服务端入口（含迁移、备份与受控恢复 CLI）并复制 SQL 迁移文件。 |
| `npm run build --workspace=@tripatlas/web` | Web 生产构建（需要地图凭证）。 |
| `npm run build --workspace=@tripatlas/mobile` | 构建移动端 Web 资源。 |
| `npm run cap:sync --workspace=@tripatlas/mobile` | 构建并同步 Web 资源到 Android 工程。 |
| `npm run android:assemble --workspace=@tripatlas/mobile` | 同步后构建 Android debug APK。 |

- 本地 SQLite 改动至少运行 `npm test --workspace=@tripatlas/local-data`；该测试使用真实 Node SQLite 驱动覆盖迁移、事务、合同、备份与附件。服务端改动运行 `npm test --workspace=@tripatlas/server`，并保持 PostgreSQL/SQLite 兼容的 SQL 约束；设置 `TEST_DATABASE_URL` 时还必须通过 PostgreSQL 迁移/嵌套事务/实例锁集成测试。同步相关改动还要运行 `npm test --workspace=@tripatlas/sync` 与 `npm test --workspace=@tripatlas/core`，覆盖：未绑定本地行为不变、资格条件与能力矩阵、绑定确认/错误文案/冲突视图模型、备份剥离绑定与同步元数据、服务端单实例锁丢失拒绝写入、`instance_id`/`epoch` 比对与受控恢复（含 `epoch = max(控制值, DB 值, 备份值) + 1`、撤销会话/MCP 令牌/分享链接、轮换分享令牌盐、写审计）以及备份缺失/损坏/哈希校验；最后执行根 `npm run verify`。
- 真机/模拟器验证：安装 debug APK 后强制停止并重启，确认数据保留；断开网络确认本地读写正常且外部能力明确降级；连接网络验证地图与 AI；可通过 `adb logcat` 查看 `[PROBE]` 标记的启动与诊断日志。
- iOS 与桌面端宿主暂不纳入当前方案，不维护独立 CI/发布流水线，仅保留骨架代码与本地静态测试；两端复用共享 UI 与端口，不新增业务页面或复制业务规则；桌面端后续按 TODO 中的 Electron 方案重构。版本号统一来自根 `package.json`，后续补齐客户端能力时以 Android 为功能基线。
