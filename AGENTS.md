# AGENTS.md

给在本仓库工作的编码代理与贡献者的约定；当前处于启动阶段，设计约束见 [`RESTART_PLAN.md`](./RESTART_PLAN.md)，探针记录见 [`docs/phase0-probe.md`](./docs/phase0-probe.md)。

## 结构约束

- `packages/core`：只用 TypeScript，不依赖 DOM、Node、React、数据库驱动、Capacitor 或 `local-data` / `ui`。用例通过端口访问数据与外部服务。
- `packages/ui`：只依赖注入的 `AppServices` 与 React；禁止直接 `fetch` / `XMLHttpRequest` / 浏览器存储 / SQLite / Capacitor 插件。
- `packages/local-data`：只依赖 `SqliteDriver` 接口，不绑定具体插件，不依赖 React / UI / Capacitor。
- 各端入口（`apps/web`、`apps/mobile`）负责组装适配器；平台差异只落在端侧适配层。

以上方向由根 `eslint.config.js` 的 `no-restricted-imports` / `no-restricted-globals` 强制，`npm run lint` 必须零违规。

## 数据与安全

- 金额相关算法、契约与渲染统一来自共享逻辑包；新骨架在迁移业务前不另写第二套实现。
- 本地数据库迁移用 `PRAGMA user_version`，每版本独立事务；失败必须回滚并保留原数据与版本号。
- 备份只用一致性手段（`VACUUM INTO` 或原生 backup API），不得直接复制正在写入的 WAL 数据库文件。
- 模型密钥、令牌等凭证不入库、不进日志与文档；本地放 `.env.local`（gitignore），正式实现走系统安全存储并在运行期输入。
- 探针阶段的 `VITE_OPENROUTER_KEY` 只用于调试包，不得打进发布包。

## 验证

- 改完代码：`npm run verify`（typecheck → lint → test → check:hygiene）。
- 改到 Android 工程或移动端：`npm run build --workspace @tripatlas/mobile && cd apps/mobile && npx cap sync android`，再用 Android Studio 自带 JBR 执行 `./gradlew assembleDebug`（`JAVA_HOME` 指向 JBR；系统 PATH 里的 Java 8 不用于构建）。
- 新增或修改 SQL 语法时，同时跑 `packages/local-data/test/driverContract.test.ts`，并在真机/模拟器探针页复跑两套驱动契约。
- 文档与注释不写本机绝对路径、仓库外文档编号或需求内部编号；只写当前事实与「为什么」。

## 已知环境事项

- 仓库路径含非 ASCII 字符时 AGP 会拒绝构建，`android/gradle.properties` 已设 `android.overridePathCheck=true`。
- Hyper-V 保留端口会占用模拟器默认 5554/5555，启动时显式传 `-ports 7400,7401`（控制台端口偶数、ADB 端口奇数）。
- 免费外部模型可能上游限流（429），探针记录需区分限流与网络/CORS 失败。
