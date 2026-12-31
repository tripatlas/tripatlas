# TripAtlas

TripAtlas 是本地优先的旅行规划工具，单仓包含 Android App、自托管 Web 端与服务端，并保留 iOS、Windows/macOS/Linux 桌面端（Tauri）宿主骨架。Android App 不登录、不连接任何 TripAtlas 服务即可完整使用，计划、行程、账单、结算和备份都保存在本机 SQLite；用户显式连接自托管服务端并确认绑定后，本地空间可作为账号计划库的完整离线副本，在 Web、绑定设备与新手机之间双向同步。Web 端连接自托管服务端，提供账号、多人协作、公开分享与平台管理能力。

## 相关文档

| 文档 | 面向读者 | 内容 |
| --- | --- | --- |
| [docs/sync-design.md](docs/sync-design.md) | 维护者、评审与测试人员 | 账号计划库同步、共享计划离线副本、数据模型、错误处理与恢复约束 |
| [docs/sync-deployment.md](docs/sync-deployment.md) | 自托管部署者与安全人员 | 反向代理、TLS、CORS、PostgreSQL SSL 与客户端部署要求 |
| [docs/sync-operations.md](docs/sync-operations.md) | 运维值班与审计人员 | 日志与审计边界、审计保留与可执行运维检查 |
| [AGENTS.md](AGENTS.md) | 开发者与自动化代理 | 仓库架构边界、实现约束与验证要求 |
| [SECURITY.md](SECURITY.md) | 漏洞报告者与部署者 | 漏洞披露渠道、范围与安全基线入口 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献者 | 开发环境、提交规范、验证与 PR 约定 |
| [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) | 分发者与合规审阅 | 第三方数据、依赖与服务的许可与署名说明 |
| [TODO.md](TODO.md) | 所有协作者 | 尚未完成的事项 |

## 产品范围

| 端 | 当前能力 |
| --- | --- |
| 桌面客户端骨架（暂不纳入当前方案） | 当前 `apps/desktop` 为 Tauri 2 在线 Web 壳（文件保存/剪贴板/重载），尚未提供本地 SQLite、离线本地空间与同步能力。仅保留骨架代码与本地静态测试，不维护独立 CI 或发布流水线。后续计划改用 Electron + 共享本地客户端运行时并按 Android 能力基线重构（见 [TODO.md](TODO.md)）。 |
| iOS 客户端骨架（暂不纳入当前方案） | 位于 `apps/ios` 的 Capacitor 宿主，复用共享 UI 与移动本地服务层，Swift 插件提供 SQLite、Keychain、附件、平台文件/剪贴板与同步 HTTPS 桥；保留 XcodeGen 工程与静态测试，不维护独立 CI 或发布流水线。尚未完成 Xcode 编译、真机冒烟、签名与商店分发，待逐项对标 Android 后再纳入当前方案。 |
| Android App（本地空间） | 默认本地空间无需账号或服务端即可完整离线使用；设置页支持多个独立本地空间（各自 SQLite、附件目录、备份、维护锁与同步凭证命名空间），可新建、切换与删除未绑定空间，同一设备同一账号同一时刻只允许一个空间处于绑定态。显式绑定后成为账号计划库的完整离线副本，可与 Web、绑定设备及新手机双向同步；在线地图与外部模型可选，断网核心功能正常、外部能力降级。 |
| Web 端（在线模式） | 自托管服务上的账号注册登录（超管可在「访问控制」配置开放 / 仅限邀请 / 禁止注册、邀请链接、邮箱验证与 SMTP 邮件服务，并支持邮箱验证码找回密码）、自助注销、计划与协作邀请、行程版本、账单与收据、结算、模板与草稿、公开分享链接、平台 AI 配置与配额、MCP、超管后台（默认只读元数据，计划正文需二次确认与原因的限时 break-glass 授权并审计）。API 基地址支持同源、跨源或反向代理。 |
| 服务端 | 在线 API、权限控制、审计与 Web 静态资源托管；数据库支持 PostgreSQL 与 SQLite，带单实例锁、实例 `instance_id`/`epoch` 控制、一致性备份与受控恢复 CLI；提供账号离线迁移导出/导入包 CLI（ID 冲突拒绝、凭证撤销、分享重建、库/实例 epoch 提升与审计）及运营核验后的单计划迁移（不自动合并账号）。 |

本地空间与绑定状态、共享计划离线副本、公开分享、彻底删除与恢复、冲突解决及用户确认要点以 [docs/sync-design.md](docs/sync-design.md) 为准；仓库架构边界、统一 UI 约束与平台规范见 [AGENTS.md](AGENTS.md)。Android、Web 与后续客户端宿主共用 `packages/ui` 与 `packages/core` 等共享包；在线协作、公开分享与平台管理能力只在连接自托管服务端后按能力档案启用。

## 运行配置

需要 Node.js 24+、npm 11+。依赖安装：

```bash
npm ci
```

### 配置文件与生效位置

仓库使用三类不被版本控制的本地配置文件，所属工具不同，互不读取：

| 文件 | 使用方 | 内容与说明 |
| --- | --- | --- |
| 仓库根 `.env` | Docker Compose | 供 `docker compose` 做变量插值与镜像 build args：`VITE_*`（构建期，至少一组地图凭证）、`POSTGRES_*`、宿主端口绑定、`BACKUP_RETENTION_DAYS` 与服务端运行期变量。样例见 [`.env.example`](.env.example)。 |
| `apps/server/.env` | `npm start` 本地一键启动 | `scripts/start.mjs` 默认读取的服务端运行期变量；优先级为命令行参数 > 当前进程环境变量 > 该文件 > 内置默认值。可从根 `.env.example` 复制需要的服务端键，不要放 `VITE_*`。 |
| `apps/web/.env.local`、`apps/mobile/.env.local` | Vite 开发与构建 | 前端 `VITE_*` 变量（Web 地图凭证与 API 基地址；移动端默认模型与可选地图凭证）。样例见各目录 `.env.example`。 |

服务端进程本身不读取 `.env` 文件：容器由 Compose 注入环境变量，本地一键启动由启动器加载 `apps/server/.env` 并传给子进程；`VITE_*` 只在镜像构建或 Vite 构建时生效并内联进产物。镜像构建必须提供一组 Web 地图凭证（写入根 `.env` 或传给 `docker compose` 的环境），否则 Web 构建的凭证校验会失败。

### Android 本地模型配置

配置写在 `apps/mobile/.env.local`（已被 git 忽略），示例见 `apps/mobile/.env.example`：

| 变量 | 说明 |
| --- | --- |
| `VITE_OPENROUTER_KEY` | 可选的默认外部模型 API Key；留空时可在 App「设置 → AI 服务配置」中填写。 |
| `VITE_OPENROUTER_MODEL` | 默认模型名，例如 `nvidia/nemotron-3.5-lightning:free`。 |
| `VITE_OPENROUTER_BASE_URL` | 默认模型服务基地址，默认 `https://openrouter.ai/api/v1`。 |

这些变量在构建时内联进 WebView 资源，用于首次启动时写入默认配置，也用于本地 AI 连通性探测（探测仍读取构建期密钥）；密钥同时会留在构建产物中。分享构建产物或 APK 前必须删除密钥并重新构建，或先吊销该密钥。App 内填写的模型地址、模型名与密钥保存在本机，不经过 TripAtlas 服务端；也可以不配置这些构建变量，直接在 App「设置 → AI 服务配置」中填写，密钥只进入安全存储。

WebView 因 CORS 拦截模型地址时，App 改用原生 HTTP 插件（`TriAtlasHttp`）直连该地址，不经过平台代理；通道均失败时展示合并后的错误原因。AI 服务配置支持任意 OpenAI 兼容、Anthropic Messages 与 Gemini generateContent 协议地址。

账号计划库同步使用独立原生 HTTPS 通道（`TriAtlasSyncHttp`），只在用户于「设置 → 账号同步」显式配置服务端地址、登录并确认绑定后上传或下载；同步凭证保存在 `TriAtlasSecure` 的独立命名空间，与 AI Key 隔离。开发期可设置 `VITE_SYNC_ALLOW_INSECURE_LOCALHOST=true` 允许回环 HTTP；正式构建仅使用原生 HTTPS 通道。部署与 TLS/CORS 要求见 [docs/sync-deployment.md](docs/sync-deployment.md)。

### Web 端配置

配置写在 `apps/web/.env.local`，示例见 `apps/web/.env.example`：

| 变量 | 说明 |
| --- | --- |
| `VITE_API_BASE_URL` | 服务端 API 基地址。留空使用同源；也可写绝对地址（服务端需配置对应 `CORS_ORIGINS`）或相对路径（用于反向代理）。 |
| `VITE_AMAP_KEY`、`VITE_AMAP_SECURITY_CODE` | 高德在线地图凭证，与腾讯地图二选一。 |
| `VITE_TENCENT_KEY` | 腾讯在线地图凭证，与高德地图二选一。 |

Web 的开发与生产构建必须配置且只能配置一组在线地图凭证；测试模式不要求凭证。API 基地址在构建时注入，部署到不同地址需要重新构建。Web「下载 Android 客户端」固定指向 `github.com/tripatlas/tripatlas` 最新稳定 Release，内置 GitHub 直连与公开镜像前缀并在可用线路间测速选择，镜像列表随代码维护，无需环境变量。

### 服务端配置

服务端通过进程环境变量配置（完整定义与校验见 `apps/server/src/config.ts`；Compose 根 `.env` 样例见 [`.env.example`](.env.example)，本地一键启动读取 `apps/server/.env`）：

| 变量 | 说明 |
| --- | --- |
| `PORT`、`HOST` | 监听端口与地址，默认 `8080` 与 `0.0.0.0`。 |
| `DATABASE_URL` | 数据库连接串：`file:` 使用 SQLite（默认 `DATA_DIR/trip.db`），`postgres://` 使用 PostgreSQL。Compose 的 `postgres` profile 优先使用显式 `DATABASE_URL`，未设置时由 `POSTGRES_*`（含可选 `POSTGRES_PASSWORD_ENCODED`）组装；SQLite 与 PostgreSQL 不能原地切换，见下文「部署升级、回退与数据库切换」。 |
| `DATA_DIR`、`BACKUP_DIR` | 数据目录与备份目录，默认 `./data` 与 `DATA_DIR/backups`。服务端不内置自动备份定时器，备份由部署方通过备份 CLI 调度。 |
| `BACKUP_RETENTION_DAYS` | 备份 CLI 的本地保留天数，默认 `7`；只清理 `BACKUP_DIR` 下超过该天数的 `trip-*` 备份目录，设为 `0` 关闭清理。Compose 会透传给容器。 |
| `WEB_DIST_DIR` | 要托管的 Web 静态构建目录。 |
| `CORS_ORIGINS` | 跨域允许的精确来源白名单，逗号分隔；Web 与 API 同源时无需配置。反向代理、TLS 与来源规则见 [docs/sync-deployment.md](docs/sync-deployment.md)。 |
| `JWT_SECRET`、`SECRET_KEY` | 会话与加密密钥。留空时首次启动自动生成并持久化到 `DATA_DIR/secrets/`（权限 `0600`，重启复用）；显式值不足 32 字节直接启动失败。 |
| `REQUIRE_EXPLICIT_SECRETS` | 默认 `false`；设为 `true` 时上述两个密钥缺失即启动失败，只接受环境变量 / secrets 注入，不自动生成。 |
| `SUPERADMIN_EMAILS` | 逗号分隔的超级管理员邮箱白名单：启动时授予名单内已存在账号（审计来源 `SUPERADMIN_EMAILS`），并回收已移出名单且原由该白名单授予的超管；手动授予与 `DEFAULT_ADMIN` 来源不受影响，始终保留最后一个超管。留空不产生新超管。 |
| `DEFAULT_ADMIN`、`DEFAULT_PASSWORD` | 默认管理员账号的规范键，必须同时配置：邮箱需合法且口令至少 8 位。环境变量是该账号的唯一真相源：每次启动幂等创建并授予超管，口令与环境变量不一致时同步为 `DEFAULT_PASSWORD`（同时吊销该账号全部会话、设备凭证与 MCP 令牌）；被封禁账号不会自动解封。每次启动都会输出告警提示该策略，建议引导完成后移除这两个变量；若在界面修改该账号口令，请同步更新或移除变量，否则重启会被环境变量覆盖回旧口令；两者都未配置时不创建账号。 |
| `ACCOUNT_DELETION_COOLING_OFF_DAYS`、`ACCOUNT_DELETION_SWEEP_INTERVAL_MS` | 账号自助注销冷静期天数（默认 7 天）与到期清扫间隔（默认 1 小时；0 禁用后台定时清扫，可用 `npm run account-deletion --workspace=@tripatlas/server -- sweep` 手动执行）。 |
| `ADMIN_BREAK_GLASS_TTL_MINUTES` | 超管查看计划正文的 break-glass 限时授权默认分钟数（默认 15，允许 1–120）。 |
| `LOG_LEVEL`、`LOG_FORMAT` | 日志级别（默认 `info`）与格式（默认 `json` 单行结构日志；`pretty` 仅建议本地排障）。 |
| `TRUST_PROXY`、`TRUSTED_PROXY_COUNT` | 位于可信反向代理后时启用并设置代理层数（默认 `false` / `0`），仅对可信代理链路启用，详见部署文档。 |
| `ANDROID_APP_LINK_PACKAGE_NAME` | Android App Links 包名，默认 `com.tripatlas.app`；仅自建 APK 改了 applicationId 时需要改。 |
| `ANDROID_APP_LINK_CERT_SHA256` | APK 签名证书 SHA-256 指纹（多个可用空白或逗号分隔，冒号可省略）；仅配置有效指纹后 `GET /.well-known/assetlinks.json` 才返回 Digital Asset Links JSON，否则 404。普通使用不配置时继续走 `tripatlas://`。 |

服务端启动前先构建并执行迁移；Web 端可构建后由服务端托管，也可将 `dist` 部署到静态站点并单独配置 API 地址。健康检查使用 `/readyz`（存活探针为 `/healthz`）。

#### 坐标来源与解析（可选）

行程和草稿中，已定位地点的卡片右侧只保留「在地图上查看」按钮。需要校正时，有编辑权限的用户可在桌面地图选中站点后点「修改坐标」，手机端从地图目录进入。未定位地点仍可直接补全坐标。

地点坐标优先由 AI 生成：提示词要求尽量输出 `coords`，优先 `gcj02`，也接受 `wgs84` / `bd09`（入口统一转换并标记来源 `ai`；AI 坐标默认按近似处理，可随时在地图上校正）。默认 AI 生成阶段（平台生成与本地生成）不调用在线解析，只保留模型给出的坐标；缺失坐标的出发地以及 `city` / `area` 类型地点会先尝试命中内置中国省市中心点表（GCJ-02，标记为 `offline_admin` / 近似；仅收录省级与地级行政区中心，不给具体 POI 伪造坐标；数据来自 Vonng/adcode，CC BY 4.0），未命中的地点留待后续按需解析。平台管理 AI 配置提供全局开关「生成时在线解析地点坐标」（默认关闭）：开启后新建行程先生成紧凑地点清单，平台按主备顺序在线解析（含候选歧义），再把解析后的坐标作为参考交给同一模型配置生成完整行程，服务端只采纳地图解析出的规范坐标并补全新增地点；编辑行程仍走单次补丁，新增地点在保存草稿前解析；关闭或无可用供应商或地点阶段失败时回退单次生成。

草稿坐标面板只显示精确 / 近似 / 未定位数量概览（含出发地），所有解析与选点操作都在「地图选点」内完成：近似分组「在线解析」只重解析非手动 / 导入的近似坐标，失败或歧义时保留原近似坐标；未定位分组「在线解析」只解析缺失地点；单地点「在线解析」同理，手动 / 导入 / 精确坐标不覆盖。手动标点和清除坐标本身不调用在线解析。采纳草稿为正式版本、导入行程以及保存正式行程版本（含编辑后保存）时，会保留已有有效坐标，并对仍缺有效坐标的地点及尚无坐标的出发地按主备顺序在线解析。候选需通过置信度与歧义校验；出发地及 `city` / `area` 地点未通过时仍会回退到内置城市中心点，其余地点保持未解析，可稍后重新解析或手动补点。解析结果写入持久缓存（SQLite `geocode_cache` 表，按供应商区分），同一地点不会重复请求。未配置任何供应商 key 时以上在线解析自动跳过（AI 坐标与内置城市中心点照常保留，其余地点可在草稿或行程里手动补全）：

| 变量 | 说明 |
| --- | --- |
| `GEOCODING_PROVIDERS` | 在线解析供应商主备顺序，逗号分隔，如 `tencent,amap`（腾讯为主、高德为备用）；留空 = 不启用在线解析。主供应商无明确唯一结果、失败或歧义时才按顺序切到备用，不并发合并结果。列出的供应商必须配置对应 key；修改后需重启服务端。 |
| `GEOCODING_AMAP_KEY` | 高德开放平台的「Web 服务」key。**不能**填前端的 `VITE_AMAP_KEY`（Web端 JS API key，调用服务端 Web 服务接口会报 `USERKEY_PLAT_NOMATCH`）。 |
| `GEOCODING_TENCENT_KEY` | 腾讯位置服务的 WebService key（需在控制台启用 WebService API）。 |
| `GEOCODING_MIN_CONFIDENCE` | 采纳解析候选的最低置信度，默认 `0.8`。 |

`GEOCODING_TIMEOUT_MS`、`GEOCODING_MAX_RETRIES`、`GEOCODING_MIN_INTERVAL_MS`、`GEOCODING_CACHE_TTL_MS` 用于调整超时、重试、请求间隔与缓存（样例见 [`.env.example`](.env.example)；批量校准建议将 `GEOCODING_MIN_INTERVAL_MS` 设为 `250` 以上以避免触发 QPS 限制）。修改环境变量后需重启服务端；启动日志的 `geocoding.status` 会显示是否启用（不输出 key）。地图手动标点使用前端地图凭证（`VITE_AMAP_KEY` / `VITE_TENCENT_KEY`），与服务端解析 key 互相独立。

#### AI 模型目录与在线更新（可选）

已收录的服务地址按该站点的模型目录校验。未收录的地址依据供应商前缀、目录规范 ID、别名与同名模型的一致能力参考档位，不套用其他站点的输出上限，也不改写请求地址和模型 ID。若仍无法确定，三种协议均允许按网关文档手动选择该协议可表达的常用档位。

默认档不发送思考参数。界面优先显示当前站点模型列表声明的默认值，再按生效目录确认模型身份。第三方地址引用原厂说明时标注「原厂参考」；仅有家族惯例且目录支持该档位时标注「推测」。身份冲突或证据不足时显示「由服务商决定」。手动可选档位不是默认值的依据，提示也不写入配置或请求。

原厂默认值与能力目录独立维护。部署方可复制[内置知识文件](packages/core/src/services/ai-reasoning-defaults.json)，按原厂文档更新 `sources` 和 `models`，以完整文件原子替换 `DATA_DIR/ai-reasoning-defaults.json`（UTF-8，最大 256 KiB，并非增量合并）。下次读取模型目录时生效，在线客户端重新进入设置即可，无需重启、发版或刷新 models.dev。无效文件保留进程内上次有效版本并记录告警；删除文件、首次读取失败或客户端离线时使用随包版本。文件内容随目录发给已登录用户，只能填写公开资料，不要写入密钥或私有地址。仅更新提示，不改变模型能力、预算、保存值或请求。

指定档位时，OpenAI 兼容协议使用 `reasoning_effort`，Anthropic Messages 使用 `output_config.effort`（响应投入，不主动开启扩展思考），Gemini 使用 `generationConfig.thinkingConfig.thinkingLevel`。显式关闭时，后两者分别使用 `thinking.type=disabled` 和 `thinkingBudget=0`，不把思考预算换算成强度。第三方网关是否支持以实际生成为准。

思考强度档位、可关闭思考与模型输出上限由模型目录（[models.dev](https://models.dev)）驱动，配置保存校验、生成预算与页面选项共用同一份目录。仓库随包内置一份离线快照，本地 / 离线模式直接使用；在线服务启动后从目录源定时更新，成功后原子替换内存目录并缓存到数据目录（`ai-catalog.json`），失败时保留当前目录并记录最近错误，不会清空已有档位。模型目录维护（查看状态、立即更新、自动更新开关与间隔）仅超级管理员可在平台管理「AI 配置 → 模型目录维护」中操作，自动更新配置持久化（`ai-catalog-settings.json`），服务端对并发更新请求去重；普通用户页面只读取目录用于表单选项，不展示维护入口。环境变量只决定默认值，保存过界面配置后以界面配置为准：

| 变量 | 说明 |
| --- | --- |
| `AI_CATALOG_SOURCE_URL` | 目录源地址，默认 `https://models.dev/api.json`（仅支持 http / https）。 |
| `AI_CATALOG_REFRESH_INTERVAL_MS` | 默认自动更新间隔（毫秒），默认 24 小时；`0` 表示默认关闭自动更新；非 0 允许 1 小时–7 天。 |
| `AI_CATALOG_TIMEOUT_MS` | 单次在线更新超时（毫秒），默认 `15000`，允许 1000–120000。 |

离线刷新随包快照：在 `packages/core` 执行 `npm run gen:ai-catalog -- --update`（可追加 `--source <文件或 URL>`），会重写快照并生成代码；`npm run check:ai-catalog` 校验生成物与快照一致。详见 [AGENTS.md](AGENTS.md)。

### 桌面端与 iOS 宿主骨架

两端当前仅作为后续宿主骨架保留，未纳入当前方案，也不维护独立 CI 或发布流水线；只保留骨架代码与随 `npm test --workspaces` 运行的本地静态测试。后续补齐能力时以 Android 为功能基线，复用共享 UI 与端口设计；PC 端计划改用 Electron 方案（详见 [TODO.md](TODO.md)）。

- 桌面端（Tauri 2 骨架）：需 Node 24、Rust 工具链与 Tauri CLI 2（`cargo install tauri-cli --version "^2"`）。可在本地设置 `VITE_API_BASE_URL=https://<服务端地址>` 与一组地图凭证后执行 `npm run dist:linux|dist:windows|dist:macos --workspace=@tripatlas/desktop` 验证骨架打包；CI 不再执行 Rust 编译检查。
- iOS 宿主：位于 `apps/ios`，需 macOS + Xcode + XcodeGen 才能在本地生成工程与构建；版本号由根 `package.json` 注入，未签名归档默认 `CODE_SIGNING_ALLOWED=NO`。仓库不运行 iOS 流水线，签名与 App Store 分发待后续配置。

### 本地一键启动（Windows / macOS / Linux）

核心逻辑集中在 `scripts/start.mjs` 与 `scripts/start/`，所有平台统一通过 `npm start` 或 `node scripts/start.mjs` 调用。脚本定位 Node.js 24+ 与 npm CLI、检查工作区依赖链接、构建服务端与 Web、停止占用端口的本项目服务，再启动并等待 `/readyz` 就绪。

```bash
npm start
npm start -- --clear-data --port 8090
npm run start:clean
node scripts/start.mjs --clear-data
```

- 默认读取 `apps/server/.env`（只放服务端运行期变量）；优先级为命令行参数 > 当前进程环境变量 > `.env` 文件 > 内置默认值。相对路径中 `--env-file` 相对仓库根目录，`DATA_DIR`、`BACKUP_DIR` 与 `DATABASE_URL` 的 `file:` 路径相对 `apps/server` 解析。启动器会同时构建 Web，构建需要 `apps/web/.env.local` 中配置一组地图凭证。
- 常用参数：`--env-file <path>`、`--port <n>`、`--host <addr>`、`--database-url <url>`、`--data-dir <path>`、`--backup-dir <path>`、`--admin-email <value>`、`--admin-password <value>`、`--cors-origins <value>`、`--log-level <value>`、`--log-format <value>`、`--clear-data`、`--skip-build`、`--foreground`、`--help`。
- 默认后台运行，日志写入 `DATA_DIR/server.out.log` 与 `DATA_DIR/server.err.log`；加 `--foreground` 可在当前终端前台运行并用 `Ctrl+C` 停止。
- `--clear-data` 仅支持 SQLite：停止服务后删除 `DATA_DIR` 下除 `secrets` 外的全部内容、`BACKUP_DIR` 内容，以及 SQLite 主库与 `-wal`、`-shm`、`-journal` 文件，操作不可恢复；默认不清理。
- 自动停止前会校验进程命令行，只停止 `apps/server/dist/index.js` 对应的本项目 Node 进程；端口被其他进程占用时直接报错。

### Docker Compose 部署

仓库根提供 `Dockerfile`、`docker-compose.yml`、`.dockerignore` 与 `docker/` 启动/备份脚本，镜像内构建服务端与 Web 产物并由服务端同源托管。

```bash
# 1. 准备仓库根 .env：cp .env.example .env 后至少填写一组前端地图凭证（高德或腾讯）
#    服务端 JWT_SECRET / SECRET_KEY 可留空（首次启动自动生成并持久化到 tripdata 卷）
# 2. 默认形态：单容器 + 内嵌 SQLite（宿主端口仅绑定 127.0.0.1:8080）
docker compose up -d --build
curl -fsS http://127.0.0.1:8080/readyz

# 3. 可选形态：server + PostgreSQL（宿主端口 127.0.0.1:8081，必须设置非空 POSTGRES_PASSWORD）
POSTGRES_PASSWORD=<强口令> docker compose --profile postgres up -d server-postgres db
# 口令含 @ : / # ? % 等 URL 保留字符时，同时提供同一口令的 URL 编码形式：
POSTGRES_PASSWORD=<强口令> POSTGRES_PASSWORD_ENCODED=<URL编码后的口令> docker compose --profile postgres up -d server-postgres db
# 或在根 .env 显式提供完整且已 URL 编码的连接串（会覆盖 POSTGRES_* 组装）：
# DATABASE_URL=postgres://trip:<URL编码后的口令>@db:5432/trip
```

- 生产环境对全部 `/api` 接口强制 HTTPS（仅 `GET`/`HEAD /api/health` 探针除外）；默认编排只把服务端口发布到宿主机回环地址，必须按 [docs/sync-deployment.md](docs/sync-deployment.md) 配置 HTTPS 反向代理（设置 `TRUST_PROXY=true`、`TRUSTED_PROXY_COUNT` 与 `CORS_ORIGINS`）后再对外提供访问，不要把 8080 端口直接暴露到公网。
- 镜像基础层固定 digest：`Dockerfile` 的 builder/runtime 均固定 `node:24-bookworm-slim@sha256:…`，Compose 的 PostgreSQL 固定 `postgres:16-alpine@sha256:…`；升级基础镜像时需同步验证并更新 digest。Compose 为 `server`、`server-postgres` 与 `db` 启用 `no-new-privileges`、`cap_drop: ALL`，仅保留入口降权与挂载目录属主修正所需的 `CHOWN`、`DAC_OVERRIDE`、`FOWNER`、`SETGID`、`SETUID`。
- 容器健康检查使用 `/readyz`，就绪表示数据库连通且迁移完成；`/healthz` 为存活探针。
- 容器入口在等待数据库与迁移阶段会转发 `SIGTERM`/`SIGINT` 并中止启动；服务启动后由服务端直接处理优雅停机（`SHUTDOWN_GRACE_MS` 默认 `30000`）。Compose 两服务 `stop_grace_period` 默认取 `STOP_GRACE_PERIOD`（`45s`），必须严格大于 `SHUTDOWN_GRACE_MS`，调大后者时需同步调大 `STOP_GRACE_PERIOD`。
- 容器内不内置自动备份定时器；请在宿主机或编排层定时调用备份脚本。默认 SQLite 形态可在运行中的容器内直接执行 `docker compose exec server /usr/local/bin/backup.sh`（或 `docker compose exec server node apps/server/dist/backup/cli.js create`），备份写入 `tripbackups` 卷；校验用 `docker compose exec server node apps/server/dist/backup/cli.js verify /app/backups/<备份目录名>`。`docker/backup.sh` 调用服务端备份 CLI，生成包含数据库一致性副本（SQLite `VACUUM INTO` / PostgreSQL `pg_dump -Fc`）、`uploads` 票据与 blob、`secrets` 密钥、实例控制元数据与 `manifest.json`（大小与 SHA-256）的备份目录，并在发布前校验完整性。
- 备份保留天数由 `BACKUP_RETENTION_DAYS` 控制（默认 `7` 天，`0` 关闭自动清理）：Compose 会把它透传到容器，备份 CLI 创建成功后清理 `BACKUP_DIR` 下超过该天数的 `trip-*` 备份目录；可在根 `.env` 或运行时环境中覆盖，并按需在宿主机/编排层另行归档。
- 数据卷 `tripdata` 持久化数据库、票据、实例控制文件与自动生成的密钥，`tripbackups` 持久化备份。
- 灾难恢复必须停止服务后端使用受控恢复 CLI：`node apps/server/dist/instance/recover-cli.js --backup <备份目录> --apply`（校验备份缺失/损坏/哈希后恢复数据库、文件与密钥，`epoch = max(控制值, DB 值, 备份值) + 1`，撤销全部会话、设备凭证、MCP 令牌与分享链接并轮换分享令牌盐，最后写审计），并保持与服务相同的 `DATA_DIR`、`BACKUP_DIR`、`DATABASE_URL` 环境。不接受直接拷贝数据目录。PostgreSQL 形态的备份与恢复需要 `pg_dump` / `pg_restore`（`postgresql-client`）；当前运行镜像未预装，请在宿主机提供同版本客户端或自行在镜像中安装（可用 `PG_DUMP_PATH` / `PG_RESTORE_PATH` 指定可执行文件）。

#### 部署升级、回退与数据库切换

- 升级：先做一次一致性备份并保留上一版本镜像。停止旧实例，再用同一数据卷或数据库启动新版本。容器入口依次执行 `wait-for-db` 与 `migrate-cli`，校验已应用迁移的校验和，再逐个在事务内应用待执行的迁移。SQLite 与 PostgreSQL 共用 `001_init.sql` 基线，PostgreSQL 另外执行 `002_plan_search_trgm.pg.sql`（`pg_trgm` 扩展与搜索索引）。校验和不一致会在应用新迁移前阻止启动；执行失败会回滚当前迁移事务。两种情况下 `/readyz` 均未就绪。请保留数据卷并核对升级来源版本与备份，不要通过清空数据库解决迁移失败。
- 回退：不要直接启动较早版本的程序指向已经前进的数据库（迁移只向前、已应用迁移文件不可修改，校验和不一致会拒绝启动）。需要回退到升级前状态时，停止服务后用升级前备份走受控恢复 CLI（`--backup <备份目录> --apply`）；恢复会提升 `epoch`、撤销全部会话/设备凭证/MCP 令牌/分享链接并轮换分享令牌盐，备份之后的写入会丢失。跨 `/api/sync` 的设备会按 `LIBRARY_EPOCH_CHANGED` 重新引导或进入 fork 预览，无需手工重装。
- SQLite 与 PostgreSQL 不可原地切换：`DATABASE_URL` 的 scheme 决定驱动、备份格式与实例控制元数据，不能通过修改 `DATABASE_URL` 让已有数据原地换库，也不要把一种引擎的备份恢复到另一种引擎。需要迁移时搭建目标引擎的新实例，用跨实例离线账号导入导出 CLI 按账号迁移计划、附件与同步库数据：`npm run migration --workspace=@tripatlas/server -- export-account --account <id|email> --package-dir <dir> --reason <理由>` 与 `import-account --package-dir <dir> --reason <理由>`（核对项见 [docs/sync-operations.md](docs/sync-operations.md)）；导出会撤销原会话/设备凭证，导入会重建分享链接且不自动合并账号。

## 构建与发布

内部包（`@tripatlas/core`、`@tripatlas/sync`、`@tripatlas/local-data`、`@tripatlas/ui`）直接导出 TypeScript 源码，应用在自身构建阶段打包。

| 目标 | 命令 | 产物/说明 |
| --- | --- | --- |
| 服务端 | `npm run build --workspace=@tripatlas/server` | 输出到 `apps/server/dist`（含 `backup/cli.js` 与 `instance/recover-cli.js`）；`npm run migrate` 执行迁移。 |
| Web 端 | `npm run build --workspace=@tripatlas/web` | 输出静态资源到 `apps/web/dist`；需要配置一组地图凭证。 |
| Android Web 资源 | `npm run build --workspace=@tripatlas/mobile` | 输出到 `apps/mobile/dist`。 |
| Android 同步 | `npm run cap:sync --workspace=@tripatlas/mobile` | 构建 Web 资源并同步到 Android 工程。 |
| Android Debug APK | `npm run android:assemble --workspace=@tripatlas/mobile` | 输出 debug APK。 |
| Android Release 签名包 | `npm run android:release --workspace=@tripatlas/mobile` | 检查 Web 资源不含模型密钥，构建 APK/AAB 并扫描产物；需要 `apps/mobile/android/keystore.properties`。 |

Android 构建环境与约定：

- 使用 JDK 21 及以上运行 Gradle；`ANDROID_HOME` 或 `ANDROID_SDK_ROOT` 指向包含 `platforms;android-37.0`、`build-tools;36.0.0` 与 `platform-tools` 的 Android SDK。最低支持 Android 8.0（API 26）。
- Release 签名取自 `keystore.properties`（模板见 `keystore.properties.example`，签名文件与配置不入库）；缺失签名配置时 release 任务直接报错。`npm run check:release-secrets --workspace=@tripatlas/mobile -- <路径>` 可单独扫描产物。
- Capacitor 配置关闭桥接日志（`loggingBehavior: 'none'`），避免日志输出安全存储参数与返回值。
- Android App Links 为可选能力：普通开发/自建默认不配置，绑定继续走 `tripatlas://` 与确认页。需要 HTTPS App Links 时，APK 构建设置 `TRIPATLAS_APP_LINK_HOST=<HTTPS 域名>`（写入 AndroidManifest autoVerify 的 https 域名，路径固定 `/app/open`，没有额外路径配置），Web 构建设置 `VITE_ANDROID_APP_LINK_URL=https://<域名>/app/open`，服务端配置 `ANDROID_APP_LINK_CERT_SHA256=<该 APK 签名证书 SHA-256 指纹>`（默认包名 `com.tripatlas.app`，改包名才需设 `ANDROID_APP_LINK_PACKAGE_NAME`）。域名/指纹不要写死，官方发布与自建打包各自配置自己的值；未安装 App 或校验失败时由服务端 `/app/open` 落地页提示并尝试自定义 scheme。
- 设备冒烟需要 `adb` 与 debug APK：`device:smoke` 覆盖本地启动、原生插件与剪贴板、备份导出/恢复及前后台切换；`sync:https:smoke` 使用两台模拟器与 debug-only 测试 CA 验证绑定预览、双端同步、冲突、解绑与备份恢复；`layout:smoke` 验证安全区、触摸目标、键盘与地图降级。测试证书、调试权限与测试地址不进入正式包。
- 双账号邀请验收：在两个可丢弃的隔离模拟器上给 `sync:https:smoke` 传 `--clear --invite`，清空两端应用数据后验证应用内邀请预览、接受并打开计划，以及成员升降级后的权限。不覆盖系统外链唤起，不与 `--interrupt-cleanup` 合用。
- 故障验收只用可丢弃的隔离模拟器。给 `device:smoke` 传 `--faults --low-storage` 会临时填满 `/data`，验证回滚和释放空间后重试，并留下测试计划。给 `sync:https:smoke` 传 `--clear --interrupt-cleanup` 会清空两端应用数据，在 B 端恢复提交后挂起附件和凭证清理，强停应用，再检查冷启动续做。省略 `--interrupt-cleanup` 可单独验收正常恢复重载。
- `npm run clean` 只按白名单删除可再生的构建、视觉回归与 Android 同步/构建产物；`npm run clean -- --dry-run` 只列出目标而不删除。它不会删除 `.env*`、`apps/server/data`、`node_modules`、`.slim/deepwork`、密钥/签名或 Android 本地配置与 `.gradle`。

## 验证

根验证与各工作区命令以根 `package.json` scripts 与 `.github/workflows/*` 为准，直接执行即可，无需预构建内部包：

- `npm run verify`：先并行执行快速门禁（仓库卫生与架构检查、运行时脚本与 AI 模型目录生成物校验、ESLint、各工作区类型检查、发布/启动/门禁与清理脚本测试），通过后运行全部工作区测试；可用 `-- --concurrency=<n>` 或 `VERIFY_CONCURRENCY` 调整并发度。
- `npm test --workspace=@tripatlas/<包>`：单包测试；设置 `TEST_DATABASE_URL=postgres://...` 运行服务端 PostgreSQL 迁移集成测试。
- `npm run visual:docker:test`：在固定 Playwright 镜像中运行共享 UI 确定性视觉回归（本地与 CI 同环境，不进入默认 `verify`）；`npm run visual:docker:update` 显式更新基线；宿主机直跑用 `visual:test` / `visual:update`。场景与基线规则见 [tools/visual/README.md](tools/visual/README.md)。
- `npm run layout:smoke --workspace=@tripatlas/mobile`：Android 模拟器固定样例链路的布局冒烟（创建计划→行程页竖/横屏→地图浮层→设置页软键盘；覆盖安全区、触控目标、软键盘与地图降级；需要 Android 模拟器及已安装的 debug 构建，使用 `--install` 时再提供 APK；不进入默认 `verify`/CI，不是全应用逐页验收，实际覆盖以脚本为准，见上文「Android 构建环境与约定」）。

### 持续集成

`.github/workflows/ci.yml` 定义持续集成的触发条件、校验 job 与执行命令，以该工作流为准；PR 类型等规则与 `.github/workflows/ci.yml`、`release-please-config.json` 保持一致。

### 发布流程

- 版本号唯一来源是根 `package.json` 的 `version`，发布 tag 为 `v<version>`；Android `versionName` 直接使用该版本，`versionCode` 由 `scripts/release/version.mjs` 计算并经 `apps/mobile/scripts/run-gradle.mjs` 注入 Gradle，换算规则以该脚本为准。
- 提交与 PR 标题遵循 Conventional Commits（`feat:`、`fix:`、`perf:` 等，描述用中文）。Release Please 在 `main` 上维护待发布 PR（版本号与 `CHANGELOG.md`），合并前需人工确认版本号与变更内容；合并后由 Release Please 立即创建 `v<version>` tag 并创建对外不可见的 GitHub 草稿（Draft）Release（含 CHANGELOG 正文，不进入 `/releases/latest`）。Release Please 工作流必须配置 Secret `RELEASE_PLEASE_TOKEN`（令牌事件需能触发后续 CI），缺失时校验步骤直接失败，不会退回 `GITHUB_TOKEN`。也可手动推送匹配根版本号的带注释 tag（必须指向 `main` 历史且与根 `package.json` 版本一致），缺少 Release 时流水线自动创建草稿并生成说明兜底。
- 推送 `v*.*.*` tag 后，`.github/workflows/release.yml` 负责发布校验、Android Release APK/AAB 构建与签名校验、Docker 镜像推送以及 GitHub Release 发布；GitHub Release 采用草稿先行：`publish` 先把全部产物上传到草稿，全部上传成功后再一次性转为正式发布（稳定版按语义化版本标记 Latest，重跑旧版本不抢占；预发布不占用 `/releases/latest`），消除安装包尚未传完时 Release 已公开或 Web 固定下载链接 404 的窗口；job 拆分、依赖与执行命令以该工作流为准。Android 构建、镜像（`image`）与发布汇总（`publish`）job 均绑定 `environment: release`，相关 Secrets 与 Variables 仅在该受保护环境中可见；正式发布前需在仓库 Settings → Environments 中配置 `release` 的保护规则（如必需审批）及其 Secrets/Variables。桌面端与 iOS 宿主骨架不进入正式发布流程，也不维护独立 CI 流水线，仅保留本地静态测试。`dry_run: true` 可演练完整构建与签名校验而不创建 Release 或推送镜像。
- 预发布与兼容政策：自 1.0.0 起执行稳定语义化版本规则，破坏性变更提升主版本（`major`），新功能提升次版本（`minor`），问题修复提升修订版本（`patch`）；有对外影响的旧入口保留薄适配并标注 `@deprecated`（替代方案、原因、最早移除版本），小版本只标记、大版本移除。预发布版本使用带 `-` 的 semver（如 `1.1.0-rc.1`），需与根 `package.json` 版本一致并走同一发布校验；发布流水线把含 `-` 的版本创建为 GitHub Pre-release，不进入 `/releases/latest` 与 Web/客户端更新使用的最新稳定清单。
- GHCR 镜像坐标与标签：正式发布工作流将服务端镜像推送到 `ghcr.io/tripatlas/tripatlas`（按 `ghcr.io/<owner>/<repo>` 生成，当前仅 `linux/amd64`）。`docker/metadata-action` 按根版本生成 `<version>`（如 `0.3.1`）与 `<major>.<minor>`（如 `0.3`）两个标签，不生成 `latest`，也不带 `v` 前缀；仅在正式发布（推送 tag，或 `workflow_dispatch` 且 `dry_run=false`）时推送。Compose 默认从本地 `Dockerfile` 构建；使用已发布镜像时把 `image` 指向 `ghcr.io/tripatlas/tripatlas:<version>`。
- 发布所需 Repository Secrets：

| Secret | 用途 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` | 正式 Android 发布 keystore 与签名配置 |
| `VITE_AMAP_KEY`、`VITE_AMAP_SECURITY_CODE`、`VITE_TENCENT_KEY` | Web 构建地图凭证（高德与腾讯不能同时配置） |
| `VITE_API_BASE_URL` | Web 静态构建的 API 基地址（可空表示同源） |
| `RELEASE_PLEASE_TOKEN` | Release Please 创建发布 PR 与 tag 的令牌（通常为 fine-grained PAT，需具备 `contents: write`、`pull-requests: write` 且其事件可触发 CI）；未配置时工作流直接失败，不会退回 `GITHUB_TOKEN` |

- 发布所需 Repository Variables：`ANDROID_RELEASE_CERT_SHA256` 为正式 Android 签名证书的 SHA-256 指纹（去掉冒号、小写十六进制），非 dry-run 发布时必填并与构建产物校验证书一致；缺失时 Android job 直接失败。

## 许可证

本项目源代码以 [MIT License](LICENSE) 发布。第三方数据、依赖与外部服务的许可、署名与使用条款见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，其中包括内置中国行政区划中心点数据（Vonng/adcode，CC BY 4.0）与随包内置并可在线更新的 models.dev 模型目录快照（MIT）。
