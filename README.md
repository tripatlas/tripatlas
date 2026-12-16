# TripAtlas（重启工程骨架）

> 当前处于启动阶段：只搭了工作区底座、包边界与阶段 0 真机探针，业务实现仍在 platform 仓迭代。
> 设计约束与实施顺序见 [`RESTART_PLAN.md`](./RESTART_PLAN.md)，探针实测结果见 [`docs/phase0-probe.md`](./docs/phase0-probe.md)。

## 结构

| 路径 | 职责 |
|---|---|
| `packages/core` | 平台无关的业务核心：用例、上下文、能力声明与端口接口；不依赖 DOM、Node、React、数据库驱动或 Capacitor |
| `packages/shared` | 从 platform `v0.4.0` 迁入的纯逻辑共享包（契约、算法、解析、渲染、AI 协议与输出校验），唯一实现 |
| `packages/local-data` | SQLite 驱动接口 `SqliteDriver`、基于 `PRAGMA user_version` 的迁移器、驱动契约套件与探针仓储；不绑定具体原生插件 |
| `packages/ui` | 共享 React UI；只接收注入的 `AppServices`，不直接联网、读存储或调用平台 API |
| `apps/web` | Web 启动入口（Vite），组合 `ui` 与适配器 |
| `apps/mobile` | Capacitor 9 Android 启动入口；含两种 SQLite 驱动的探针适配与自写薄插件 |
| `scripts/check-hygiene.mjs` | 仓库卫生检查：禁止本机绝对路径与模型密钥字面量进入仓库文本 |
| `docs/phase0-probe.md` | 阶段 0 技术探针结果与驱动对比记录 |
| `docs/migration.md` | 从 platform 迁移的基线、已完成模块与后续顺序 |

## 环境与命令

Node 24+（`.nvmrc`）；Android 构建需要 Android Studio 2026.1.4+（自带 JBR 25）与 SDK Platform 37。

```bash
npm install
npm run verify                 # typecheck + lint + test + check:hygiene
npm run build --workspace @tripatlas/shared   # 共享包需先构建 dist（消费方测试/构建依赖）
npm run build --workspace @tripatlas/web
npm run build --workspace @tripatlas/mobile
cd apps/mobile && npx cap sync android && cd android && ./gradlew assembleDebug
```

- 模拟器若因 Hyper-V 保留端口冲突无法启动，用显式端口：`emulator -avd <name> -ports 7400,7401`。
- 移动端外部模型探针的本地凭证放在 `apps/mobile/.env.local`（不入库，模板见 `apps/mobile/.env.example`）。
- 各包依赖方向由根 `eslint.config.js` 的 `no-restricted-imports` / `no-restricted-globals` 强制。
