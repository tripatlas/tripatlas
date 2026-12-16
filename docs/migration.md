# 从 platform 迁移记录

## 迁移基线

- 来源仓库：`tripatlas/platform`
- 基线标签：`v0.4.0`（本地 tag，指向提交 `86151f8`：`chore(release): 升级平台版本至 0.4.0`；其前两个提交为 `fe61f21` 与 `d3f43e0`，数据契约 v2）
- 版本状态：platform 根包 / `apps/web` / `apps/server` 版本已升至 0.4.0；`packages/shared` 在本仓迁移后版本为 0.4.0，并改为 `private`
- 原则：按模块切主。模块迁入本仓后由本仓接管，platform 该模块冻结，不再新增逻辑；其余模块在 platform 继续迭代，后续按顺序迁入。

## 已完成

### `packages/shared`

- 来源：`platform/packages/shared`（标签 `v0.4.0`，111 个源码/脚本/测试文件，含 `__fixtures__`、渲染基线与 runtime 生成脚本）
- 适配：
  - `package.json`：版本 0.4.0、`private: true`、移除 GitHub Packages 发布配置，保留全部子路径导出与构建脚本
  - `tsconfig.json` / `tsconfig.build.json`：适配本仓 `tsconfig.base.json`，覆盖 NodeNext 模块解析与 `verbatimModuleSyntax: false`（共享包沿用 Node ESM `.js` 说明符）
  - 仅做 5 处无行为变化的 lint 清理：去除未使用变量/导入、正则字符类多余转义、精度字面量加说明性禁用、移除失效的 eslint-disable 注释
- 验证：
  - `npm run typecheck --workspace=@tripatlas/shared` 通过
  - `npm test --workspace=@tripatlas/shared`：33 个测试文件 / 427 个用例全部通过
  - `npm run build --workspace=@tripatlas/shared` 通过（`runtimeScript.generated.ts` 生成与 `dist` 输出正常）
  - 根 `npm run lint` 通过

### `apps/server` 与 `apps/web` 在线基线

- 来源：`platform/apps/server` 与 `platform/apps/web`（标签 `v0.4.0`），先完整搬入现有在线实现作为迁移期基线，不改变业务行为
- 适配：
  - 改用本仓 `@tripatlas/shared` 工作区依赖，包名 `@tripatlas/server` / `@tripatlas/web`，版本 `0.4.0`
  - 根 `npm install` 统一提升依赖；跳过 platform 自带 lockfile 与本地运行目录（`backups/`、`data/`、`.env*`）
  - 无行为变化 lint 清理：未使用局部变量/参数、移除未注册的 `react-hooks/exhaustive-deps` 禁用注释、全角空格改 `\u3000` 转义、正则多余转义、`prefer-const`
- 验证：
  - `@tripatlas/server` 类型检查、构建通过；24 个测试文件 / 260 个用例全部通过
  - `@tripatlas/web` 类型检查通过；72 个测试文件 / 400 个用例全部通过
  - 根 `npm run lint`、`npm run check:hygiene` 通过
  - 注：`web` 生产构建仍按原逻辑要求配置高德/腾讯地图凭证（测试模式跳过），本阶段未做生产包冒烟

## 待迁移（按顺序）

1. `core`：从 platform `apps/server/src/modules` 抽用例、权限策略与事务端口（plans / itinerary / expenses / members / 结算优先；ai / drafts / edit / sync 最后）
2. `local-data`：按客户端读写模型建本地 SQLite schema、迁移与仓储（阶段 0 已验证驱动与迁移机制）
3. `ui`：迁入 platform `apps/web` 页面与组件，改为注入 `AppServices`
4. `apps/server` / `apps/web`：切换为共享 `core` 与 HTTP 适配器；清理旧实现
5. 在线专属能力（账号、RBAC 执行层、审计、公开分享、平台管理、MCP、平台内 AI 配额、同步）留在服务端

## 已知风险与注意

- 共享包构建产物 `dist/` 不入库：消费方测试/构建前需先 `npm run build --workspace=@tripatlas/shared`
- platform 的 `apps/server`、`apps/web` 仍依赖 platform 自身的 `packages/shared` 副本；迁移期间避免两边同时新增共享规则
- 迁移下一模块时先在高版本的 platform `main` 上重新确认增量，逐模块对齐基线
