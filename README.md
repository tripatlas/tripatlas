# TripAtlas 重启后单仓

> 目标：Android App 不连接 TriAtlas 服务端即可使用完整本地功能（本机 SQLite + 外部地图/AI）；Web 继续连接自托管服务端提供账号、协作与在线分享；业务规则统一在 `packages/core` / `packages/shared`。
>
> 架构与验收见 [`RESTART_PLAN.md`](./RESTART_PLAN.md)；阶段 0 技术验证见 [`docs/phase0-probe.md`](./docs/phase0-probe.md)；迁移记录见 [`docs/migration.md`](./docs/migration.md)。

## 结构

| 路径 | 职责 |
|---|---|
| `packages/core` | 平台无关业务核心：实体、用例、校验、权限与仓储/AI/密钥/平台端口；不依赖 DOM、Node、React、数据库驱动或 Capacitor |
| `packages/shared` | 行程算法、解析/导入、阶段归属、分摊结算、渲染/导出、AI 输出校验、权限矩阵等纯逻辑（源自 platform v0.4.0） |
| `packages/local-data` | 本地 SQLite：`SqliteDriver` 端口、`PRAGMA user_version` 迁移、驱动契约测试、工作空间仓储与备份恢复实现 |
| `packages/ui` | 共享 React UI：只依赖注入的 `AppServices`，不直接请求网络、访问存储或平台 API |
| `apps/web` | Web 启动入口与在线 HTTP 适配（当前保留 platform v0.4.0 在线基线，共享 UI/核心收口为后续阶段） |
| `apps/mobile` | Capacitor 9 Android 入口：本地 SQLite 工作空间、Keystore 安全存储、SAF 导出/系统分享、直连外部 AI、断网可用 |
| `apps/server` | 自托管服务端（Express/认证/RBAC/PostgreSQL·SQLite/在线分享/管理/同步），当前保留 platform v0.4.0 基线 |
| `scripts/check-hygiene.mjs` | 仓库卫生检查：禁止盘符路径、用户目录和模型密钥形状的内容入库 |
| `docs/` | 阶段 0 探针报告与迁移记录 |

## 本地 App 功能（`packages/ui` + `packages/core` + `packages/local-data`）

- 首次启动自动创建本地工作空间（单用户、无账号、无远端请求），SQLite 数据保存在应用私有目录
- 旅行计划新建/编辑/删除/恢复；行程版本查看、恢复、删除、存为模板；本地成员；账单记录/编辑/删除/恢复、自动阶段归属、分摊与结算
- 导入本地解析（HTML/JSON/文本，支持问题提示）；独立离线 HTML 导出（保存到文件/系统分享/复制）
- AI 直连生成/编辑草稿与采纳（OpenAI 兼容 / Anthropic / Gemini 协议）；草稿确认前不改正式行程；API Key 存 Android Keystore 加密存储，不写入数据库/备份/日志
- 本地模板；AI 配置；账单收据附件保存在应用私有目录（数据库只留元数据，单文件上限 5 MB）；完整 JSON 备份导出（内嵌附件文件）、整库恢复、删除空间数据二次确认并提醒先备份，删除/恢复与附件文件同步并支持失败回滚
- 行程在线地图（OpenStreetMap 瓦片，离线/加载失败/无坐标自动降级为文字行程）；顶栏网络状态（Android 通过 `@capacitor/network` 原生插件）与离线提示，系统返回键逐级关闭详情/表单；原生层只负责生命周期、SQLite、安全存储、文件、分享、网络状态与返回键
- 本地模式不展示邀请、多人协作、公开分享链接、平台管理；在线分享降级为独立 HTML 快照
- 升级迁移前保留数据库副本；迁移失败停止加载业务数据并保留原库与备份提示；支持 R8 release 构建（`assembleRelease`，需自行配置发布签名）

## 开发与验证

Node 24+（`.nvmrc`）；Android 构建需要 Android Studio 自带 JBR 25（`JAVA_HOME` 指向 JBR，系统 PATH 的 Java 8 不足以构建），SDK Platform 37。

```bash
npm install
npm run build --workspace @tripatlas/shared   # 首次/修改 shared 后先构建 dist
npm run verify                                # typecheck + lint + test + check:hygiene
npm run build --workspace @tripatlas/mobile
cd apps/mobile && npx cap sync android && cd android && ./gradlew assembleDebug
```

- 模拟器默认端口可能被 Hyper-V 保留端口占用，使用 `emulator -avd <name> -ports 7400,7401`；ADB 序列号 `emulator-7400`
- 外部模型默认配置写在 `apps/mobile/.env.local`（gitignore，模板 `.env.example`）；若设置环境变量构建，注意构建产物内联了该值，分享 APK 前请删除 `.env.local` 重建或吊销密钥
- 架构边界由 `eslint.config.js` 的 `no-restricted-imports` / `no-restricted-globals` 强制
- Web 的 API 基地址通过 `VITE_API_BASE_URL` 运行时注入，不写死同源路径
