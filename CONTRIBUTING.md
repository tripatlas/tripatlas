# 参与贡献

感谢你愿意改进 TripAtlas。开始前请先阅读 [AGENTS.md](AGENTS.md)：它记录了仓库架构边界、共享 UI 约束、数据/同步不变量与文档规则；未完成事项见 [TODO.md](TODO.md)。

## 开发环境

- Node.js 24+、npm 11+（`package.json` 固定 `packageManager` 为 `npm@11.11.0`）。
- 安装依赖：`npm ci`。
- Android 构建另需 JDK 21+ 与 Android SDK（`platforms;android-37.0`、`build-tools;36.0.0`、`platform-tools`）；设备冒烟需要 `adb` 与模拟器。
- 本地运行配置按 [README.md](README.md)「配置文件与生效位置」放置：Docker Compose 使用根 `.env`，`npm start` 读取 `apps/server/.env`，Web 与移动端 Vite 构建读取各自的 `.env.local`。这些文件都已被 git 忽略，不要提交。

## 提交与 PR

- 提交信息与 PR 标题使用 Conventional Commits（类型见 `.github/workflows/ci.yml`：`feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`build`、`ci`、`chore`、`deps`、`revert`），正文用中文说明改了什么、为什么；不要添加 `Co-Authored-By` 等 AI/工具署名。
- 一次提交/PR 只包含当前任务相关的改动，不混入无关重构、格式化或文档。
- 不提交 `.env`/`.env.local`、真实 API Key 或令牌、数据库、附件、备份、构建产物、签名与密钥文件；文档、注释与测试不写本机绝对路径或用户目录。
- 破坏性变更或方案取舍请先在 Issue/PR 中说明证据与影响；涉及对外入口删改时遵守 [README.md](README.md) 的预发布与兼容政策。
- 新行为请配对应的行为级测试；修复优先附可复现的回归测试。不要为让测试通过而删除、跳过、反转断言或弱化基线。

## 验证

按改动面选择定向测试，并在提交前运行相应仓库校验（命令以根 `package.json` scripts 与 `.github/workflows/*` 为准）：

- `npm run verify`：快速门禁（卫生、架构、生成物、ESLint、类型检查、脚本测试）与全部工作区测试。
- `npm run check:hygiene`：确认没有绝对路径、密钥等进入受版本控制的文本文件。
- `npm test --workspace=@tripatlas/<包>`：单包测试；服务端 PostgreSQL 集成测试需设置 `TEST_DATABASE_URL`。
- 共享 UI 或真实渲染改动按 [README.md](README.md)「验证」运行对应视觉回归/设备冒烟，并审阅结果。

## 安全与行为准则

- 漏洞请按 [SECURITY.md](SECURITY.md) 私密报告，不要在公开 Issue/PR 中披露。
- 参与讨论与评审时保持尊重、聚焦事实与可复现证据。
