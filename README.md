# TripAtlas

TripAtlas 是本地优先的旅行规划工具，单仓包含 Android App、iOS 客户端、Windows/macOS/Linux 桌面客户端（Tauri）、自托管 Web 端与服务端。Android App 不登录、不连接任何 TripAtlas 服务即可完整使用，计划、行程、账单、结算和备份都保存在本机 SQLite；用户显式连接自托管服务端并确认绑定后，本地空间可作为账号计划库的完整离线副本，在 Web、绑定设备与新手机之间双向同步。Web 端连接自托管服务端，提供账号、多人协作、公开分享与平台管理能力。

## 相关文档

| 文档 | 面向读者 | 内容 |
| --- | --- | --- |
| [docs/sync-design.md](docs/sync-design.md) | 维护者、评审与测试人员 | 账号计划库与跨设备同步的设计契约、数据模型、错误处理与恢复约束 |
| [docs/sync-deployment.md](docs/sync-deployment.md) | 自托管部署者与安全人员 | 反向代理、TLS、CORS 与 PostgreSQL SSL 部署要求 |
| [docs/sync-operations.md](docs/sync-operations.md) | 运维值班与审计人员 | 日志与审计保留、定期演练、维护窗口、回填与回滚 |
| [AGENTS.md](AGENTS.md) | 开发者与自动化代理 | 仓库架构边界、实现约束与验证要求 |
| [TODO.md](TODO.md) | 所有协作者 | 尚未完成的事项 |

## 产品范围

| 端 | 当前能力 |
| --- | --- |
| 桌面客户端（Tauri，Windows/macOS/Linux） | 复用 Web 共享 UI 与宿主桥（原生文件保存/剪贴板/重载），通过 `VITE_API_BASE_URL` 连接自托管服务端；Linux 同批构建优先输出 AppImage，Windows 输出 NSIS 安装包，macOS 输出 DMG。构建配置位于 `apps/desktop`，版本号来自根 `package.json`，发布工作流按三平台矩阵打包并上传/附加 Release 产物。 |
| iOS 客户端（单独排期） | 位于 `apps/ios` 的 Capacitor iOS 宿主，复用共享 UI 与 `apps/mobile` 本地优先服务层；Swift 原生插件实现 SQLite、Keychain 安全存储、附件文件、平台文件/剪贴板与 HTTPS 同步/模型请求桥，关闭桥接日志；使用 XcodeGen 工程配置与独立手动工作流 `ios.yml` 在 macOS runner 归档，签名分发按 Apple 证书单独配置。 |
| Android App（本地空间） | 计划与成员、行程版本管理、导入解析、账单与结算、模板与草稿、导出独立 HTML 快照、本地附件、整库备份与恢复、AI 草稿生成。首次启动自动创建默认本地空间，不需要账号或服务端地址；设置页支持多个独立本地空间（各自独立 SQLite、附件目录、备份、维护锁与同步凭证命名空间），可新建、切换与删除未绑定空间；同一设备上同一账号同一时刻只允许一个空间处于绑定态。联网可用在线地图与外部模型，断网时核心功能正常、外部能力降级。账号计划库同步：未绑定时为纯本地离线空间；登录并显式确认绑定后成为账号计划库的完整离线副本，可与 Web、绑定设备及新手机双向同步。 |
| Web 端（在线模式） | 自托管服务上的账号注册登录与自助注销、计划与协作邀请、行程版本、账单与收据、结算、模板与草稿、公开分享链接、平台 AI 配置与配额、MCP、超管后台（默认只读元数据，计划正文需二次确认与原因的限时 break-glass 授权并完整审计）。API 基地址可指向同源、跨源服务或反向代理。 |
| 服务端 | 提供在线 API、权限控制与 Web 静态资源托管；数据库支持 PostgreSQL 与 SQLite，带单实例锁、实例 `instance_id`/`epoch` 控制、一致性备份与受控恢复 CLI；提供维护窗口内的账号离线迁移导出/导入包 CLI（ID 冲突拒绝、凭证撤销、分享重建、库/实例 epoch 提升与审计）及运营核验后的单计划迁移（不做自动账号合并）。 |

账号计划库同步能力模型：默认本地空间完整离线可用，不登录、不连接服务端时不上传也不下载任何数据；登录只换取设备凭证、不改变本地空间，只有显式确认「合并此空间并开启同步」才绑定并成为账号计划库的完整离线副本。「绑定」是空间级（一个本地空间只绑定一个账号计划库），「入同步库 / 已同步计划」是计划级；多本地空间彼此使用独立 SQLite、附件目录、备份、维护锁与同步凭证命名空间，单设备同一账号同一时刻只允许一个空间处于绑定态。当前同步支持仅本人可同步计划与账号成员共享计划：每账号可同步计划在本地维护独立完整副本，支持快照/增量拉取、离线修改、冲突展示与解决及权限收回后的本地清理；已绑定/共享计划通过同步命令层与统一冲突视图协作，成员账号邀请/接受、角色变更/移除、账号链接解绑与主动退出经命令层提交，多设备共享副本按最新成员关系动态鉴权，权限收回或角色降级后自动清理本地共享副本并提示；账单写路由走命令层；公开分享链接管理为服务端独占并写创建/撤销审计，共享计划软删除立即撤销全部公开/冻结分享且恢复不重新生效，彻底删除前先经引用预检（存在未撤销冻结分享或草稿版本引用时返回 409 并记录失败审计），在线 owner 可经统一二次确认路由彻底删除未绑定共享计划或已绑定计划；MCP 与平台 AI 支持读取并按目标计划有效成员身份经命令层正式写回行程版本或采纳草稿；所有权转移改为在线 owner 服务端计划库迁移，其余尚未命令化的旧写路由保持拒绝或入口隐藏。退出登录只暂停同步并清理本机同步凭证，保留本地副本、绑定、冲突与待发操作；切换账号不推送旧空间；解除绑定保留本地数据为独立空间；移除本机副本与清除远端计划库分开确认。服务端与备份可见明文，当前不做端到端加密。完整规则与用户确认要点见 `docs/sync-design.md` 与 `packages/core/src/sync/`。

Android 未绑定本地空间在计划页不显示同步状态与冲突入口，不自动上传、下载或合并；设置中的「账号同步」入口仅用于连接、登录与显式绑定。设置页的「本地空间」卡片可查看空间列表、创建独立空间、切换（重载宿主）或删除非当前且未绑定的空间。多人协作、公开分享链接与平台管理等在线能力仍只在连接自托管服务端时可用；绑定后移动入口从服务端能力清单动态更新能力档案并复用统一账号会话（设备凭证换取普通会话，经同步 HTTPS 通道访问在线扩展），解绑或退出后回退本地静态档案。Android 与 Web 共用同一套 React UI（`@tripatlas/ui/online`）、纯 TypeScript 领域核心（`@tripatlas/core`）、core renderer、纯视图模型、错误码文案与设计 token，以及同步内核（`@tripatlas/sync`，仅本地数据层/服务端使用，UI 不直接依赖）；两端各自提供启动入口、应用服务适配器与平台适配器，按 `CapabilityProfile` 与核心返回的状态裁剪入口。预算与账单共用统一费用类别（城际交通、住宿、当地交通、门票、餐饮、购物、娱乐、其他），预算项与账单的归属统一由共享规则计算；行程数据只接受当前契约。Android 当前最低支持 Android 8.0（API 26）；桌面端使用 Tauri 2 复用 Web 共享 UI 与原生宿主桥，iOS 宿主采用独立排期的 Capacitor Swift 插件实现，三端共用共享 UI、领域核心与服务端口。

架构上，`packages/ui` 承载 Web 与 Android 共用的页面、组件、路由与样式；共享领域能力由 `packages/core` 定义契约，在线专属能力（账号认证、邀请协作、公开分享、平台管理、平台 AI 配额、MCP 等）作为可选扩展端口，只在能力存在且宿主注入时显示；`apps/web` 与 `apps/mobile` 只提供启动入口与各自适配器（HTTP/浏览器能力与 Capacitor/SQLite/同步/平台端口），差异通过 `CapabilityProfile` 与宿主端口表达。设计 token 以 `packages/core/src/styles` 为唯一来源，共享 UI 样式随 `packages/ui` 维护。

## 运行配置

需要 Node.js 24+、npm 11+。依赖安装：

```bash
npm ci
```

### Android 本地模型配置

配置写在 `apps/mobile/.env.local`（已被 git 忽略），示例见 `apps/mobile/.env.example`：

| 变量 | 说明 |
| --- | --- |
| `VITE_OPENROUTER_KEY` | 可选的默认外部模型 API Key；留空时可在 App「设置 → AI 服务配置」中填写。 |
| `VITE_OPENROUTER_MODEL` | 默认模型名，例如 `nvidia/nemotron-3.5-lightning:free`。 |
| `VITE_OPENROUTER_BASE_URL` | 默认模型服务基地址，默认 `https://openrouter.ai/api/v1`。 |

这些变量在构建时内联进 WebView 资源，只用于首次启动的默认配置；密钥随后进入 Android Keystore 加密存储。分享构建产物或 APK 前必须删除密钥并重新构建，或先吊销该密钥。App 内填写的模型地址、模型名与密钥保存在本机，不经过 TripAtlas 服务端。

当 WebView 因 CORS 拦截用户配置的模型地址时，App 会改用原生 HTTP 插件（`TriAtlasHttp`）直连该地址，不经过任何 TripAtlas 平台代理；两个通道都失败时展示合并后的错误原因。系统剪贴板不可用时复制操作会改走原生剪贴板插件。AI 服务配置支持任意 OpenAI 兼容、Anthropic Messages 与 Gemini generateContent 协议地址；使用 OpenCode Go 网关（`https://opencode.ai/inference/go/openai/v1`）时会自动附带稳定的会话标识头。

账号计划库同步使用独立原生 HTTPS 通道（`TriAtlasSyncHttp`），在「设置 → 账号同步」中显式配置服务端地址、登录并确认绑定预览后才上传或下载；同步凭证保存在 `TriAtlasSecure` 的独立命名空间，与 AI Key 隔离，退出/解绑只清理同步凭证。开发期可显式设置 `VITE_SYNC_ALLOW_INSECURE_LOCALHOST=true` 允许回环 HTTP，并可在明确网络/CORS 错误时回退 WebView `fetch`；正式构建仅使用原生 HTTPS 通道。部署与 TLS/CORS 要求见 `docs/sync-deployment.md`。

### Web 端配置

配置写在 `apps/web/.env.local`，示例见 `apps/web/.env.example`：

| 变量 | 说明 |
| --- | --- |
| `VITE_API_BASE_URL` | 服务端 API 基地址。留空使用同源；也可写绝对地址（服务端需配置对应 `CORS_ORIGINS`）或相对路径（用于反向代理）。 |
| `VITE_AMAP_KEY`、`VITE_AMAP_SECURITY_CODE` | 高德在线地图凭证，与腾讯地图二选一。 |
| `VITE_TMAP_KEY` | 腾讯在线地图凭证，与高德地图二选一。 |

Web 的开发与生产构建必须配置且只能配置一组在线地图凭证；测试模式不要求凭证。API 基地址在构建时注入，部署到不同地址需要重新构建。

### 服务端配置

服务端通过环境变量配置，常用项如下（完整定义见 `apps/server/src/config.ts`）：

| 变量 | 说明 |
| --- | --- |
| `PORT`、`HOST` | 监听端口与地址，默认 `8080` 与 `0.0.0.0`。 |
| `DATABASE_URL` | 数据库连接串：`file:` 使用 SQLite（默认 `DATA_DIR/trip.db`），`postgres://` 使用 PostgreSQL；Compose 的 `postgres` profile 会用 `POSTGRES_*` 组装连接串注入。 |
| `DATA_DIR`、`BACKUP_DIR` | 数据目录与备份目录。 |
| `WEB_DIST_DIR` | 要托管的 Web 静态构建目录。 |
| `CORS_ORIGINS` | 允许跨源访问 API 的来源列表；Web 与 API 同源时无需配置。 |
| `JWT_SECRET`、`SECRET_KEY` | 会话与加密密钥；生产环境应显式配置并妥善保管。 |
| `DEFAULT_ADMIN`、`DEFAULT_ADMIN_EMAIL`、`DEFAULT_PASSWORD` | 首次启动的默认管理员账号；仅用于引导，生产环境请明确设置或及时修改。 |
| `ACCOUNT_DELETION_COOLING_OFF_DAYS`、`ACCOUNT_DELETION_SWEEP_INTERVAL_MS` | 账号自助注销冷静期天数（默认 7 天）与到期清扫间隔（默认 1 小时；0 禁用后台定时清扫，可用 `npm run account-deletion --workspace=@tripatlas/server -- sweep` 手动执行）。 |
| `ADMIN_BREAK_GLASS_TTL_MINUTES` | 超管查看计划正文的 break-glass 限时授权默认有效分钟数（默认 15，允许 1–120）。 |

服务端启动前先构建并执行迁移；Web 端可构建后由服务端托管，也可将 `dist` 部署到静态站点并单独配置 API 地址。完整部署变量样例见仓库根 [`.env.example`](.env.example)。

### 桌面端与 iOS 客户端构建

- 桌面端（Tauri 2，复用 Web 共享 UI）：需 Node 24、Rust 工具链与 Tauri CLI 2（`cargo install tauri-cli --version "^2"`）。构建前设置 `VITE_API_BASE_URL=https://<你的服务端地址>`（以及 `VITE_AMAP_KEY` 或 `VITE_TMAP_KEY`），命令：`npm run dist:linux --workspace=@tripatlas/desktop`（Linux 默认只打 AppImage）、`npm run dist:windows --workspace=@tripatlas/desktop`（NSIS）、`npm run dist:macos --workspace=@tripatlas/desktop`（DMG）；`npm run typecheck --workspace=@tripatlas/desktop` 与 `npm test --workspace=@tripatlas/desktop` 可在无 Rust 环境校验配置与工作流。桌面原生宿主桥在 Tauri 初始化脚本中注入 `window.__TRIATLAS_NATIVE_HOST__`，共享 Web 宿主端口优先使用原生文件保存/剪贴板/重载，纯浏览器环境自动退化为浏览器实现。
- iOS 客户端（单独排期）：位于 `apps/ios`，需 macOS + Xcode + XcodeGen；执行 `npm run build --workspace=@tripatlas/mobile` 后运行 `npm run build --workspace=@tripatlas/ios`（版本号由根 `package.json` 经 `MARKETING_VERSION`/`CURRENT_PROJECT_VERSION` 注入，未签名归档默认 `CODE_SIGNING_ALLOWED=NO`）。也可手动触发 `.github/workflows/ios.yml` 在 macOS runner 校验并上传未签名 `.xcarchive` 产物；签名与 App Store 分发需单独配置 Apple 证书与描述文件。

### 本地一键启动（Windows / macOS / Linux）

仓库提供跨平台一键启动脚本：核心逻辑集中在 `scripts/start.mjs` 与 `scripts/start/`，所有平台统一通过 `npm start` 或 `node scripts/start.mjs` 调用，不需要按系统维护不同的包装脚本。脚本会定位 Node.js 24+ 与 npm CLI、检查工作区依赖链接、构建服务端与 Web、停止占用端口的本项目旧服务，再启动新服务并等待 `/readyz` 就绪。

```bash
# 所有平台通用
npm start
npm start -- --clear-data --port 8090
npm run start:clean

# 也可以直接调用 Node
node scripts/start.mjs --clear-data
```

- 默认读取 `apps/server/.env`；优先级为命令行参数 > 当前进程环境变量 > `.env` 文件 > 内置默认值。相对路径中 `--env-file` 相对仓库根目录，`DATA_DIR`、`BACKUP_DIR` 与 `DATABASE_URL` 的 `file:` 路径相对 `apps/server` 解析，与服务端运行时一致。
- 常用参数：`--env-file <path>`、`--port <n>`、`--host <addr>`、`--database-url <url>`、`--data-dir <path>`、`--backup-dir <path>`、`--admin-email <value>`、`--admin-password <value>`、`--cors-origins <value>`、`--log-level <value>`、`--log-format <value>`、`--clear-data`、`--skip-install`、`--skip-build`、`--foreground`、`--help`。Windows / macOS / Linux 统一使用这些 `--` 开头的参数。
- 默认后台运行，日志写入 `DATA_DIR/server.out.log` 与 `DATA_DIR/server.err.log`；加 `--foreground` 可在当前终端前台运行并用 `Ctrl+C` 停止。
- `--clear-data` 仅支持 SQLite：停止旧服务后会删除 `DATA_DIR` 下除 `secrets` 外的全部内容、`BACKUP_DIR` 内容，以及 SQLite 主库与 `-wal`、`-shm`、`-journal` 文件，操作不可恢复；默认不清理。
- 自动停止旧服务前会校验进程命令行，只会停止 `apps/server/dist/index.js` 对应的本项目 Node 进程；端口被其他进程占用时直接报错，不会误杀。

### Docker Compose 部署

仓库根提供 `Dockerfile`、`docker-compose.yml`、`.dockerignore` 与 `docker/` 启动/备份脚本，镜像内直接构建服务端与 Web 产物并由服务端同源托管。

```bash
# 1. 准备仓库根 .env：至少填写一组前端地图凭证（高德或腾讯）；
#    服务端密钥 JWT_SECRET / SECRET_KEY 可留空，首次启动会自动生成并持久化到数据卷。
# 2. 默认形态：单容器 + 内嵌 SQLite（宿主端口默认只绑定 127.0.0.1:8080）
docker compose up -d --build
curl -fsS http://127.0.0.1:8080/readyz

# 3. 可选形态：双容器 server + PostgreSQL（宿主端口 127.0.0.1:8081，必须设置非空 POSTGRES_PASSWORD）
POSTGRES_PASSWORD=<强口令> docker compose --profile postgres up -d server-postgres db
```

- 生产环境对登录与同步接口强制 HTTPS，默认编排只把服务端口发布到宿主机回环地址；必须按 [`docs/sync-deployment.md`](docs/sync-deployment.md) 配置 HTTPS 反向代理（设置 `TRUST_PROXY=true`、`TRUSTED_PROXY_COUNT` 与 `CORS_ORIGINS`）后再对外提供访问，不要把 8080 端口直接暴露到公网。
- 容器内不内置自动备份定时器；请在宿主机或编排层定时调用 `docker/backup.sh`，并自行清理过期备份。
- 前端 `VITE_API_BASE_URL` 留空表示同源；跨源部署时需填写绝对地址并配置服务端 `CORS_ORIGINS`。
- Web 产物在镜像构建阶段生成，地图凭证通过 `build.args` 传入（见 `docker-compose.yml`）。
- 数据卷 `tripdata` 持久化数据库、票据、实例控制文件与自动生成的密钥，`tripbackups` 持久化备份；`docker/backup.sh` 调用服务端备份 CLI，生成包含数据库一致性副本（SQLite `VACUUM INTO` / PostgreSQL `pg_dump -Fc`）、`uploads` 票据与 blob、`secrets` 密钥、实例控制元数据与 `manifest.json`（大小与 SHA-256）的备份目录，并在发布前校验完整性。服务端内置迁移、单实例锁、实例 epoch 控制文件与 `/healthz`、`/readyz` 探针。
- 灾难恢复必须停止服务后端使用受控恢复 CLI：`node apps/server/dist/instance/recover-cli.js --backup <备份目录> --apply`（先校验备份缺失/损坏/哈希，再恢复数据库、文件与密钥，`epoch = max(控制值, DB 值, 备份值) + 1`，撤销全部会话、MCP 令牌与分享链接并轮换分享令牌盐，最后写审计）。不接受直接拷贝数据目录。PostgreSQL 形态的备份与恢复需要 `pg_dump` / `pg_restore`（`postgresql-client`）。

## 构建与发布

内部包（`@tripatlas/core`、`@tripatlas/local-data`、`@tripatlas/ui`）直接导出 TypeScript 源码，无需预先构建；各应用在自身构建时打包所需源码。

| 目标 | 命令 | 产物/说明 |
| --- | --- | --- |
| 服务端 | `npm run build --workspace=@tripatlas/server` | 输出到 `apps/server/dist`（含 `backup/cli.js` 与 `instance/recover-cli.js`）；`npm run migrate --workspace=@tripatlas/server` 执行数据库迁移，`npm run start --workspace=@tripatlas/server` 启动服务。 |
| Web 端 | `npm run build --workspace=@tripatlas/web` | 输出静态资源到 `apps/web/dist`；需要配置一组地图凭证。 |
| Android Web 资源 | `npm run build --workspace=@tripatlas/mobile` | 输出到 `apps/mobile/dist`。 |
| Android 同步 | `npm run cap:sync --workspace=@tripatlas/mobile` | 构建 Web 资源并同步到 Android 工程。 |
| Android Debug APK | `npm run android:assemble --workspace=@tripatlas/mobile` | 输出 `apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`。 |
| Android Release 签名包 | `npm run android:release --workspace=@tripatlas/mobile` | 先检查 Web 资源不含模型密钥，再构建并扫描 APK/AAB；需先配置 `apps/mobile/android/keystore.properties`。 |

Android 构建环境要求：

- 使用 JDK 21 及以上版本运行 Gradle（CI 使用 Temurin 21；`JAVA_HOME` 或 `PATH` 中的 `java` 均按此版本要求）；`ANDROID_HOME` 或 `ANDROID_SDK_ROOT` 指向包含 `platforms;android-37.0`、`build-tools;36.0.0` 与 `platform-tools` 的 Android SDK。
- 原生工程已处理非 ASCII 仓库路径；`apps/mobile/android/local.properties` 是 IDE 生成的机器私有文件（已被 git 忽略），命令行构建通过 `ANDROID_HOME`/`ANDROID_SDK_ROOT` 定位 SDK，无需手动创建。
- Release 构建使用 `keystore.properties` 中的发布签名（模板见 `apps/mobile/android/keystore.properties.example`；`keystore.properties` 与 `*.jks`/`*.keystore` 已被 git 忽略，不入库）。缺失签名配置时 release 任务会直接报错，不会静默产出未签名包。
- `npm run android:release --workspace=@tripatlas/mobile` 会依次构建 Web 资源、扫描 `dist`、同步 Android 工程、执行 `assembleRelease` 与 `bundleRelease`，并扫描 `outputs` 下的 APK/AAB 以拦截疑似模型密钥；扫描结果会报告实际检查的文件/条目数量，脚本也可单独运行 `npm run check:release-secrets --workspace=@tripatlas/mobile -- <路径>`。
- Release 流程可用临时测试 keystore 完整验证签名构建与 `apksigner` 校验（见下方发布流程的演练模式）；正式发布使用仓库 Secrets 中的真实 keystore，签名产物、keystore 与 `keystore.properties` 均不入库。
- 本地调试可使用模拟器或真机安装 debug APK；不要求手机连接任何 TripAtlas 远程服务。最低支持 Android 8.0（API 26），通过 Android Lint `NewApi` 与代码兼容约束保持最低版本兼容，不专门准备 API 26 模拟器；设备实测覆盖 API 37 模拟器。
- Capacitor 配置关闭桥接日志（`loggingBehavior: 'none'`），避免 debug 日志输出安全存储写入的模型 API Key 等敏感参数与返回值。
- 连接模拟器或真机后可执行设备冒烟：`npm run device:smoke --workspace=@tripatlas/mobile -- --serial <设备序列号> --write --lifecycle`（需 `adb` 在 PATH 中并已安装 debug APK；加 `--install` 会先重装默认 APK）。默认执行基础无账号本地启动检查；同时提供 `--write` 与 `--lifecycle` 时覆盖共享 UI 首页、三个底部 Tab 与无登录/管理入口、Capacitor 日志关闭、原生插件注册、原生剪贴板写入、外部 AI 提示词经宿主端口复制、设置页 SAF 导出备份与文件恢复、前后台切换，以及强制停止后重建 WebView 的数据与配置恢复。
- 模拟器上可追加故障注入检查：`--faults` 仅允许在模拟器执行，通过隐藏文件输入注入重复主键备份验证恢复失败回滚后数据保持原样、升级失败时显示明确提示并停止加载业务数据且原库保留、恢复原数据库后正常启动；再加 `--low-storage` 可临时填满 `/data`，先用 SAF 导出真实备份并扩充为含 5000 条计划的大备份，再注入恢复以触发磁盘满错误，验证失败提示、清理空间后既有计划完好并可重新创建计划。结束时会尽量清理填充文件与原数据库；故障注入会修改应用数据，请只在可清数据的测试模拟器上使用。
- 双端同步 HTTPS 设备冒烟：`npm run sync:https:smoke --workspace=@tripatlas/mobile -- --install --clear`（或直接 `node apps/mobile/scripts/sync-https-smoke.mjs`）。需要两个 Android 模拟器（默认 `emulator-5554` / `emulator-5556`，CDP 端口 `9222` / `9223`）与 `adb`；脚本用 `scripts/fixtures/sync-smoke-tls` 的仅测试证书启动 production 模式本地服务端、每设备独立 TLS 代理与临时 SQLite 数据目录，在界面中验证登录不改变远端、首次绑定预览/确认与确认要点、第二端换机拉取与 409 过期后自动重新预览、断网修改恢复收敛、双端并发冲突可见并在界面选择候选解决、冲突页在回前台自动同步后刷新、服务端维护窗口期间同步失败且恢复后成功推送、解绑后本地可用且远端保留、备份恢复后为未绑定空间。测试 CA 仅通过 debug-only Network Security Config 注入 debug APK；Android 17（API 37）访问 `10.0.2.2` 所需的 `ACCESS_LOCAL_NETWORK` 仅声明于 debug manifest 并由冒烟脚本授予；正式包不包含测试证书、信任配置、调试权限、测试地址或该脚本。
- Android 宿主布局冒烟：`npm run layout:smoke --workspace=@tripatlas/mobile -- --serial emulator-5554 --install --clear`（需已启动的模拟器、`adb` 与 debug APK）。脚本经 CDP 创建计划并导入固定样例行程，断言竖屏/横屏安全区、无横向溢出、共享 UI 与地图浮层的 44px 触控目标、无凭证时地图降级为示意图，以及软键盘弹出时输入框保持在 `visualViewport` 内、收起后布局恢复；不进入自动 CI。
- `apps/mobile/scripts/run-gradle.mjs` 在执行 Gradle 前检查当前 Java 版本不低于 21，低于时直接报错并提示设置 `JAVA_HOME`；脚本在 Windows 调用 `gradlew.bat`、在类 Unix 环境通过 `bash gradlew` 执行 Gradle 任务，`android:assemble` 与 `android:release` 可直接在 CI 的 Linux runner 上运行。

## 验证

| 命令 | 内容 |
| --- | --- |
| `npm run verify` | 根验证：全部工作区类型检查、ESLint、运行时脚本校验、全部工作区测试、发布脚本测试、启动脚本测试、仓库卫生检查与架构门禁。 |
| `npm run test:release` | 发布脚本单测（版本 tag 校验与 Android `versionCode` 换算）。 |
| `npm run check:hygiene` | 检查仓库文本不包含本机绝对路径、用户目录或模型密钥。 |
| `npm run check:architecture` | 检查共享 UI 边界：无 Web 兼容包装、无第二套页面壳、共享 UI 不直连浏览器宿主 API、无硬编码颜色、权限映射引用 core。 |
| `npm test --workspace=@tripatlas/core` | 领域规则、契约、渲染器与核心用例测试。 |
| `npm test --workspace=@tripatlas/local-data` | 真实 SQLite 驱动下的迁移、仓储、备份与附件测试。 |
| `npm test --workspace=@tripatlas/ui` | 共享 UI 测试（页面、能力裁剪与两端适配）。 |
| `npm test --workspace=@tripatlas/server` | 服务端接口与业务测试（SQLite 驱动；设置 `TEST_DATABASE_URL=postgres://...` 时额外执行 PostgreSQL 迁移集成测试）。 |
| `npm test --workspace=@tripatlas/web` | Web 宿主装配与共享页面流程测试；不需要地图凭证。 |
| `npm test --workspace=@tripatlas/mobile` | 本地共享 UI 适配器、移动端脚本与设备冒烟辅助单测（不需要连接设备）。 |
| `npm run visual:test` | 共享 UI 确定性视觉回归比对（独立工具，不进入默认 verify）。 |

### 持续集成

`.github/workflows/ci.yml` 在推送到 `main`、Pull Request 以及手动触发时运行：

- PR 标题规范：`pull_request` 时使用 `amannn/action-semantic-pull-request` 校验 Conventional Commits 类型，与 Release Please 共用同一套提交规范；
- 根校验：Node.js 24 下执行 `npm run verify`；
- PostgreSQL 集成测试：使用 `postgres:16-alpine` 服务并通过 `TEST_DATABASE_URL` 启用服务端 PostgreSQL 迁移集成用例；
- 应用构建：服务端、Web（注入占位高德凭证，不使用真实密钥）与移动端 Web 资源；
- Android Debug APK：配置 Temurin JDK 21 与 Android SDK（`platforms;android-37.0`、`build-tools;36.0.0`），执行 `android:assemble` 并上传 APK 产物。

### 共享 UI 视觉回归

独立工具 `tools/visual` 用固定 fixtures、字体、时钟、随机数、动画、视口、时区与能力档案并阻断外部网络，捕获共享 UI 的确定性视觉回归。桌面 1440×900 与移动 411×923 各自维护基线，不比较 Web 与 Android 像素。

- `npm run visual:test` 比对基线；差异截图与 diff 输出到 `tools/visual/artifacts/`（不入库）。
- `npm run visual:update` 显式更新基线，更新后需人工审核截图变化再提交。
- CI 的独立 `visual` job 在固定 Playwright 镜像中执行比对。

### 发布流程

- 版本号唯一来源是根 `package.json` 的 `version`（语义化版本），发布 tag 为 `v<version>`；Android `versionName` 直接使用该版本，`versionCode` 由构建脚本按 `主*1000000 + 次*1000 + 修订` 换算（如 `0.1.0` 为 `1000`），不需要单独修改 Gradle 配置。
- 提交与 PR 标题遵循 Conventional Commits（`feat:`、`fix:`、`perf:` 等，描述用中文）。`0.x` 预发布阶段采用 `bump-minor-pre-major`：`fix` 递增修订号，`feat` 或破坏性变更递增次版本号。
- `.github/workflows/release-please.yml` 在推送到 `main`、每周一 02:00 UTC 定时以及手动触发时维护发布 PR：只有出现用户可见变更（如 `feat`/`fix`）才创建或更新发布 PR，并自动更新根 `package.json` 版本与 `CHANGELOG.md`；没有修复或功能变更时不会产生发布 PR。合并发布 PR 后由 Release Please 创建 `v<version>` tag 与 GitHub Release，并触发下方制品流程。
- 也可手动推送带注释 tag 发版（要求 tag 指向 `main` 历史中的提交，且与根 `package.json` 版本一致）：

  ```bash
  git tag -a v0.1.0 -m "v0.1.0"
  git push origin v0.1.0
  ```

- 推送 `v*.*.*` tag 后，`.github/workflows/release.yml` 执行：完整 `npm run verify`（含 PostgreSQL 集成测试）→ 校验 tag 与版本 → 使用正式 keystore 构建 Android Release APK/AAB、`check-release-secrets` 扫描、`apksigner`/`jarsigner` 签名校验并生成 `SHA256SUMS` → 三平台矩阵构建桌面端（Linux AppImage、Windows NSIS、macOS DMG，版本号取自根 `package.json`，依赖 `DESKTOP_API_BASE_URL` 与地图密钥 Secrets）→ 使用 Dockerfile 构建并推送 GHCR 镜像 `ghcr.io/<owner>/<repo>:<version>` 与 `<major>.<minor>`（不维护 `latest`；预发布版本自动标记 prerelease）→ 把 APK、AAB、校验和与 `IMAGE.txt`（镜像标签与 digest）附到 GitHub Release。公开仓库还会为 APK/AAB 生成构建来源证明。
- 演练发布流程：在 Actions 中手动触发 `Release` workflow 并保持 `dry_run: true`，使用临时测试 keystore 完整构建并校验签名，但不创建 Release、不推送镜像，产物作为 `tripatlas-release-dry-run-<version>` workflow artifact 保留；正式发布可通过推 tag 或手动触发并取消 `dry_run`（要求远端 tag 已指向当前提交）。
- 发布前验收：在 API 37 模拟器上使用最新构建执行 `npm run device:smoke --workspace=@tripatlas/mobile -- --serial <设备序列号> --install --write --lifecycle --faults --low-storage`。设备冒烟依赖本地模拟器与 `run-as`，不进入自动 CI；Release 签名包本身由签名校验与密钥扫描把关。
- 建议在仓库设置中为 `release` environment 配置必需审核人，并为 `v*` tag 配置保护规则；GHCR 镜像可见性跟随仓库/包设置。

发布所需 Repository Secrets：

| Secret | 用途 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | 正式发布 keystore 文件的单行 Base64 内容 |
| `ANDROID_KEYSTORE_PASSWORD` | keystore 密码 |
| `ANDROID_KEY_ALIAS` | 签名密钥别名 |
| `ANDROID_KEY_PASSWORD` | 签名密钥密码 |
| `VITE_AMAP_KEY` | 高德地图 Web 凭证（Docker 构建 Web 端时注入） |
| `VITE_AMAP_SECURITY_CODE` | 高德地图安全密钥 |
| `VITE_TMAP_KEY` | 腾讯地图凭证（可选，不能与高德凭证同时配置） |
| `VITE_API_BASE_URL` | Web 静态构建的 API 基地址（可选，空值表示同源） |
| `RELEASE_PLEASE_TOKEN` | 具备 `contents`、`pull-requests` 写权限的 PAT 或 GitHub App token，使 Release Please 创建的发布 PR 能触发 CI；未配置时退回 `GITHUB_TOKEN`，其创建的 PR 不会触发其他 workflow。使用默认令牌时还需在仓库设置中允许 GitHub Actions 创建并批准 Pull Request。 |

手工验收至少覆盖：

- 全新安装无需任何服务端地址即可创建本地空间；新建计划、保存行程、导入、记账与结算在断网时可用，强制停止并重启后数据仍在。
- 联网时地图瓦片与外部 AI 生成可用；断网或外部服务失败时给出明确提示，不影响本地数据读写。
- 备份包含附件并能完整恢复；删除数据需要二次确认；升级失败时保留原数据库与升级前副本。
- Web 端连接自托管服务端后登录、协作与公开分享流程不回退。
