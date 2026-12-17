# TripAtlas

TripAtlas 是本地优先的旅行规划工具，单仓包含 Android App、自托管 Web 端与服务端。Android App 不连接任何 TripAtlas 服务即可完整使用，计划、行程、账单、结算和备份都保存在本机 SQLite；Web 端连接自托管服务端，提供账号、多人协作、公开分享与平台管理能力。

## 产品范围

| 端 | 当前能力 |
| --- | --- |
| Android App（本地模式） | 计划与成员、行程版本管理、导入解析、账单与结算、模板与草稿、导出独立 HTML 快照、本地附件、整库备份与恢复、AI 草稿生成。首次启动自动创建本地空间，不需要账号或服务端地址；联网可用在线地图与外部模型，断网时核心功能正常、外部能力降级。 |
| Web 端（在线模式） | 自托管服务上的账号注册登录、计划与协作邀请、行程版本、账单与收据、结算、模板与草稿、公开分享链接、平台 AI 配置与配额、MCP、超管后台。API 基地址可指向同源、跨源服务或反向代理。 |
| 服务端 | 提供在线 API、权限控制与 Web 静态资源托管；数据库支持 PostgreSQL 与 SQLite。 |

本地模式不提供账号注册登录、多人协作、公开分享链接、平台管理和跨设备同步；这些能力只在连接自托管服务端时可用。Android 与 Web 共用纯 TypeScript 领域核心（`@tripatlas/core`）和共享 UI 组件。预算与账单共用统一费用类别（城际交通、住宿、当地交通、门票、餐饮、购物、娱乐、其他），预算项与账单的归属统一由共享规则计算；行程数据只接受当前契约。Android 当前最低支持 Android 8.0（API 26），暂不支持 iOS 与桌面客户端。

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

服务端启动前先构建并执行迁移；Web 端可构建后由服务端托管，也可将 `dist` 部署到静态站点并单独配置 API 地址。完整部署变量样例见仓库根 [`.env.example`](.env.example)。

### Docker Compose 部署

仓库根提供 `Dockerfile`、`docker-compose.yml`、`.dockerignore` 与 `docker/` 启动/备份脚本，镜像内直接构建服务端与 Web 产物并由服务端同源托管。

```bash
# 1. 准备仓库根 .env：至少填写一组前端地图凭证（高德或腾讯）；
#    服务端密钥 JWT_SECRET / SECRET_KEY 可留空，首次启动会自动生成并持久化到数据卷。
# 2. 默认形态：单容器 + 内嵌 SQLite（宿主端口 8080）
docker compose up -d --build
curl -fsS http://localhost:8080/readyz

# 3. 可选形态：双容器 server + PostgreSQL（宿主端口 8081，需要 POSTGRES_PASSWORD）
docker compose --profile postgres up -d server-postgres db
```

- 前端 `VITE_API_BASE_URL` 留空表示同源；跨源部署时需填写绝对地址并配置服务端 `CORS_ORIGINS`。
- Web 产物在镜像构建阶段生成，地图凭证通过 `build.args` 传入（见 `docker-compose.yml`）。
- 数据卷 `tripdata` 持久化数据库、票据与自动生成的密钥，`tripbackups` 持久化备份；SQLite 一致性备份可执行 `docker/backup.sh`（`VACUUM INTO` 并校验副本）。服务端内置迁移与 `/healthz`、`/readyz` 探针。

## 构建与发布

内部包（`@tripatlas/core`、`@tripatlas/local-data`、`@tripatlas/ui`）直接导出 TypeScript 源码，无需预先构建；各应用在自身构建时打包所需源码。

| 目标 | 命令 | 产物/说明 |
| --- | --- | --- |
| 服务端 | `npm run build --workspace=@tripatlas/server` | 输出到 `apps/server/dist`；`npm run migrate --workspace=@tripatlas/server` 执行数据库迁移，`npm run start --workspace=@tripatlas/server` 启动服务。 |
| Web 端 | `npm run build --workspace=@tripatlas/web` | 输出静态资源到 `apps/web/dist`；需要配置一组地图凭证。 |
| Android Web 资源 | `npm run build --workspace=@tripatlas/mobile` | 输出到 `apps/mobile/dist`。 |
| Android 同步 | `npm run cap:sync --workspace=@tripatlas/mobile` | 构建 Web 资源并同步到 Android 工程。 |
| Android Debug APK | `npm run android:assemble --workspace=@tripatlas/mobile` | 输出 `apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`。 |
| Android Release 签名包 | `npm run android:release --workspace=@tripatlas/mobile` | 先检查 Web 资源不含模型密钥，再构建并扫描 APK/AAB；需先配置 `apps/mobile/android/keystore.properties`。 |

Android 构建环境要求：

- `JAVA_HOME` 指向 Android Studio 自带的 JBR（使用其 Gradle Wrapper，不依赖系统默认旧 JDK）；`ANDROID_HOME` 指向本机 Android SDK（需包含 API 37 平台）。
- 原生工程已处理非 ASCII 仓库路径；首次构建前确认 `apps/mobile/android/local.properties` 指向本机 SDK（该文件不入库）。
- Release 构建使用 `keystore.properties` 中的发布签名（模板见 `apps/mobile/android/keystore.properties.example`；`keystore.properties` 与 `*.jks`/`*.keystore` 已被 git 忽略，不入库）。缺失签名配置时 release 任务会直接报错，不会静默产出未签名包。
- `npm run android:release --workspace=@tripatlas/mobile` 会依次构建 Web 资源、扫描 `dist`、同步 Android 工程、执行 `assembleRelease` 与 `bundleRelease`，并扫描 `outputs` 下的 APK/AAB 以拦截疑似模型密钥；扫描结果会报告实际检查的文件/条目数量，脚本也可单独运行 `npm run check:release-secrets --workspace=@tripatlas/mobile -- <路径>`。
- Release 流程可用临时测试 keystore 完整验证签名构建与 `apksigner` 校验；正式发布前替换为真实 keystore，签名产物、keystore 与 `keystore.properties` 均不入库。
- 本地调试可使用模拟器或真机安装 debug APK；不要求手机连接任何 TripAtlas 远程服务。最低支持 Android 8.0（API 26），通过 Android Lint `NewApi` 与代码兼容约束保持最低版本兼容，不专门准备 API 26 模拟器；设备实测覆盖 API 37 模拟器。
- Capacitor 配置关闭桥接日志（`loggingBehavior: 'none'`），避免 debug 日志输出安全存储写入的模型 API Key 等敏感参数与返回值。
- 连接模拟器或真机后可执行设备冒烟：`npm run device:smoke --workspace=@tripatlas/mobile -- --serial <设备序列号> --write --lifecycle`（需 `adb` 在 PATH 中并已安装 debug APK；加 `--install` 会先重装默认 APK）。默认只跑基础 10 项检查；同时提供 `--write` 与 `--lifecycle` 时共验证 20 项：首页本地模式、Capacitor 日志关闭、原生插件注册、原生剪贴板写入、主要 Tab、备份快照生成、WebView 剪贴板受限时复制备份 JSON、前后台切换，以及强制停止后重建 WebView 的数据与配置恢复。
- 模拟器上可追加故障注入检查：`--faults` 仅允许在模拟器执行，追加 14 项检查（与前两项开关合计 34 项），验证恢复事务中途失败后数据保持原样、升级失败时显示明确提示并停止加载业务数据且原库保留、恢复原数据库后正常启动；再加 `--low-storage` 追加 8 项检查（合计 42 项）并临时填满 `/data`，验证写入失败提示与既有计划完好，并在清理后确认可以重新创建计划。脚本通过 `adb push` 临时文件中转写入二进制数据库并在写入后回读校验，快照同时合并 `-wal` 内容，结束时会尽量清理填充文件与原数据库；故障注入会修改应用数据，请只在可清数据的测试模拟器上使用。
- `apps/mobile/scripts/run-gradle.mjs` 在 Windows 调用 `gradlew.bat`、在类 Unix 环境通过 `bash gradlew` 执行 Gradle 任务，`android:assemble` 与 `android:release` 可直接在 CI 的 Linux runner 上运行。

## 验证

| 命令 | 内容 |
| --- | --- |
| `npm run verify` | 根验证：全部工作区类型检查、ESLint、运行时脚本校验、全部测试与仓库卫生检查。 |
| `npm run check:hygiene` | 检查仓库文本不包含本机绝对路径、用户目录或模型密钥。 |
| `npm test --workspace=@tripatlas/core` | 领域规则、契约、渲染器与核心用例测试。 |
| `npm test --workspace=@tripatlas/local-data` | 真实 SQLite 驱动下的迁移、仓储、备份与附件测试。 |
| `npm test --workspace=@tripatlas/ui` | 共享本地与在线界面测试。 |
| `npm test --workspace=@tripatlas/server` | 服务端接口与业务测试（SQLite 驱动；设置 `TEST_DATABASE_URL=postgres://...` 时额外执行 PostgreSQL 迁移集成测试）。 |
| `npm test --workspace=@tripatlas/web` | Web 页面与流程测试；不需要地图凭证。 |
| `npm test --workspace=@tripatlas/mobile` | 移动端脚本与适配器单测（含设备冒烟辅助函数，不需要连接设备）。 |

### 持续集成

`.github/workflows/ci.yml` 在推送到 `main`、Pull Request 以及手动触发时运行：

- 根校验：Node.js 24 下执行 `npm run verify`；
- PostgreSQL 集成测试：使用 `postgres:16-alpine` 服务并通过 `TEST_DATABASE_URL` 启用服务端 PostgreSQL 迁移集成用例；
- 应用构建：服务端、Web（注入占位高德凭证，不使用真实密钥）与移动端 Web 资源；
- Android Debug APK：配置 Temurin JDK 21 与 Android SDK（`platforms;android-37.0`、`build-tools;36.0.0`），执行 `android:assemble` 并上传 APK 产物；
- 手动触发时可勾选 `release_check`：使用临时测试 keystore 执行 `android:release`，校验签名产物与发布密钥扫描后上传 APK/AAB。

手工验收至少覆盖：

- 全新安装无需任何服务端地址即可创建本地空间；新建计划、保存行程、导入、记账与结算在断网时可用，强制停止并重启后数据仍在。
- 联网时地图瓦片与外部 AI 生成可用；断网或外部服务失败时给出明确提示，不影响本地数据读写。
- 备份包含附件并能完整恢复；删除数据需要二次确认；升级失败时保留原数据库与升级前副本。
- Web 端连接自托管服务端后登录、协作与公开分享流程不回退。
