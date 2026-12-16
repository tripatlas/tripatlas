# AGENTS.md

本仓库的架构边界、约定与验证方式。实施顺序见 [`RESTART_PLAN.md`](./RESTART_PLAN.md)，探针记录 [`docs/phase0-probe.md`](./docs/phase0-probe.md)，迁移记录 [`docs/migration.md`](./docs/migration.md)。

## 结构约定

- `packages/core`：只写纯 TypeScript，禁止 DOM、Node、React、SQLite 驱动、Capacitor 以及 `local-data` / `ui`；只通过端口访问数据、网络、密钥与平台能力，业务规则不依赖具体数据库或 UI。
- `packages/shared`：平台无关算法与契约的唯一实现。修改后必须 `npm run build --workspace @tripatlas/shared`（其它包类型与运行依赖其 `dist`）。
- `packages/local-data`：只实现 `SqliteDriver` 接口、迁移、仓储与备份；不依赖 React / UI / Capacitor。
- `packages/ui`：只接收注入的 `AppServices`，禁止直接 `fetch` / `XMLHttpRequest` / 浏览器存储 / SQLite / Capacitor；页面不得拼 SQL 或直接访问本机数据库。
- 端侧入口 `apps/web`、`apps/mobile` 只做组合装配：选择适配器、提供平台能力、启动 UI。
- 本地模式（`createCapabilityProfile('local')`）只包含 externalAi / maps / localExport；邀请、多人协作、公开分享、平台管理、MCP、同步等在线专属能力不进本地模式。

边界由 `eslint.config.js` 的 `no-restricted-imports` / `no-restricted-globals` 强制，`npm run lint` 会报违规。

## 数据与安全约定

- 业务规则、校验、分摊、阶段、结算、导入导出、AI 输出校验统一调用 `@tripatlas/shared` / `@tripatlas/core`，不得在 UI 或端侧另写一份。
- 本地数据库结构由 `@tripatlas/local-data` 的 `LOCAL_MIGRATIONS` 和 `PRAGMA user_version` 管理；只增不改。升级前已有数据时由端侧 `VACUUM INTO` 留副本，迁移失败停止加载业务数据，不覆盖/删除原库。
- 备份/恢复走 `WorkspaceBackupPort` 的一致快照，恢复必须整库事务替换并校验表白名单；删除空间数据必须二次确认。
- 模型密钥、令牌等凭证只进 `SecretStore`（Android 为 Keystore + AES-GCM 加密的原生安全存储），不进 SQLite、备份、日志、文档或仓库；`.env.local` 已被 gitignore，分享 APK 前删除其中密钥并重建。
- 探针/调试日志不得输出密钥或完整凭证；阶段 0 的 `VITE_OPENROUTER_KEY` 仅用于本地调试期，构建产物会内联该值。
- 文档与注释不写本机绝对路径、盘符账户目录或真实密钥。

## 验证

- 提交前：`npm run verify`（typecheck + lint + test + check:hygiene）。首次或 shared 改动后先 build shared。
- 本地核心/数据层：`npm test --workspace @tripatlas/local-data`（真实 `node:sqlite` 覆盖计划/行程/账单/结算/持久化/备份恢复/AI 草稿）。
- 移动端：`npm run build --workspace @tripatlas/mobile && cd apps/mobile && npx cap sync android`，然后在 `apps/mobile/android` 下设置 `JAVA_HOME` 为 Android Studio JBR 后执行 `./gradlew assembleDebug`。
- 模拟器/真机：`adb install -r <apk>`、`adb shell am start -W -n com.tripatlas.app/.MainActivity`，日志过滤 `[PROBE]`；调试 WebView 可用 `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`。
- 修改 SQL、迁移或表结构时同步更新 `packages/local-data/test/` 并重新跑 typecheck/test。
- 本地 SQL 方言仅 SQLite；在线服务端 PostgreSQL/SQLite 由 `apps/server` 自身测试覆盖。

## 已知注意

- 仓库路径含非 ASCII 时 AGP 默认拒绝，`apps/mobile/android/gradle.properties` 已开启 `android.overridePathCheck=true`。
- Hyper-V 保留端口可能覆盖模拟器默认 5554/5555，需 `-ports 7400,7401` 启动。
- OpenRouter 免费推理模型可能把输出额度全部消耗在推理上：本地生成使用精简提示词与 8192 输出额度，`nvidia/nemotron-3.5-lightning:free` 实测可用；连接测试给了 1024 额度以容纳推理。若换模型仍失败，App 会显示失败原因并保留任务记录。
- Web 与 Server 当前仍是在线基线，尚未切换到共享 `core` / `ui`；下一阶段收口时保持 Web 400 用例与 Server 260 用例回归通过。
