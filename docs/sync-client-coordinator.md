# 客户端同步协调器与 SyncPort 实现说明

本文描述账号计划库同步在客户端侧（`@tripatlas/core` 端口与 `@tripatlas/local-data` 实现）的当前结构、线级契约与生命周期语义。设计约束、术语与不变量以 [sync-design.md](sync-design.md) 为准，未完成事项以 [TODO.md](../TODO.md) 为准。

## 1. 分层与文件职责

- `packages/core/src/ports/syncTransport.ts`：`SyncTransport` 网络端口、请求/响应与二进制上传体、`SyncTransportError`。实现只返回 HTTP 状态与响应体；只有传输级失败（断网、超时、TLS 等）抛 `SyncTransportError`。
- `packages/core/src/ports/syncCredentials.ts`：`SyncCredentialStore` 与设备凭证/会话记录，按 `instanceId × accountId` 命名空间隔离。
- `packages/core/src/ports/syncPort.ts`：UI 唯一依赖的 `SyncPort` 接口与视图模型（连接、状态、绑定预览/结果、设备、冲突解决、解绑、变更事件）。
- `packages/core/src/sync/endpoints.ts`：同步端点路径与默认超时/响应/批量上限。
- `packages/core/src/sync/failurePolicy.ts`、`backoff.ts`：错误分类与退避计算（纯函数）。
- `packages/core/src/sync/errorCopy.ts`、`userCopy.ts`、`conflictViewModel.ts`：错误码文案、确认/提示文案与冲突视图模型。
- `packages/local-data/src/boundSyncState.ts`：绑定读取、合并基线读写、待发覆盖层、冲突重算、发件箱查询、副本序号与 ack 落地共享核。
- `packages/local-data/src/remoteApply.ts`：一页远端操作单事务落地、`preApplyDedupe`、空页游标推进辅助。
- `packages/local-data/src/snapshotBootstrap.ts`：快照包装层校验、水合 `MergeState`、purge 作用域清理、本地领先判定与快照引导。
- `packages/local-data/src/syncCoordinator.ts`：push/pull 编排、协议协商、错误/退避状态机、维护闸门与代次守卫。
- `packages/local-data/src/localRegisterExport.ts`：业务表到规范寄存器集合的导出与 `manifest_hash` 计算。
- `packages/local-data/src/syncPort.ts`：登录/设备凭证、绑定会话、fork 修复、设备与冲突视图、解绑/移除本机副本、事件订阅。
- `packages/local-data/src/syncErrors.ts`：协调器结构性错误与服务端错误响应解析（读取 `{error:{code,details}}`，缺失时回退顶层 `{code}` 与 `details`）。

`packages/core` 相关文件不依赖 Node、DOM、React、MUI 或 `@tripatlas/sync`；`@tripatlas/local-data` 通过驱动端口访问 SQLite，不直接依赖网络实现。

## 2. 传输与协议契约

### 2.1 端点与鉴权模式

| 用途 | 端点 | 鉴权模式 |
| --- | --- | --- |
| 协议协商 | `GET /api/sync/v1/protocol` | `none` |
| 推送 | `POST /api/sync/v1/push` | `device` |
| 拉取 | `GET /api/sync/v1/pull?since=&limit=` | `device` |
| 快照 | `GET /api/sync/v1/snapshot` | `device` |
| 冲突列表（诊断） | `GET /api/sync/v1/conflicts` | `device` |
| 绑定会话 | `POST /api/sync/v1/bind/{begin,preview,confirm,cancel}` | `device` |
| 暂存 blob | `POST /api/sync/v1/bind/:bindingSessionId/blobs` | `device` + `x-preview-token` / `x-blob-sha256` / `x-blob-mime` |
| blob 上传/下载 | `POST /api/sync/v1/blobs`、`GET /api/sync/v1/blobs/:sha256` | `device` |
| 登录与设备管理 | `/api/auth/login`、`/api/auth/device-credentials`、`/api/me/device-credentials` | `session`（会话令牌经 `Authorization: Bearer`） |

`SyncTransportRequest.auth` 标明以上模式；Web 会话与设备凭证的解析/附加由端侧 `SyncTransport` 与凭证存储适配器负责。`GET /protocol` 同时携带 `protocol_version`、`merge_rules_version`、`client_version` 查询参数，并在客户端再次校验响应中的 `protocolVersion`、`mergeRulesVersion` 与 `minClientVersion`。

### 2.2 服务端错误响应解析

服务端错误体为 `{ error: { code, message, details } }`；客户端优先读取 `error.code`、`error.details` 与 `error.details.reason`，字段缺失时回退顶层 `{ code }`、`details` 与 `reason`：

- 错误码取 `error.code`，原因取 `error.details.reason`，计划范围取 `error.details.plan_id`；
- `Retry-After` 提示优先取 `error.details.retry_after_ms`，其次取顶层 `retry_after_ms`，最后读取响应头 `Retry-After` 秒数；
- `409 CONFLICT` 且 `reason='library_not_bound'` 按 `LIBRARY_PURGED` 处理：只清本库同步元数据，业务数据保留。

## 3. 失败分类与退避

`classifySyncFailure({ status, code, network, aborted, retryAfterMs })` 返回：

- `401` / `SESSION_EXPIRED` / `403 DEVICE_REVOKED` → `pause_needs_relogin`，保留绑定、游标、冲突与发件箱；
- `403 ACCOUNT_BANNED`、`SYNC_QUOTA_EXCEEDED`、`413`、协议/合并规则/最低客户端版本不兼容 → `blocked`，不自动重试；
- `410 LIBRARY_PURGED` → `purge_library_scope`；`PLAN_PURGED` → `purge_plan_scope`（仅清理指定 `planId`）；
- `409 CURSOR_AHEAD`、`LIBRARY_EPOCH_CHANGED`、`PREVIEW_STALE` → `refresh_preview`；普通 `409 CONFLICT` → `repair`；
- 普通 `403`、普通 `410`、`429`、`5xx`、网络失败、未知错误 → `retry_backoff`，保留全部本地数据；
- 本地 abort（维护抢占）→ `cancelled`，不写同步表。

`computeSyncBackoff({ attempt, retryAfterMs, random })`：基础 2 秒、倍率 2、封顶 300 秒、±20% 抖动；`attempt < 1` 归一为 1；`retryAfterMs` 优先并夹在 1 秒至 1 小时之间。`sync_runtime_state` 持久化状态、原因码、尝试次数与 `retry_after_at`，到点不自动重试。

## 4. 本地数据库与共享状态核

### 4.1 迁移 v7

迁移 `sync_client_coordinator` 追加：

- `sync_ack_receipts`：`epoch`、`replica_id`、`replica_seq` 与索引 `idx_sync_receipts_library_epoch(library_id, epoch, status)`；
- `sync_applied_ops`：`replica_id`、`replica_seq`；
- `sync_snapshot_meta`：`purge_watermark`、`protocol_version`、`merge_rules_version`、`state_hash`；
- 新表 `sync_runtime_state`（单行 `id=1`，状态 `idle/syncing/backoff/needs_relogin/blocked/repairing/unbound`，原因码、尝试次数、`retry_after_at`、最近尝试/成功/错误信息）。

`sync_runtime_state` 已加入 `SYNC_TABLES`，不属于备份表白名单 `BACKUP_TABLES`。

### 4.2 绑定命令与 ack 落地

`boundCommands.run` 在单事务内完成命令校验、操作编著、发件箱写入与覆盖层物化；`applyAck` / `applyAcks` 委托 `boundSyncState.applyAckInTx` / `applyAcksInTx`：

- `applyAcks` 批量在单个事务内执行，任一条失败整批回滚；
- `accepted` / `duplicate`：推进基线、写 `sync_applied_ops`（含 `replica_id/replica_seq`）、删除发件箱行、写含 `epoch` 与来源副本信息的回执；不推进拉取游标（游标只由 pull 的 `next_cursor` 或快照引导推进）；
- `rejected_retryable`：保留 `pending` 行，不写终态回执；
- `rejected_permanent` / `orphaned` / `invalid` / `blocked`：发件箱置 `quarantined`，写回执，并按因果上下文传递闭包隔离依赖该操作的待发操作（`DEPENDENCY_QUARANTINED`）；
- 回执 epoch 语义：未传 `epoch` 且已有回执时短路为 `already_recorded`；同 epoch → `already_recorded`；已存回执 epoch 更旧 → 重新判定（`re-evaluated`）；传入 ack 的 epoch 更旧 → `stale_ignored`，不改动发件箱与回执。

### 4.3 一页远端操作落地

`applyRemotePage` 在单个事务内：

1. 读取绑定并校验 `binding_generation === passGeneration`；
2. 读取基线，按 `library_seq` 升序处理操作：`preApplyDedupe` 命中重复的来源点时写 `sync_applied_ops` 并计 `duplicate`；否则 `applyOp`；
3. `deferred` 抛 `ACK_APPLY_DEFERRED`，整页回滚且不推进游标；
4. `invalid` / `orphaned` 计 `skipped`，不写 `sync_applied_ops`；`applied` 写 `sync_applied_ops` 并记录受影响计划；
5. 对 `applied` / `duplicate` 的 op，若命中本机发件箱，则删除发件箱行并写 `accepted` 回执（`library_seq` 取该条远端操作的序号，含 `epoch` 与来源副本信息）；
6. 整份写回基线；基于 `overlay = 基线 + 待发操作` 物化受影响计划（永不传 `accountLinks`）并重算冲突；
7. 游标按 `next_cursor` 单调推进，并记录页面 `epoch`。

`deferred` 以外的空可见操作页（服务端过滤了不可见条目但 `next_cursor` 前进）由 `advancePullCursor` 在独立短事务内校验绑定代次并落库游标；协调器随后按 `has_more` 继续翻页。

### 4.4 快照引导

`buildHydratedState(wrapper)` 从快照活跃候选构建 `appliedOps`（`payloadHash: 'hydrated:<valueHash>'`、`lamport: 0`、`hydrated: true`）与完整 `origins`，不修改入参快照。

`snapshotBootstrap` / `snapshotBootstrapInTx` 在单事务内：

1. 校验绑定、代次、快照包装层与主体的结构（库 ID 一致、协议/合并规则版本、非负整数版本字段、知识上下文、计划/候选字段、`purgedPlanIds` 不重复且不与存活计划重叠）；
2. 水合并覆盖基线，清空 `sync_applied_ops`；
3. 对 `purgedPlanIds` 执行 `purgePlanScope`：删除该计划业务行、`sync_conflicts`、`sync_member_links`、`sync_applied_ops`；该计划待发发件箱行置 `quarantined`（`ORPHANED_BY_PURGE`）并写回执；仅当该附件 sha256 无其他计划引用时把 `sync_blob_cache` 对应行标为 `missing`；事务提交后运行附件 GC，回收无引用附件文件与无引用 blob 缓存行；
4. 在构建覆盖层之前，将来源点已被快照 `knowledge` 覆盖的待发发件箱行删除并写 `duplicate` 回执（`result.reason='bootstrap_covered'`）；
5. 写 `sync_snapshot_meta`（含水位、协议/合并规则版本与 `state_hash`），把 `sync_binding.epoch` 与游标更新为快照 `epoch` / `library_seq`；
6. 基于覆盖层物化全部未清除计划、重算冲突，返回 `hydratedPlans`、`purgedPlanIds`、`changedPlanIds` 与 `cursorLibrarySeq`。

`localAheadOfSnapshot(driver, wrapper)` 的领先判据（任一成立即领先）：存在待发发件箱；已应用操作 `library_seq` 超过快照或来源点不在快照 `knowledge`；本地存在快照外计划；open 冲突含快照候选集之外的候选。

## 5. 协调器行为

一次同步 pass 由 `runSyncPass` 单飞执行，所有网络调用均在 SQLite 事务之外，网络调用前/落地事务前调用 `maintenance.assertBindingGeneration`。

1. 通过 `maintenance.beginSyncWork('sync')` 登记在途同步；维护中返回 `paused` 且不写表；
2. 读取绑定的 `library_generation` 与 `epoch`；未绑定则 `sync_runtime_state='unbound'` 并返回 `unbound`；
3. 协议协商：发送协议/合并规则/客户端版本查询并校验响应的 `protocolVersion`、`mergeRulesVersion`、`minClientVersion`；不兼容写对应失败码并转 `blocked`；
4. 推送：读取前 `maxOpsPerPass` 条待发操作批量提交。若响应 `epoch` 与绑定 epoch 不一致，不按旧基线消费 ack，转入修复流程；否则校验结果并调用 `applyAcks`。逐条 `PLAN_PURGED` 仅清理对应 `planId`：从合并基线移除并标记 purged（`purgePlan`），再执行 `purgePlanScope`；
5. 拉取：每页默认 50 条、单 pass 最多 20 页/1000 条。空可见操作页通过 `advancePullCursor` 持久化游标并按 `has_more` 继续；非空页经 `applyRemotePage` 单事务落地；`409 CURSOR_AHEAD`、`409 SNAPSHOT_REQUIRED`（游标早于服务端压缩检查点）或页面 `epoch` 变化进入修复流程；
6. 成功完成写 `sync_runtime_state='idle'`，清零尝试次数并记录 `last_success_at`，返回 `pushed/pulled/idle` 结果与变更计划；
7. 失败按第 3 节分类落库；`cancelled` 零写入；`purge_library_scope` 调用 `resetSyncScope({ reason:'library_purged' })` 仅清同步元数据并把绑定置 `unbound` 且代次 +1。

修复流程 `handleRepair`：请求快照并结合 `localAheadOfSnapshot` 判定。

- 本地领先：写 `sync_runtime_state='repairing'` 并返回 `outcome='repairing'`（保留发件箱与业务数据），由 `SyncPort` 编排 fork 预览或报告降级；
- 本地不领先：在代次校验后执行 `snapshotBootstrap`，更新运行时状态为 `idle`，返回 `outcome='pulled'/'idle'`、`changedPlanIds` 与 `changeReason='bootstrap'`；
- 快照包装层校验失败抛 `SNAPSHOT_INVALID`，协调器按服务端错误退避，不覆盖本地数据。

`resetSyncScope` 在单事务内清空同步表与 `sync_member_links`，将 `sync_binding` upsert 为 `unbound` 且 `binding_generation` +1，并把运行时状态置为 `unbound`；不触碰业务数据与凭证。`prepareAfterStartup` 把遗留 `syncing` 归一为 `idle`，未绑定时归一为 `unbound`。

## 6. SyncPort 行为

### 6.1 连接、登录与凭证

- `connect(url)` 校验 URL 对应端点协商成功后才更新连接状态；失败保留原连接配置。
- `signIn` / `relogin`：登录 → 换取设备凭证（请求体仅 `{label}`，会话令牌经 `Authorization: Bearer`）→ 写入凭证存储与会话记录。当前空间已绑定账号 A 时，登录账号 B 抛 `ACCOUNT_SWITCH_BLOCKED`，不覆盖本机凭证或绑定。登录响应按 `displayName` 或 `display_name` 读取显示名。
- `signOut`：只清理当前凭证作用域下的设备凭证与会话（作用域可由绑定行 `account_id` 回退解析），清空内存绑定预览会话，保留绑定、游标、冲突与发件箱；之后 `syncNow` 在绑定状态下返回 `needs_relogin`（`SESSION_EXPIRED`）且不发网络请求，直到同账号重新登录。
- `listDevices` / `revokeDevice` 使用已存储的会话令牌附加 `Authorization: Bearer`；撤销本机设备后标记本机凭证为 `revoked`、运行时置 `needs_relogin`（`DEVICE_REVOKED`）。凭证被远端撤销（服务端返回 `403 DEVICE_REVOKED`）时协调器返回 `needs_relogin`，`SyncPort` 标记本机凭证撤销。
- `readConnection` 综合凭证状态、运行时状态与协议协商结果，输出连接状态、`clientCompatible`、`requiresRelogin` 与最近失败提示文案。

### 6.2 绑定会话与首次同步

- `beginBind`：在 `maintenance.runExclusive('bind')` 内导出本地寄存器并调用 `bind/begin`、`bind/preview`，返回统计、配额、预计上传体积、确认文案与过期时间；待暂存 blob 为本地引用 sha256 集合与 `sync_blob_cache.state='ready'` 集合的差集；会话保存在内存中并记录过期时间。
- `confirmBind`：同样持 `bind` 独占权。校验预览哈希与过期时间；逐个读取附件真实字节，校验 `byteSize` 与 sha256（头部发送规范化小写 hex），先上传暂存 blob 再调用 `bind/confirm`（`PREVIEW_STALE` 自动作废本地会话）。确认成功后请求 `GET /snapshot`，在单事务内更新 `sync_binding`（置 `bound`、代次 +1、同库重绑复用 `replica_id`、首次绑定生成新 `replica_id`）并执行 `snapshotBootstrapInTx` 初始化基线与游标，运行时状态置 `idle`；发出 `binding`、`data-changed(reason='bootstrap')`、`status`、`conflict` 事件。
- `cancelBind`：持 `bind` 独占权，携带 `binding_session_id` 与 `preview_token`，失败按错误码报告并清理已不存在的本地会话。

### 6.3 手动同步、修复与冲突

- `syncNow`：绑定状态下若凭证缺失/非活动或运行时处于 `needs_relogin`，直接返回 `needs_relogin` 且不发网络请求。否则运行协调器；若结果为 `repairing`，在 `maintenance.runExclusive('bind')` 内自动尝试 fork 预览与确认（`bind/begin → bind/preview → 暂存 blob → bind/confirm → 快照引导`）。服务端拒绝或预览/确认失败时返回 `outcome='repairing'`、`degraded: true` 与原因码，保留发件箱与原绑定；成功后重新运行一次同步 pass 继续推送与拉取。
- `resolveConflict`：校验 `conflictId` 与计划/寄存器属于当前读模型冲突；经操作者上下文解析账号成员后调用 `boundCommands.run(ctx.resolve(...))`，再触发一次同步 pass；发出 `status` 与 `conflict` 事件。
- `subscribe` 支持 `connection`、`status`、`data-changed`、`binding`、`conflict` 事件（维护状态经 `readMaintenance` 查询），单个监听者异常不影响同步流程。

### 6.4 解绑与移除本机副本

- `unbind({ mode:'online' })`：在 `maintenance.runExclusive('unbind')` 内统计待发数量、调用 `coordinator.resetSyncScope({ reason:'unbind' })`、清理当前作用域同步凭证并清空内存绑定会话；业务数据与远端库保留；发出 `binding`、`data-changed(reason='unbind')`、`status`、`connection` 事件。
- `unbind({ mode:'offline_clear_pending' })`：不清理任何数据，返回待发数量与 `note: SYNC_OFFLINE_UNBIND_NOTE`（离线解绑后未发送修改不会自动上传、远端将缺少这些修改）。
- `removeLocalCopy({ confirmed:true })`：未确认抛 `CONFIRM_REQUIRED`；在 `maintenance.runExclusive('clear')` 内调用 `WorkspaceStore.clearAll()` 清空业务表与同步表，重建 `sync_binding` 的 `unbound` 行（代次变为清理前 +1）与 `unbound` 运行时状态，清理全部同步凭证与内存会话，清空内存账号信息并发出 `binding`/`status`/`connection` 事件。

### 6.4 本地业务写入桥与快照水合边界

- `packages/local-data/src/syncedWorkspaceStore.ts`（`createSqliteSyncedWorkspaceStore`）包装移动端本地业务仓储：已绑定时在单事务内对比写入前后的规范寄存器，有变化才生成一个操作并写入发件箱，随后物化投影与刷新冲突；未绑定空间纯委托本地仓储；维护窗口、只读绑定与账号成员映射缺失会回滚整个事务；草稿、模板、AI、工作空间元数据与 `clearAll` 不生成同步操作。移动端组合根把该仓储注入 `createWorkspaceApp`，本地界面写入因此与显式同步命令共用同一事务语义。
- `sync_member_links` 由快照引导与远端分页落地后的 `refreshSyncMemberLinksInTx` 按计划唯一 active owner 重建，供操作者上下文、冲突解决与本地写入桥解析 `actorMemberId`。
- `validateLamportAgainstContext` 将 `knowledge` 前沿内已压缩/水合省略的 origin 视为已知历史，不再强制 Lamport 超过本地并发最大深度；避免新手机快照水合后拉取其他端并发操作时被误判为 `LAMPORT_NOT_MONOTONIC` 而跳过。

### 6.5 状态视图

`readStatus` 返回绑定状态、库/代次/游标、运行时状态、待发/隔离/冲突计数、维护状态、`readOnly`、`canSync` 与失败文案。`canSync` 要求已绑定、非只读、运行时不在 `blocked`/`needs_relogin` 且存在状态为 `active` 的设备凭证。

## 7. 移动端接入与当前边界

- `apps/mobile/src/adapters/syncTransport.ts`：原生 `TriAtlasSyncHttp` 插件实现 `SyncTransport`（GET/POST/DELETE、JSON/二进制、超时与取消、TLS-only 与调试 localhost 显式开关、禁止重定向、响应大小上限）；`apps/mobile/src/adapters/syncCredentialStore.ts` 基于 `TriAtlasSecure` 安全存储实现 `SyncCredentialStore`（`sync:` 命名空间，退出/解绑/移除本机副本只清同步凭证，不触碰 AI Key）。WebView fetch 只在开发构建作为明确网络/CORS 失败的短期回退，正式构建仅使用原生通道；开发期可用 `VITE_SYNC_ALLOW_INSECURE_LOCALHOST=true` 显式允许回环 HTTP。
- `apps/mobile/src/services.ts` 组合根创建安装级 `instanceId`（安全存储 `app.instanceId`，不随凭证清理改变）、设备/会话凭证存储、原生同步传输、`createSqliteBoundCommandRunner`、`createSyncCoordinator` 与 `createSyncPort`，启动时执行 `prepareAfterStartup()`，并在注入 `sync` 时以 `createCapabilityProfile('local', { remoteConnection:true, ownPlanSync:true })` 声明能力；`apps/mobile/src/syncTriggers.ts` 在回到前台与网络恢复且已登录兼容时触发 `syncNow`，不注册常驻后台同步或定时器。
- `packages/core/src/sync/localSyncView.ts` 提供本地壳纯视图模型与共享文案；`packages/ui/src/local/SyncCenterView.tsx`、`SyncConflictsView.tsx`、`PlanSyncStatusBar.tsx` 提供设置内同步中心（连接/登录、绑定预览与确认、同步状态、设备管理、解绑、移除本机副本）、冲突列表与解决，以及计划页同步状态与冲突入口。解绑结果在解绑后保持可见；备份恢复与清空本地数据后由 `WorkspaceApp.dataReplaced` 调用 `SyncPort.unbind` 清理同步凭证/会话并回到未绑定空间。未绑定计划不显示状态条，本地界面行为保持原样。
- `services.sync` 只在移动端组合根注入；未注入时本地壳不显示同步入口。`connect(url)` 成功后才会写入传输层 baseUrl；`SyncPort` 的服务端地址、账号显示信息（显示名/邮箱）与绑定预览会话只保存在内存中：进程重启后需要重新 `connect(url)` 并重新开始绑定预览；已持久化的绑定账号作用域可回退用于凭证清理、撤销检测与设备管理会话读取。
- 服务端已持久化检查点并压缩已覆盖的同步日志（`sync_snapshots`），`GET /snapshot` 返回 `snapshot_id`、`compacted_until`、`replica_ids`、`conflicts`、`purge_tombstones` 等包装字段；早于压缩前沿的拉取游标返回 `409 SNAPSHOT_REQUIRED` 并由协调器走快照修复。远端 blob 下载与远端 blob 对账尚未接入客户端。本地附件与 blob 缓存已接入 staging 原子重命名、提交后 GC 与启动对账：`packages/local-data/src/attachmentGc.ts` 按墓碑、账单回执、冲突候选、待发发件箱与合并基线计算附件 ID/sha256 引用，清理无引用文件、无引用 `sync_blob_cache` 行（跳过 `downloading`）与遗留临时文件，并报告活跃附件缺失文件；`SyncCoordinator` 在 purge/成功同步/reset 后调用，`SyncPort` 在绑定确认、解绑与移除本机副本后调用，移动端启动时在打开 Workspace 前执行。
- 被隔离的操作不提供“更换 `replicaId` 重新编著”流程；界面需展示隔离条目与降级原因，用户可重新登录或重试触发同步。
- 无后台定时器与常驻同步；同步仅由显式触发（绑定时、手动、回前台、网络恢复）驱动，退避到点不自动重试。
