# TODO

本文件只记录尚未开始或尚未完成的待办事项，不保留已完成记录；按工作方向组织，完成后直接移除。项目说明见 [README.md](README.md)，开发约束见 [AGENTS.md](AGENTS.md)。

## 公开上线前审计待办

优先级：`P0` 上线阻断，`P1` 上线前应修，`P2` 重要加固，`P3` 清理与体验优化；完成后删除对应条目。

### 记账与费用规则

- [ ] `[P0]` 修复记账表单金额精度与分摊回填：`packages/ui/src/online/components/ExpenseForm.tsx` 不得先 `Math.round` 到整元再转分（改为字符串解析到分），编辑时从已有 `shares`/`participants` 回填排除成员、指定金额与比例，份额无效时阻止提交并提示；补 12.50/0.50/0.01 与“编辑后原样保存金额不变”测试。
- [ ] `[P0]` 多币种账单结算与人均统计统一口径：`packages/core/src/services/expenseService.ts`、`packages/core/src/split/index.ts`、`packages/ui/src/online/lib/expenseShares.ts` 中份额按原币、付款方按 `amount_cny`，非 CNY 账单无法平衡；统一按 CNY 换算份额并保证 `Σ份额===amount_cny`，补非 CNY 创建/结算/人均统计回归测试。
- [ ] `[P2]` 汇率换算改为十进制/整数缩放避免浮点舍入误差（`100*1.005` 应为 101）：`packages/core/src/expenses/rules.ts`，补舍入边界测试。
- [ ] `[P2]` 账单更新支持清空可空字段（`unit_price`/`quantity`/`related_expense_id`/`budget_item_id`/`node_key`/`fx_rate`），切回 CNY 强制清除旧 `fx_rate`：`packages/core/src/services/expenseService.ts`，补测试。
- [ ] `[P2]` 分摊校验：比例逐项为正且有限、`participants` 与 `shares`/`ratios` 键一致或拒绝多余键、创建与更新共用净化逻辑：`packages/core/src/money/index.ts`、`packages/core/src/split/index.ts`、`packages/core/src/expenses/rules.ts`、`expenseService.ts`。
- [ ] `[P2]` 行程外账单 `phase_id` 统一为空并两端共用投影：`packages/core/src/phase/index.ts`、`expenseService.ts`、`packages/ui/src/online/lib/expenseShares.ts`，补 out_of_trip 测试。
- [ ] `[P2]` 账单删除/恢复同步更新计划 `revision`/`updated_at` 或明确事务语义并测试：`packages/core/src/services/expenseService.ts`。

### 同步与本地数据

- [ ] `[P0]` 操作被隔离后本地写入不再永久失败：隔离后归零序号并轮换 `replicaId`（绑定空间与共享副本分别更新），或按计划维护独立副本：`packages/local-data/src/boundSyncState.ts`、`boundCommands.ts`、`sharedSync.ts`、`packages/sync/src/merge.ts`；补“隔离后继续写入成功”测试。
- [ ] `[P0]` 共享计划同步仅对成员被移除/计划清除类错误清理本地副本，`DEVICE_REVOKED`/`ACCOUNT_BANNED` 等其余 403 走失败分类并保留本地数据：`packages/local-data/src/sharedSync.ts`。
- [ ] `[P0]` 绑定确认前重新导出本地寄存器并比对 `manifestHash`，不一致返回 `PREVIEW_STALE`（或预览期阻止写入），避免预览后的本地修改被快照静默覆盖：`packages/local-data/src/syncPort.ts`。
- [ ] `[P2]` 冲突 `resolvable` 基于完整 `projectPlan` 投影判定，`resolveConflict` 本地先做授权校验，覆盖 lifecycle/附件冲突：`packages/local-data/src/syncPort.ts`、`sharedSync.ts`、`packages/core/src/sync/registerAuthorization.ts`。
- [ ] `[P2]` 快照水合后 Lamport 单调性校验修复（纳入 `maxLamport` 或按未知历史处理）：`packages/sync/src/merge.ts`、`packages/local-data/src/snapshotBootstrap.ts`。
- [ ] `[P2]` 快照摘要/候选 `valueHash` 校验落地，否则移除不可达的 `SNAPSHOT_HASH_MISMATCH` 错误码与分支：`apps/server`、`packages/local-data/src/snapshotBootstrap.ts`、`packages/sync/src/syncErrors.ts`。
- [ ] `[P2]` 维护闸门修复 TOCTOU、独占回调重入死锁与多实例不互斥：`packages/local-data/src/maintenance.ts`，补并发测试。
- [ ] `[P2]` 附件 GC 与新增互斥并在数据库提交后删除文件（事务内只收集待删列表）：`packages/local-data/src/attachmentGc.ts`、`packages/core/src/services/attachmentService.ts`。
- [ ] `[P2]` 本地 `migrate` 遇高于当前代码版本的 `user_version` 拒绝并抛中文错误：`packages/local-data/src/migrations.ts`、`apps/mobile/src/services.ts`。
- [ ] `[P2]` 本地寄存器导出保留 `kind`/`derivedFromVersionId`：`packages/local-data/src/localRegisterExport.ts`、`projectionMaterializer.ts`、`packages/sync/src/registers.ts`。
- [ ] `[P2]` 物化 `version_no` 改为跨端确定性规则或服务端下发编号：`packages/local-data/src/projectionMaterializer.ts`。
- [ ] `[P2]` 失败策略拆分快照修复/刷新预览/冲突修复动作，仅 `PREVIEW_STALE` 要求重绑，并同步文案与测试：`packages/core/src/sync/failurePolicy.ts`、`errorCopy.ts` 及测试。
- [ ] `[P2]` 清空/恢复数据时清理 SecretStore 同步凭证并尽力撤销服务端设备：`packages/core/src/services/workspaceAdminServices.ts`、`packages/local-data/src/syncPort.ts`。
- [ ] `[P2]` `@tripatlas/core/live` 移除对 `globalThis.localStorage` 的直接访问，改为强制注入存储端口：`packages/core/src/live/index.ts`。
- [ ] `[P2]` 自有绑定同步对损坏发件箱信封隔离并继续推送其余操作；读模型在合并基线损坏时不静默回退空基线：`packages/local-data/src/syncCoordinator.ts`、`boundCommands.ts`。
- [ ] `[P2]` 备份导出/恢复对 `deleted_at` 空串判定统一归一为 NULL：`packages/local-data/src/workspaceStore.ts`。
- [ ] `[P3]` 私有草稿 LWW 改用服务端序号/时间，保留 `Retry-After`/`retryAfterMs` 给调度：`packages/sync/src/privateDrafts.ts`、`packages/local-data/src/privateDraftSync.ts`、`sharedSync.ts`。
- [ ] `[P3]` 核对 `planSyncMatrix.mcpPlatformAiFormalWrite` 是否需 `requiresBaseline` 并修正或注释例外：`packages/core/src/sync/planSyncMatrix.ts`。
- [ ] `[P3]` AI 协议/供应商层移除按主机名写的特例（`opencode.ai`、`openrouter.ai`），收敛到目录/配置元数据：`packages/core/src/services/aiProtocol.ts`、`aiProvider.ts`。
- [ ] `[P3]` 补关键测试：角色完整能力表与 self 作用域、隔离后继续写入、跨快照 Lamport、真实分享 DTO 隔离断言：`packages/core/test/permissions.test.ts` 等。

### 服务端安全与权限

- [ ] `[P0]` 已绑定计划写守卫路径归一化：匹配前折叠空段/尾斜杠、静态段大小写不敏感、保留计划/草稿 ID 原始大小写与解码，阻断 `/API/plans/:id/...`、`/api/drafts/:id/ADOPT/` 等绕过；补大小写/尾斜杠回归测试：`apps/server/src/middleware/boundPlanGuard.ts`、`apps/server/test/bound-plan-guard.test.ts`。
- [ ] `[P0]` 复用已保存 AI Key 时强制使用已保存的 `protocol/base_url/model`，改端点必须重新输入 Key；补“config_id + 改 base_url 被拒”测试：`apps/server/src/modules/ai/settingsService.ts`、`settingsRoutes.ts`。
- [ ] `[P0]` 统一票据与同步附件 blob 清理/GC 引用判断，避免误删仍被引用的共享 blob；回收站过期/彻底清除后同步回收孤儿 blob：`apps/server/src/modules/receipts/service.ts`、`modules/syncLibrary/purgeService.ts`、`modules/syncLibrary/commandRoutes.ts`、`lib/blob/store.ts`。
- [ ] `[P0]` 全局内容寻址 blob 增加归属/本库上传登记校验，不存在时统一错误消除存在性探测，补跨账号引用测试：`apps/server/src/modules/syncLibrary/commandRoutes.ts`、`sharedSync.ts`、`syncApi.ts`、`bindingStaging.ts`。
- [ ] `[P1]` 认证/重置路由限流、重置先校验令牌再哈希、scrypt 等待队列设上限快速失败：`apps/server/src/modules/auth/routes.ts`、`auth/service.ts`、`modules/admin/routes.ts`、`admin/service.ts`、`lib/crypto.ts`。
- [ ] `[P1]` 分享密码尝试/锁定改条件更新原子预占与单飞，避免并发绕过与恶意锁链接：`apps/server/src/modules/share/service.ts`、`share/repository.ts`。
- [ ] `[P1]` 分享缓存增加容量/清扫，`share:view:*` 独立并在撤销时清理：`apps/server/src/lib/cache.ts`、`app.ts`、`modules/share/service.ts`。
- [ ] `[P1]` participant 仅能操作自己付款的账单票据且不能修改 `payer_id`：`apps/server/src/modules/receipts/service.ts`、`receipts/routes.ts`、`modules/expenses/service.ts`，补越权测试。
- [ ] `[P1]` 命令层成员 update/remove/unlink 与冲突解决复用共享角色层级授权，禁止操作同级或更高角色：`apps/server/src/modules/syncLibrary/commandRoutes.ts`、`commandRunner.ts`、`packages/core/src/sync/registerAuthorization.ts`。
- [ ] `[P1]` 生产 HTTPS 守卫路径归一化并覆盖全部 `/api`（含 MCP/计划/管理），评估收紧 MCP 通配 CORS：`apps/server/src/app.ts`、`modules/ai/mcp.ts`。
- [ ] `[P1]` 注册接口防邮箱枚举、加 IP/设备限流，默认要求邮箱验证或收紧默认注册策略：`apps/server/src/modules/auth/service.ts`、`routes.ts`、`modules/access/registrationPolicy.ts`。
- [ ] `[P1]` 登录锁定增加 IP/全局维度与已存在账号退避，避免按邮箱锁号 DoS：`apps/server/src/modules/auth/service.ts`。
- [ ] `[P1]` 已绑定计划临时草稿/AI 生成不再直写 `plans.origin_coords_json`/递增 revision（坐标走 `plan.update` 命令），并修复未绑定路径 `search_text` 同步：`apps/server/src/modules/drafts/service.ts`、`modules/geo/tripGeometry.ts`、`modules/plans/repository.ts`。
- [ ] `[P1]` 导入/清空/恢复服务注入 `operatorBinding` 并按能力/owner 校验写删权限：`packages/core/src/services/workspaceAdminServices.ts`。
- [ ] `[P2]` 备份目录/文件显式 0700/0600、`umask 077`、`pg_dump` 口令经环境变量传递：`apps/server/src/backup/backup.ts`、`docker/backup.sh`。
- [ ] `[P2]` 公开分享 API 补 `Cache-Control: no-store`/`Pragma`/`Vary: X-Share-Password`，HTTPS 下查看凭证 Cookie 加 `Secure`：`apps/server/src/modules/share/routes.ts`、`share/service.ts`。
- [ ] `[P2]` 共享计划快照裁剪 owner 计划库级元数据（`purgedPlanIds`、知识前沿等），仅返回目标计划所需内容：`apps/server/src/modules/syncLibrary/sharedSync.ts`、`packages/sync/src/merge.ts`。
- [ ] `[P2]` MCP 令牌解析过滤已注销用户并恢复到期临时封禁：`apps/server/src/modules/ai/mcpConfig.ts`。
- [ ] `[P2]` 超管白名单来源区分并回收移出项（保留最后超管保护）；默认管理员明确一次性引导语义或启动告警，口令下限提高：`apps/server/src/modules/admin/service.ts`、`modules/auth/seedAdmin.ts`、`src/config.ts`、`index.ts`。
- [ ] `[P2]` 管理端搜索 LIKE 转义 `%`/`_`/`\` 并加 `ESCAPE`：`apps/server/src/modules/admin/repository.ts`。
- [ ] `[P2]` 同步附件上传增加魔数/内容类型校验，不仅信任客户端声明：`apps/server/src/modules/syncLibrary/syncApi.ts`、`sharedSync.ts`、`commandRoutes.ts`。
- [ ] `[P2]` 模型目录在线刷新限制协议/禁止或手动处理重定向并限制响应大小：`apps/server/src/modules/ai/catalogService.ts`。
- [ ] `[P3]` 清理未引用导出与死代码（含 `issueShareToken`、`adminMask`、`saveReceipt` 等），统一环境变量别名并提高 `DEFAULT_PASSWORD` 最低长度：`apps/server/src/modules/admin/service.ts`、`share/service.ts`、`access/mailConfig.ts`、`receipts/service.ts`、`config.ts`。

### 共享 UI 与 Web

- [ ] `[P0]` 冲突离开弹窗“保留我的修改”仅在保存成功且无冲突/无脏数据后放行导航，失败或二次冲突关闭弹窗保留错误并阻止离开：`packages/ui/src/online/pages/PlanDetailPage.tsx`、`packages/ui/src/online/hooks/useItineraryEditing.ts`，补测试。
- [ ] `[P0]` 导入页区分生效版本加载中/成功/失败三态，未确认无生效版本前禁用确认导入，失败可重试不回退为“无行程”：`packages/ui/src/online/pages/ImportPage.tsx`，补慢返回/失败测试。
- [ ] `[P1]` 为懒加载路由与覆盖层补 ErrorBoundary/`errorElement` 及重试入口，命令式 `import()` 补 `.catch`：`packages/ui/src/online/AppRouter.tsx`、`PlanListPage.tsx`、`PlanDetailPage.tsx`、`PlanProfilePage.tsx` 等。
- [ ] `[P1]` “丢弃旧草稿并创建”先读取并校验当前行程/新草稿内容再丢弃旧草稿，失败不丢旧草稿：`packages/ui/src/online/pages/DraftsTab.tsx`。
- [ ] `[P1]` 账单保存增加提交中防重入（`ExpenseTab` 状态传入 `ExpenseForm.busy`，`handleSubmit` 同步检查），避免双击/重复回车重复写入：`packages/ui/src/online/pages/ExpenseTab.tsx`、`components/ExpenseForm.tsx`。
- [ ] `[P2]` 团队页邀请/创建分享的进行中与错误提示移入各自弹窗，提交期间禁用按钮避免重复创建链接：`packages/ui/src/online/pages/TeamTab.tsx`。
- [ ] `[P2]` 票据预览增加请求序号/`AbortController`，关闭/卸载取消并回收 object URL，仅最新响应生效：`packages/ui/src/online/components/ReceiptDialog.tsx`。
- [ ] `[P2]` 全屏地图浮层实现焦点进入/圈定/归还与背景 `inert`，失活/路由切换关闭并清理 `__taMapOverlay` 历史状态：`components/TripMapOverlay.tsx`、`TripSurface.tsx`、`pages/ItineraryTab.tsx`。
- [ ] `[P2]` 统一手工坐标弹层与地图浮层的 Esc/返回处理，一次 Esc 只关闭最上层：`components/coords/CoordinatePickerDialog.tsx`、`TripMapOverlay.tsx`、`DraftGeometryMapPicker.tsx`。
- [ ] `[P2]` “和 AI 改”任务状态提升到工作区级/可恢复，关闭抽屉不自动跳转草稿页，提供常驻提示与“查看草稿”：`components/AiDrawer.tsx`、`pages/PlanDetailPage.tsx`。
- [ ] `[P2]` 预取成员后 `usePermissions` 仍安排一次后台刷新并更新角色/就绪态，避免旧权限长期展示：`packages/ui/src/online/hooks/usePermissions.ts`、`lib/prefetchWorkspace.ts`。
- [ ] `[P2]` 共享 UI 移除直接 `window online/focus/pageshow`、`navigator.vibrate` 与全局自定义事件通信，改走 `PlatformAdapter`/共享 store/端口：`useTripShell.ts`、`useLiveRecord.ts`、`useRefreshOnFocus.ts`、`inlineEdit.ts` 等。
- [ ] `[P2]` Web 会话恢复识别封禁类 403，清理本地会话并展示封禁说明/切换账号入口：`apps/web/src/services/http/session.ts`、`packages/ui/src/online/LoginPage.tsx`。
- [ ] `[P2]` 上传/下载请求纳入统一 `AbortController` 并在登出/401/身份切换时中止：`apps/web/src/services/http/client.ts`、`session.ts`。
- [ ] `[P2]` 带路径前缀的 API 基地址不再截断为 origin，分享/邀请/打开 App 链接使用正确公共基地址并更新测试：`apps/web/src/host.ts`、`clientDownload.ts` 及测试。
- [ ] `[P2]` 新建计划页提交增加 `busy` 防重入与输入法 `isComposing` 判断：`packages/ui/src/online/PlanFormPage.tsx`。
- [ ] `[P3]` 管理页“解除封禁”增加 `busy`、失败提示与可重试：`packages/ui/src/online/pages/AdminPage.tsx`。
- [ ] `[P3]` 交通详情字段 Esc 不再冒泡关闭整个抽屉：`packages/ui/src/online/components/SegmentDetailPanel.tsx`。
- [ ] `[P3]` 草稿工作台卸载清理不再 fire-and-forget，所有退出路径先 `flush()` 失败阻断或走可重试交接：`packages/ui/src/online/pages/DraftWorkspacePage.tsx`。
- [ ] `[P3]` 行程分区透传 `active` 并在切回显示时重新校验：`packages/ui/src/online/pages/PlanWorkspaceSections.tsx`、`PlanDetailPage.tsx`。
- [ ] `[P3]` 清理无计划上下文的 `/import` 路由或重定向到带计划上下文入口：`packages/ui/src/online/AppRouter.tsx`、`ImportPage.tsx`。
- [ ] `[P3]` 模板页返回改用统一 `navigation.ts` helper：`packages/ui/src/online/pages/TemplatePage.tsx`。
- [ ] `[P3]` 分享隔离测试改用真实公开端点/生产 DTO 构造器与渲染 DOM 行为断言，替换本地自造 DTO 对比与源码字面量断言：`apps/web/test/share-isolation.test.tsx`、`domain/share-isolation-audit.test.ts`、`render-runtime-verification.test.tsx`。
- [ ] `[P3]` 清理过期 mock、未用导出与被丢弃的 `reset_token`（若保留管理员重置密码 UI 须一次性展示并纳入端口返回）：`apps/web/test/render-runtime-verification.test.tsx`、`apps/web/src/services/http/admin.ts`、`onlineApi.ts`、`packages/ui/src/online/lib/workspaceContext.ts`。
- [ ] `[P3]` 拆分超大页面/全局样式并压缩 `fakeServer` 与服务端重复规则：`onlineApi.ts`、`global.css`、`inlineEdit.ts`、`PlanDetailPage.tsx`、`DraftWorkspacePage.tsx`、`AiDrawer.tsx`、`TeamTab.tsx`、`fakeServer.ts` 等。
- [ ] `[P3]` 一次性返回意图消费后删除 store 条目，避免长期会话累积：`packages/ui/src/online/pages/PlanDetailPage.tsx`、`lib/navigation.ts`、`lib/planUiStore.ts`。
- [ ] `[P3]` 恢复备份在选定文件并预检后增加二次确认，失败保证原数据不变：`packages/ui/src/online/pages/SettingsPage.tsx`。

### 渲染器、分享与导出

- [ ] `[P0]` `guide_url` 在行程校验、公开 DTO、核心渲染器、运行时与 Web/移动端地点卡片统一只允许 `http:`/`https:`，非法 scheme 丢弃；补 `javascript:` 被剔除与渲染测试：`packages/core/src/trip/validate.ts`、`validation/validate.ts`、`renderer/content.ts`、`runtimeProgram.ts`、`apps/server/src/modules/share/publicDto.ts`、`packages/ui/src/online/components/MapView.tsx`。
- [ ] `[P2]` 样式令牌值做 CSS 白名单/转义与长度限制，防止闭合 `<style>` 注入：`packages/core/src/styles/tokens.ts`、`renderer/index.ts`、`skeleton.ts`。

### 移动端与原生

- [ ] `[P1]` Android 更新插件网络 I/O 移出 Capacitor 插件线程到有界 ExecutorService，支持取消且同时仅一个下载任务：`apps/mobile/android/app/src/main/java/.../TriAtlasUpdaterPlugin.java`。
- [ ] `[P1]` Android AI 直连插件对齐 SyncHttp 约束：禁跳转/逐跳同源、流式大小上限、过滤 Host/Content-Length/Connection、线程池限并发、http 仅显式 loopback 开关：`TriAtlasHttpPlugin.java`。
- [ ] `[P2]` 冒烟脚本所有 `pm clear`/写入/安装入口统一校验模拟器（`ro.kernel.qemu`），真机需显式 `--allow-real-device`：`apps/mobile/scripts/device-smoke.mjs`、`layout-smoke.mjs`、`sync-https-smoke.mjs`。
- [ ] `[P2]` 更新插件安装前复核缓存 APK 的 SHA-256 与预期一致：`TriAtlasUpdaterPlugin.java`。
- [ ] `[P2]` 收敛 FileProvider `file_paths.xml` 到 exports/updates 子目录：`apps/mobile/android/app/src/main/res/xml/file_paths.xml`。
- [ ] `[P2]` 修正 SQLCipher 文案或真正接入 SQLCipher + AndroidKeyStore：`apps/mobile/src/adapters/communityDriver.ts`、`services.ts`、`TriAtlasSqlitePlugin.java`。
- [ ] `[P2]` `tripatlas://` 绑定确认页完整展示服务器 scheme+host（必要时指纹），长期迁移 HTTPS App Links：`apps/mobile/src/appHandoff.ts`、`AndroidManifest.xml`。
- [ ] `[P2]` SQLite 回退插件补齐无参写入 `changes` 与 REPLACE `lastInsertRowid` 契约：`TriAtlasSqlitePlugin.java`。
- [ ] `[P2]` 固定 Gradle wrapper 分发 SHA-256：`apps/mobile/android/gradle/wrapper/gradle-wrapper.properties`。
- [ ] `[P2]` 移动端诊断契约测试资源泄漏（finally 关闭句柄并清理备份库）：`apps/mobile/src/services.ts`。
- [ ] `[P2]` `check-release-secrets` 覆盖所有 `VITE_*` 敏感键名与 APK/AAB 内 `resources.arsc`/`classes*.dex` 等条目：`apps/mobile/scripts/check-release-secrets.mjs`。
- [ ] `[P3]` iOS 骨架对齐 Android 契约（SyncHttp 白名单/上限/过滤、SQLite 备份排除与 BLOB 约定）：`apps/ios/App/Plugins/*.swift`。
- [ ] `[P3]` 桌面 Tauri 骨架收紧 CSP、限制保存大小并走系统对话框：`apps/desktop/src-tauri/tauri.conf.json`、`src/main.rs`、`capabilities/default.json`。

### 发布、部署与 CI

- [ ] `[P1]` Release Please 回退 `GITHUB_TOKEN` 不会触发 release 流程：无 PAT 时直接失败提示，或改 GitHub App token / `workflow_run` 显式触发；文档同步：`.github/workflows/release-please.yml`、`release.yml`、`README.md`。
- [ ] `[P1]` Android 发布 job 绑定 `environment: release`，非 dry-run 校验证书 SHA-256 指纹与 versionName/versionCode：`.github/workflows/release.yml`。
- [ ] `[P1]` 所有 workflow Actions 固定 40 位 SHA 并接入 Dependabot/Renovate：`.github/workflows/*.yml`。
- [ ] `[P1]` 修正 `.env.example` 关于“无需 `.env` 可默认启动”与地图凭证强校验的矛盾，明确 `.env` 放置位置（根/`apps/server/.env`/各端 `.env.local`）：`.env.example`、`README.md`。
- [ ] `[P1]` Compose 补传 `AI_CATALOG_*`、`BACKUP_RETENTION_DAYS` 等环境变量；PostgreSQL profile 连接串支持显式 `DATABASE_URL` 或拆分 `PG*`/URL 编码，避免特殊字符口令失败：`docker-compose.yml`。
- [ ] `[P2]` 视觉回归 Docker 固定镜像 digest、`--user/--init/--cap-drop`、超时与信号清理：`tools/visual/docker.mjs`、`run.mjs`。
- [ ] `[P2]` 发布 `image` job 绑定 `environment: release`，并消除 release.yml 与 Release Please 抢建 Release 的竞态：`.github/workflows/release.yml`。
- [ ] `[P2]` entrypoint 等待/迁移阶段转发信号，`stop_grace_period` 大于 `SHUTDOWN_GRACE_MS`：`docker/entrypoint.sh`、`docker-compose.yml`。
- [ ] `[P2]` 固定基础镜像 digest、runtime 补 `postgresql-client`（或文档说明），compose 增加 `no-new-privileges`/能力收敛：`Dockerfile`、`docker-compose.yml`。
- [ ] `[P2]` `.dockerignore` 补 keystore/JKS/P12/keystore.properties/`apps/ios`/`tools`/`apps/mobile/android`/`*.crt`：`.dockerignore`。
- [ ] `[P2]` `versionCode` 编码考虑预发布号，保证 `v0.4.0-beta.1` 与 `v0.4.0` 可区分且可升级：`scripts/release/version.mjs`。
- [ ] `[P2]` `check-hygiene` 扩展扫描扩展名（`.sh/.sql/.swift/.kt/.toml/.rs/.pem/.crt` 等）并拒绝被跟踪的 keystore/JKS/P12/keystore.properties/私钥（fixtures 白名单）；`.gitignore` 补 `.env.*`（保留 `!.env.example`）：`scripts/check-hygiene.mjs`、`.gitignore`。
- [ ] `[P2]` 服务端补安全响应头（CSP/`frame-ancestors`/`Referrer-Policy`/nosniff，HTTPS 下 HSTS），评估现有内联脚本/样式与地图 SDK 兼容：`apps/server/src/app.ts`、`modules/share/prerender.ts`。
- [ ] `[P3]` 发布文档补 GHCR 镜像坐标、标签规则、`release` environment 与 Compose 使用发布镜像方式：`README.md`。

### 文档与仓库合规

- [ ] `[P2]` 修正文档错误：`docs/sync-design.md` 中 `receipts` 列名 `byte_size`→`size_bytes`、blob HTTPS fail-closed 描述、共享快照/DTO 说明；补升级/回退与 SQLite↔PostgreSQL 不原地切换及导入导出说明：`docs/sync-design.md`、`docs/sync-deployment.md`、`README.md`。
- [ ] `[P2]` 修正默认管理员与备份保留文档：`.env.example`/README 说明 DEFAULT_ADMIN/PASSWORD 为 env 唯一真相源且重启覆盖改密、口令 ≥12；`BACKUP_RETENTION_DAYS` 与 Compose 透传、容器内备份示例：`.env.example`、`README.md`、`docker-compose.yml`。
- [ ] `[P2]` README 环境变量表补齐 `DEFAULT_ADMIN_PASSWORD`、`REQUIRE_EXPLICIT_SECRETS`、`SUPERADMIN_EMAILS` 与别名说明、JWT/SECRET 自动生成语义：`README.md`。
- [ ] `[P2]` 新增公开仓库合规文件：`SECURITY.md`（漏洞披露）、`CONTRIBUTING.md`、`NOTICE`/THIRD-PARTY（adcode CC BY 4.0、models.dev 快照、第三方服务）、README License 小节；根 `package.json` 补 `license`/`repository`/`packageManager`。
- [ ] `[P2]` 补充预发布政策说明（1.0.0 前、`bump-minor-pre-major`、`@deprecated` 兼容规则、待发布 PR 确认流程）：`README.md`。
- [ ] `[P2]` 文档细节：`LOG_FORMAT` 默认 JSON、`.env.example` 补 `REQUIRE_EXPLICIT_SECRETS`/`PG_*`/`BACKUP_RETENTION_DAYS`、`apps/mobile/.env.example` 补 `VITE_SYNC_ALLOW_INSECURE_LOCALHOST`、CORS 文档指向修正：`docs/sync-operations.md`、`docs/sync-design.md`、`.env.example`、`apps/mobile/.env.example`。
- [ ] `[P3]` 统一产品名为 TripAtlas、删除旧实现对比措辞、移除不存在的 README/迁移文件名引用与 `003_schema_extensions.sql` 旧注释、修正 `VITE_OPENROUTER_KEY` 内联说明：`docs/*.md`、`AGENTS.md`、`README.md`、`apps/web/vite.config.ts`、`.dockerignore`、`003_schema_extensions.sql`。
- [ ] `[P3]` 评估迁移压缩：合并 `003_schema_extensions.sql`/`004_expense_sync_conflict.sql` 入 `001_init.sql` 并将 `pg_trgm` 放入 `001_init.pg.sql`，同步处理 `LEGACY_MERGED_MIGRATIONS`/checksum 兼容、测试与文档（确认无存量生产库或提供重置策略后再执行）。

## 暂不纳入当前方案

以下事项暂不纳入当前方案，后续根据产品规划与迭代需要重新评估：

- [ ] 端到端加密。
- [ ] 本地数据库加密。
- [ ] 在线无停机回填与双写。
- [ ] 多应用实例与共享限流。
- [ ] 附件断点续传与分块上传（保持 5 MiB 单请求上限）。
- [ ] 多人实时协作：服务端事件推送（SSE/WebSocket 等）驱动的近实时协作；当前采用前台定时同步与本地变更去抖同步。
- [ ] PC 桌面端（Windows / macOS / Linux）：以 Android 为功能基线，暂不纳入当前方案。当前 `apps/desktop` 仅为 Tauri 2 在线 Web 壳，后续按以下任务重构：
  - [ ] 删除现有 Tauri 在线 Web 壳旧代码：移除 `apps/desktop/src-tauri`、`host.js`、Tauri 配置与构建脚本、相关静态测试、依赖引用及文档中的 Tauri 桌面壳说明。
  - [ ] 技术选型改为 Electron + TypeScript 共享本地客户端运行时：主进程承载本地 SQLite、文件、安全存储与同步 HTTP，渲染进程复用共享 UI 与共享本地客户端服务层；不要求用户安装 Node，不启动本地 HTTP 服务，不复制业务规则。
  - [ ] 抽取平台无关的本地客户端运行时：将 `apps/mobile/src` 中共享的服务装配、SyncPort、在线扩展与同步触发等下沉为共享模块，Android/iOS 保持复用，桌面仅提供宿主适配器。
  - [ ] Electron 宿主适配层：基于 `packages/local-data` SQLite 驱动的本地数据库、事务、迁移与备份恢复；系统安全存储（OS 凭据库/`safeStorage`）；附件与文件选择/保存/分享；剪贴板；网络状态与前后台/回前台触发；原生同步 HTTP 通道（严格 TLS、禁止跨源重定向、大小/超时/取消限制与鉴权头保护）。
  - [ ] 共享 UI 桌面适配与验收：窗口缩放、键盘/快捷键、菜单、桌面布局、地图与离线降级行为与共享 UI 一致。
  - [ ] Electron 安全基线：启用 `contextIsolation` 与 `sandbox`、关闭 `nodeIntegration`、仅暴露最小 preload IPC 白名单并校验参数、严格 CSP、禁止加载远端页面与不安全权限；自动更新必须校验签名。
  - [ ] 打包与发布：Electron 打包配置（Windows NSIS、macOS DMG、Linux AppImage/deb）、代码签名/notarization、自动更新源与校验；完成跨平台 CI 构建与端到端测试后再接入正式发布流程。
  - [ ] 测试与对标：逐项验证本地空间与 SQLite 迁移、离线编辑与同步、冲突解决、附件、备份恢复、导入导出、地图/AI 与多端收敛；补 Electron 端到端测试及三平台冒烟。
- [ ] iOS 客户端：以 Android 为功能基线，暂不纳入当前方案。当前 `apps/ios` 已有宿主插件与静态测试，后续按以下任务补齐：
  - [ ] 补齐 iOS 原生插件集成：显式链接 Capacitor App/Network 或通过端口自研实现，移除共享层对 Android `backButton` 的假设。
  - [ ] 明确 SQLite 驱动策略：iOS 默认使用原生 `TriAtlasSqlite`（或正式接入社区插件），取消“社区插件失败后回退”的异常驱动路径，并在 iOS 上运行驱动契约测试。
  - [ ] 建立真实 iOS 构建门禁：macOS/Xcode 编译、模拟器测试、Swift 插件测试与共享 JS 集成测试，替换纯源码字符串断言。
  - [ ] 真机冒烟：本地空间、SQLite 迁移与备份恢复、Keychain、附件/文件选择与保存分享、同步 HTTPS（TLS/重定向/取消/超时）、前后台与网络恢复触发、安全区/键盘/深链。
  - [ ] 完成签名、TestFlight/App Store 分发资料与审核配置。
  - [ ] 恢复独立 iOS CI 与发布流程前，先通过上述对标验收。
