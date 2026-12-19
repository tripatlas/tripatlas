# TODO

本文件只记录尚未开始或尚未完成的待办事项，不保留已完成记录；按工作方向组织，完成后直接移除。项目说明见 [README.md](README.md)，开发约束见 [AGENTS.md](AGENTS.md)。

## UI 架构收敛（P0）

目标：Web 与 Android 共用 `packages/ui` 一套 React UI、统一应用服务契约、能力档案与宿主端口；两端各自提供启动入口与适配器。

迁移期临时规则：

- 先契约后 UI：先统一共享领域契约与两端适配器，不在共享 UI 继续扩展专属 DTO 副本。
- 存量兼容包装只减不增；确需临时兼容须在本节登记删除条件，经注入适配器实现，不复制页面。
- 删除旧本地壳前保留可回退开关，完成设备验收后一次性移除旧壳与旧样式，不长期维护双份实现。

- [ ] 统一应用服务契约与领域类型
  - [ ] 在 `packages/core` 定义共享领域服务接口与视图模型（plans、members、itinerary、expenses、drafts、templates、ai、attachments、sync 等），作为共享 UI 唯一的数据契约。
  - [ ] 将 `OnlineServices` 拆分为共享领域端口与在线扩展端口（accounts/auth、collaboration、share、platformAi、mcp、admin 等）；在线扩展只在能力存在且宿主注入时可用。
  - [ ] Web HTTP 适配器（`apps/web/src/services/http/`）实现共享契约与在线扩展，移除 `as unknown as PlanForm` 等强转、旧 `PlanForm` 类型副本与重复 DTO。
  - [ ] 消除 UI 层业务规则副本：`packages/ui/src/online/lib/capabilities.ts` 的 `ROLES`/`LABELS`/`NOTES`/`SELF_SCOPED` 改为由 `packages/core/src/permissions` 派生；支付方式、金额换算/校验、均分与结算规则改用 `packages/core` 常量与纯函数，不再在本地页面硬编码。
  - [ ] 评估将 `expenseActuals`、`placeEditFields`、`taskPackage` 等纯函数与描述符下沉 core，UI 只保留展示逻辑。

- [ ] 共享 UI 支持双端与能力裁剪
  - [ ] 将在线应用根与路由泛化为共享应用根（可按能力注入本地无账号会话/本地 `AuthPort` 或在线认证端口）；支持 `CapabilityProfile` 驱动路由与导航裁剪，隐藏登录/注册、邀请协作、公开分享、平台管理、平台 AI 配额、MCP 等本地不可用入口。
  - [ ] `AppRouter` 改为路由级懒加载与代码拆分，在线专属页面不进入 Android 首屏 chunk。
  - [ ] 抽离浏览器/宿主假设：分享链接基址、路由历史与返回键、剪贴板、下载、确认对话框、地图适配器全部经端口或共享组件；Android 返回键适配到共享路由实例；替换本地 `window.confirm` 与两套剪贴板/下载实现。
  - [ ] 共享 UI 样式与主题自持：将 `apps/web/src/styles/global.css` 中在线壳样式与 `apps/mobile/src/styles.css` 中本地壳样式收拢至 `packages/ui`，由共享入口加载；`apps/web`、`apps/mobile` 只保留 reset、safe-area 与宿主差异。
  - [ ] 统一设计 token：以 `packages/core/src/styles` 的 `BASE_TOKENS` 为唯一来源派生语义 token，消除 `SHELL_TOKENS` 重复硬编码值；修复主题与 CSS 中硬编码颜色、未定义变量（如 `--radius-md`、`--ta-font-family`），清理 `global.css` 死规则（先审计动态拼接类名，再移除约 50 个未引用类）。
  - [ ] 响应式与触屏适配：按 768px 断点与 44px 触控目标检查计划列表/详情、行程渲染与地图、账单、团队、草稿评审、导入、同步冲突、设置、AI 抽屉与日期选择器；覆盖安全区、键盘遮挡、横竖屏。

- [ ] Android 宿主接入共享 UI
  - [ ] 在 `apps/mobile` 基于 `WorkspaceApp`、`packages/local-data` 与 `SyncPort` 实现共享领域契约适配器，保留本地 SQLite、安全存储、附件、备份恢复与同步触发；本地模式不要求登录或服务端地址。
  - [ ] 接入本地无账号会话/在线扩展端口（用户显式连接并绑定服务端后启用同步与在线能力）。
  - [ ] 地图适配器化：在线高德/腾讯适配器与本地 leaflet/离线降级统一走地图端口，移除 `TripMap.tsx` 硬编码 OSM 地址与宿主直连；无网络/无凭证降级不阻塞本地数据。
  - [ ] 更新 Android 构建门禁与预算：`apps/mobile/scripts/check-build.mjs` 移除对 `@tripatlas/ui/online`、MUI、Emotion、react-router 的禁用签名，改为检查共享 UI 正常打包、路由拆分后的首屏/单 chunk 及总 JS/CSS 预算；实测低端/中端 Android WebView 冷启动与滚动性能并记录。
  - [ ] 小范围页面（计划列表、只读行程、账单、草稿/冲突）先在 Android WebView 通过可回退开关验证，再逐步替换现有本地壳；随后移除 `packages/ui/src/local`、`AppRoot`/`WorkspaceApp` 本地导出与移动端旧样式，完成一次切换。

- [ ] 清理 Web 兼容包装与迁移中间态
  - [ ] 删除 `apps/web/src` 下约 67 个页面/组件/hooks/lib 兼容包装（生产未引用、仅测试使用）；删除 `useOptionalOnlineServices`、无参兼容 `SessionProvider`、`WebOnlineServices` 与 `data/types.ts` 中旧 `PlanForm`。
  - [ ] Web 测试改为共享 UI + 生产同路径装配或统一 test harness（注入 stub 服务），不再依赖包装页与可选服务回落。
  - [ ] 将纯测试数据（如 `apps/web/src/data/fixtures/reference-sample.json`）移入测试目录或明确测试专用。
  - [ ] 评估将注入式测试工具沉淀到共享 UI 测试包，供 Web 与 Android 复用。

- [ ] 架构门禁与验收
  - [ ] 更新 ESLint/架构检查：`packages/ui` 不 import `apps/*`，共享 UI 禁止直接调用 `window.confirm`、浏览器剪贴板/下载、`window.location.origin`、`window.history` 与浏览器存储；禁止新增平行页面壳/兼容包装；禁止非 token 文件新增硬编码色值；共享规则与权限映射必须引用 core。
  - [ ] 建立两端核心页面的视觉/截图基线（计划列表、行程、账单、导入、同步冲突），确保 Web 与 Android 使用同一 token 与组件实现。
  - [ ] Android 真机/模拟器验收：无账号首次启动、离线读写、冷启动、返回键、安全区、键盘、地图降级、剪贴板、升级迁移、备份恢复、显式绑定后的同步与冲突解决。
  - [ ] 切换完成后更新 README/AGENTS/docs，删除迁移期说明与旧门禁，确认仓库不存在第二套 UI 壳。

## 协作与分享

- [ ] 多人协作：账号成员邀请与绑定、角色变更、所有权转移、权限收回与本地清理，以及协作者离线使用与多设备同步。
- [ ] 分享与生命周期：公开分享链接、冻结版本、同步计划的删除、回收站、恢复与彻底删除的完整规则；跨设备同步的计划转为协作或共享计划。

## 账号与客户端

- [ ] 账号自助注销（当前由运营按运行手册处置）、服务端数据迁移与合并、跨实例数据导出导入。
- [ ] 多本地空间管理与同账号多空间策略；后台同步；PC 桌面客户端与 iOS 客户端。

## 平台与集成

- [ ] MCP 与平台 AI 对跨设备同步计划的正式写回。
- [ ] 平台管理与超级管理员操作审计接入计划数据。

## 数据与安全

- [ ] 端到端加密（当前服务端与备份可见明文）。
- [ ] 本地数据库加密。
- [ ] 存储与扩展能力：在线无停机回填与双写、多应用实例与共享限流、单条数据物理清除、回收站自动过期、附件断点续传与分块上传。

## 工程与运维

- [ ] 旧 `/api/sync` 路由退役：观察窗口结束后默认启用 `SYNC_LEGACY_API_RETIRED` 拦截并移除旧路由。
- [ ] `sync_mutations` 表退役：将草稿、账单、行程版本、分享链接的在线幂等调用迁移到新回执后删除该表。

## 暂不纳入当前方案

以下事项暂不纳入当前方案，后续根据产品规划与迭代需要重新评估：

- [ ] 不接入尚未纳入方案的客户端形态（iOS、PC 桌面等）、空间模式或协作场景，也不为其预留空壳；后续接入时复用同一套共享 UI 与端口设计。
- [ ] 本地模式不引入后台常驻同步、定时器或 Worker；同步仅在回前台、网络恢复与手动操作时触发。
