# TODO

本文件按功能点记录账号计划库与跨设备同步首版的设计规则、实施清单与验收条件；每项以 `[x]` / `[ ]` 标识完成状态。产品定位、配置与验证命令见 [README.md](README.md)，实现约束见 [AGENTS.md](AGENTS.md)，同步设计基线见 [docs/sync-design.md](docs/sync-design.md)。同步首版完成前，Android 保持未绑定的纯本地空间行为。

目标：本地 App 不登录也能完整离线使用；Web 端登录自托管服务端后直接使用账号计划库；本地登录后必须显式确认“合并此空间并开启同步”，才成为账号计划库的完整离线副本。绑定后 Web、绑定设备与新手机围绕同一账号计划库双向同步，离线修改联网后收敛，并发冲突保留候选并可显式解决。首次合并按计划 ID 取并集：本地独有上传、账号独有下载、同 ID 走合并规则、同名不同 ID 保留两份，不按名称匹配，不因缺失删除。

首版同步单位为“仅本人可同步计划”：未删除；`owner_user_id` 为当前账号；存在且仅存在一个 active owner 成员并与账号绑定；不存在其他 `user_id` 非空的成员行（含已 `left` 的历史账号成员）；无未完成邀请（未过期且未用尽）；无未撤销的公开分享链接；匿名成员允许。含协作者或公开分享的存量计划保持在线专用，不进入同步库。多账号共享计划、邀请、公开分享、所有权转移、MCP 与平台管理接入留到后续阶段。服务端需要读取明文数据供 Web 使用，首版不做端到端加密。

## 范围与不变量

1. 登录、连接服务端不改变本地空间；只有显式确认绑定才建立同步关系。
2. 本地空间 ID 仅属于本机，不上传；计划与实体 ID 全局唯一且创建后不变；同账号库内同 ID 按 fork 合并处理，不同账号或实体类型才拒绝。
3. 备份不包含绑定关系、设备身份、凭证、游标、待发操作、已应用回执和冲突缓存，也不含真实账号 ID；恢复后成为未绑定的本地独立空间。
4. 退出登录只暂停同步，本地副本继续可读写；切换账号不能把原空间或旧发件箱推给新账号。
5. 解除绑定保留本地数据，远端计划库保留；本地删除与删除远端分开确认。
6. 普通删除进入回收站并保留墓碑；彻底删除必须在线二次确认，不能随绑定、退出、恢复或过期自动发生。
7. 一个本地空间最多绑定一个账号计划库；一个账号计划库在一台设备上最多对应一个本地空间。
8. 用户命令可因业务规则拒绝；远端操作物化必须接受所有合法并发状态，不因本地唯一约束、界面规则或“不能删当前版本”丢操作。
9. 待发操作和冲突候选都属于本地读模型的一部分，不能被拉取或快照静默覆盖；任何已确认修改不能在日志回退时静默消失。

## 实施清单

### 1. 范围、能力矩阵与文档

- [x] 同步设计基线 `docs/sync-design.md`：身份模型、三状态机、绑定协议、操作/游标/ack、合并与冲突、删除与清除、权限矩阵、失败恢复、备份恢复 runbook。
- [x] “仅本人可同步计划”资格条件：未删除；`owner_user_id` 为当前账号；存在且仅存在一个 active owner 成员并与账号绑定；不存在其他 `user_id` 非空的成员行（含已 `left` 的历史账号成员）；无未完成邀请（未过期且未用尽）；无未撤销的公开分享链接；匿名成员允许。
- [x] “计划类型 × 路由 × 能力”矩阵：未同步计划保留现有协作与分享；已同步计划由服务端中心守卫拒绝邀请创建与接受、账号成员变更、所有权转移、公开分享创建、旧 `/api/sync` 推送和直接票据写入；匿名成员资料由命令层编辑；临时草稿与生成任务可保留，正式采纳必须走命令层，否则首版对已同步计划禁用采纳入口。
- [x] 用户文案：空间级“绑定”与计划级“入同步库/已同步计划”的术语区分；绑定确认（上传整个本地空间、服务端和备份可读明文、无 E2EE、下载账号库全部计划、同名不同 ID 保留两份、不因缺失删除、并发冲突保留候选、预计体积与配额）；登录不上传；退出、解绑、清空、恢复、移除本机副本的区别；退出登录后同账号重登的设备凭证恢复方式；离线解绑时未发送操作的去向与界面告知；设备撤销不自动抹除本机；首版彻底删除仅指整计划在线清除，以及离线与历史备份的例外。
- [x] 更新 `README.md`、`AGENTS.md`、`TODO.md`：修正“App 不向远程 TriAtlas 服务发请求”“本地模式只有三个能力”“同步不进入本地模式”等旧约束，写入新的能力模型与验证要求；文档按功能点组织并与代码现状对齐。
- [x] 协议版本、合并规则版本、最低客户端版本、错误码与用户提示映射（`PREVIEW_STALE`、`BASELINE_REQUIRED`、`CONFLICT`、`CURSOR_AHEAD`、`DEVICE_REVOKED`、`PLAN_PURGED`、`ORPHANED_BY_PURGE` 等）；错误码文案与冲突视图模型放入不依赖 React/MUI 的共享模块（`packages/core/src/sync/`），保证两端语义一致。

### 2. 规范实体模型与共享同步内核

- [x] 纯 TypeScript 内部包 `packages/sync`（`@tripatlas/sync`），由客户端与服务端共用，不复用旧 `/api/sync`；UI 不直接依赖。
- [x] 规范实体 schema 与逐字段映射：计划字段组（金额分与元、空值与缺省）、成员同步档案（显示名、顺序、匿名成员角色与状态）与账号链接（`user_id`、owner 角色、联系方式）分离、不可变行程版本（含 phases）、账单整体修订（固化金额、币种、汇率、`amount_cny`、付款人、参与人、`shares`、附件 ID 集）、附件元数据与 blob 哈希、生命周期与墓碑。
- [x] 同步 ID 生成器：新 ID 用 UUIDv7/ULID 加 `crypto.getRandomValues`，不依赖安全上下文 `randomUUID`；旧 ID 保留。
- [x] 操作信封：协议与合并规则版本、账号库 ID、计划 ID、操作 ID、副本 ID、副本序号、因果上下文（裁剪版本向量与压缩前沿）、Lamport 深度、计划内 `actorMemberId`、寄存器与字段组、显式 delta（区分清空与未改）、载荷哈希；时间只作展示。
- [x] 因果与排序：副本内序号、依赖闭合、Lamport 深度；服务端按账号库行锁分配 `library_seq`；并发判断与确定性 Kahn 线性化（就绪集按 `(lamport_depth, op_id)` 取最小），不使用不具传递性的两两比较器。
- [x] 合并规则：
  - [x] 计划资料按字段组；软删除与恢复为独立生命周期寄存器，与编辑并发时保留双方。
  - [x] 成员按 ID 合并；匿名成员显示名、顺序、非 owner 角色可离线修改；账号关联、owner 角色、账号成员状态、所有权不由客户端离线修改；允许并发重名与同序号。
  - [x] 行程版本不可变、按 ID 并集、展示号仅展示；`plans.active_version_id` 为唯一生效指针寄存器；删除是墓碑寄存器，与并发激活冲突时保留版本与指针候选。
  - [x] 账单按整体修订合并，候选修订 ID 为创建操作 ID，整数 `revision` 仅投影；禁止跨修订拼接和物化时重算分摊；删除与恢复同编辑并发时保留双方。
  - [x] 附件元数据不可变，内容按 SHA-256 引用；附件归属只存在于账单修订的附件 ID 集，`receipts_json` 由投影派生；附件增删不推动账单修订。
  - [x] 回收站、彻底删除与 purge 水位；已彻底删除实体上的旧操作返回 `ORPHANED_BY_PURGE`，不得复活。
- [x] 冲突定义：同一寄存器中未被因果后代覆盖的活跃候选；两个及以上并发候选即冲突；冲突键为寄存器路径加有序候选 ID 集哈希；解决操作声明目标寄存器、精确候选集、选定值或候选并因果依赖全部被解决候选；并发解决或解决后再编辑重新冲突，永不丢候选。
- [x] `SnapshotForkMerge`：缺失不等于删除；同 ID 比较规范化内容哈希，相同无操作，不同生成与账号库全部存活候选并发的 fork 候选；本地回收站对服务端存活保留双方；确定性基线操作 ID 由绑定会话与实体派生。
- [x] 首次绑定 fork 的 `local-owner` 映射：本地占位主体不上传；本地独有计划的 owner 成员保留 ID，服务端投影绑定账号；同 ID 分叉已有服务端 owner 时，把本地 owner 在所有候选中的引用（付款人、参与人、分摊、`created_by`、成员列表）重映射到服务端 owner 成员 ID，不产生第二个 owner。
- [x] 快照与检查点内核切片：`library_seq`、epoch、各副本压缩前沿与稀疏已应用集、purge 水位、冲突候选、墓碑、合并规则版本；离线过久后引导快照并只重放未被前沿覆盖的待发操作（`MergeSnapshot` 为合并层切片，`library_seq`、epoch 与逐操作历史由后续传输与检查点封装携带）。
- [x] 单元与性质测试：随机排列、重复与乱序投递、因果依赖、字段组并发、删除与编辑、指针并发、解决后再并发、fork 合并、缺失不删除、purge 后重放、旧 epoch 回执，验证收敛与确定性（9 套 132 项）。

### 3. 服务端基础设施与账号计划库

- [x] 迁移器加固：每个迁移文件事务内执行；PostgreSQL advisory lock 防并发迁移；已应用迁移 checksum 校验；SQLite 表重建明确流程；失败回滚或进入维护态。
- [x] 事务穿透：所有仓储与服务接受当前事务句柄，或驱动在既有事务上下文内使用 `SAVEPOINT`；禁止在事务内从根连接构造仓储；SQLite 写事务内不做文件或网络 IO；多计划写入固定锁顺序；SQLite 与 PostgreSQL 嵌套事务、整体回滚、无死锁测试。
- [x] 修复既有竞态：`nextVersionNo` 的 `MAX+1`、票据更新不按 revision 条件、邀请接受在事务外算 `nextSeq`、`setPhases` 非事务、PostgreSQL 序列化失败无重试。
- [x] 服务端单实例约束：SQLite 单进程；PostgreSQL 使用数据库租约或咨询锁，拿不到锁拒绝启动或只读，禁止首版多实例同时分配序号。
- [x] 实例与 epoch：数据库外控制文件保存 `instance_id` 与单调 `epoch`，数据库内只存镜像校验值并在启动时比对持锁；受控恢复 CLI（停写 → 恢复数据库、blob 与 manifest → `epoch = max(控制值, DB 值, 备份值) + 1` → 撤销全部会话、设备凭证与 MCP 令牌 → 轮换分享令牌盐 → 写审计 → 启动；支持 dry-run；不接受裸拷贝数据目录）。
- [x] 服务端一致性备份（数据库、blob、票据、密钥与控制元数据 manifest）与恢复前缺失/损坏/哈希校验；旧 `/api/sync` 与 `sync_mutations` 退役方案（`docs/legacy-sync-retirement.md`）。
- [x] 服务端同步库迁移（`007_sync_library.sql` 等）：账号计划库、计划资格与绑定状态、设备凭证、操作日志（带行锁计数器的 `library_seq`）、幂等与拒绝回执（`sync_command_receipts`）、快照表、冲突、配额、purge 墓碑、库级 epoch、blob 元数据；SQLite 与 PostgreSQL 兼容。
- [x] 设备凭证：独立于 Web 会话；高熵随机令牌只返回一次，库中存哈希；列表、撤销、轮换、每账号上限；Web 登录会话一次性换取设备凭证；同步端点只认设备凭证；改密、管理员重置密码、封禁、恢复备份撤销全部会话、设备凭证与 MCP 令牌；Web 退出只撤销当前会话。
- [x] 运行期资格闸门：`apps/server/src/middleware/boundPlanGuard.ts` 白名单守卫；所有写路由与服务入口按计划绑定标记判断，已绑定计划只允许命令层写入，旧路由返回 `PLAN_BOUND_COMMAND_ONLY`；绑定前已签发邀请在绑定时作废或接受时拒绝；旧 `/api/sync` 禁止修改；草稿采纳与含已绑定计划的旧同步推送被拒绝。
- [x] 服务端命令层：`commandRoutes.ts` / `commandRunner.ts` 单事务完成资格、权限、schema、基线校验 → 生成操作 → 分配 `library_seq` → 追加日志 → 共享合并引擎物化 → 投影旧表与读模型 → 审计 → 幂等回执；每操作独立事务，批次互不回滚；审计记录操作者成员、设备、操作类型，不记录载荷正文。覆盖 `plan.update/delete/restore`、`member.add/update/remove`、`version.create/set_phases/activate/delete`、`expense.create/update/delete/restore`、`attachment.add/delete`、`draft.adopt`、`conflict.resolve`。
- [x] 基线校验：`boundBaseline.ts` 支持 `base_revision_id`（缺失 `400 BASELINE_REQUIRED`，不匹配 `409 CONFLICT baseline_stale`）与字段组 `base_tokens`（不匹配 `409 CONFLICT baseline_token_mismatch`，`details` 附带当前修订、当前候选与冲突 ID）。
- [x] 投影物化：计划、成员、版本、账单、附件与票据、搜索文本、花名册、分享缓存、管理员读模型由合并引擎确定性派生；`projection-cli` 从操作日志与快照全量重建投影并做一致性校验。
- [x] 实体数量上限：成员 100、版本 200、账单 5000 与附件上限（`entityLimits.ts`，命令层预检与同步推送应用后校验）。
- [x] 历史回填服务端：`backfill.ts`、`backfill-cli.ts`，只回填符合资格的自有单人计划，每计划原子生成确定性基线操作并记录完成标记，票据转 blob 并校验哈希输出缺失/损坏报告，迁移 008 暂存，幂等可续跑。
- [x] 回填维护窗口停写与切换：迁移 `009_sync_maintenance_window.sql` 与 `maintenanceWindow.ts` 维护实例级窗口，`sync-maintenance-cli`（`npm run sync-maintenance --workspace=@tripatlas/server -- begin|status|end`）控制窗口；`maintenanceWindowGuard` 在窗口激活时将所有非读取请求拒为 `503 MAINTENANCE_WINDOW`，`backfill-cli` 未激活窗口时拒绝回填；存在未完成回填记录时绑定预览与确认返回 `409 CONFLICT BACKFILL_INCOMPLETE`（`assertNoIncompleteBackfillBinding`）；投影等价由共享投影与回填校验维持。操作步骤与自动化演练记录见 `docs/sync-backfill-runbook.md`，测试 `sync-maintenance-window.test.ts` 覆盖停写、回填、恢复写入与未完成绑定拒绝。
- [x] 彻底删除屏障（服务端）：`purgeService.ts` 与 `POST /api/plans/:planId/sync-commands/purge`，owner 二次确认串、`library_epoch` 提升、`purge_watermark`、单事务删除计划投影/操作日志/快照/冲突/幂等记录/绑定/草稿与 AI 引用、仅保留无内容墓碑、GC 无引用 blob 与配额回收、元数据审计。
- [x] 日志压缩与快照持久化：`apps/server/src/modules/syncLibrary/checkpoint.ts` 在达到 `syncCheckpointIntervalOps` 时持久化包装快照到 `sync_snapshots`（`snapshot_id`、压缩前沿、活跃候选、冲突、purge 墓碑、`purge_watermark`、`replica_ids`、协议与合并规则版本），删除已覆盖的 `sync_ops` 并扣减配额；`GET /snapshot` 命中持久化检查点返回 `snapshot_id`，早于压缩前沿的 `pull` 返回 `409 SNAPSHOT_REQUIRED` 并由客户端修复流程按快照引导；`sync_quota_limits` 生效，校验 `max_snapshot_bytes`、账号 `max_ops` 与单计划 `syncMaxOpsPerPlan`；压缩后重放已应用操作仍为 `duplicate`，已清除计划返回 `ORPHANED_BY_PURGE`。设备数上限由 `registerDeviceCredential` 按 `syncMaxDevicesPerAccount` 强制（`device-credentials.test.ts`），服务端与客户端测试见 `sync-checkpoint.test.ts`、`syncErrorMatrix.test.ts`。
- [x] 写操作审计接入：设备注册/撤销/封禁/恢复、命令应用 `plan.command.apply`、绑定确认、回填完成、彻底清除、配额拒绝 `sync.quota.denied` 等（仅元数据，无正文）。
- [x] 同步体检与历史回填工具：`health-cli`（实例、epoch、各库最新序号、未压缩日志、孤立或缺失 blob、待恢复标记）、`projection-cli`、`backfill-cli`、恢复 CLI（含备份恢复 dry-run）；`blob/reconcile` 默认 dry-run。
- [x] 服务端既有测试：路由守卫、命令层、同步 API 与限流、绑定暂存、配额限制、历史回填、彻底删除、TLS 与日志脱敏、设备凭证、投影维护、迁移与事务、竞态修复等。
- [x] 服务端测试补齐：PostgreSQL 并发专项、回滚演练、Web 回归、旧 `/api/sync` 关闭（`410` 观察窗口）组合、回填维护窗口与命令层全命令矩阵边界。`db-integration.test.ts` 的 PG 并发用例验证 5 个事务经库行锁串行分配 `library_seq` 无重复/死锁（需 `TEST_DATABASE_URL`）；`instance-backup.test.ts` 回滚演练覆盖同步写入后 dry-run 与受控恢复（旧状态还原、epoch+1、撤销设备、审计）；`sync-rollout.test.ts` 覆盖 `SYNC_LEGACY_API_RETIRED=true` 时旧 `/api/sync/*` 任意方法 `410 LEGACY_SYNC_RETIRED`、`Cache-Control: no-store`、无写入且 Web 同源与 API 正常，以及维护窗口内 18 个命令入口统一 503、窗口结束后恢复校验；测试脚手架支持覆盖配置字段。

### 4. 统一数据模型、投影、版本不可变与附件/票据

- [x] 服务端迁移 `005_unified_model.sql` 与本地迁移 v2：解除 `(plan_id, version_no)` 唯一约束；版本增加展示顺序、墓碑、`derived_from_version_id`；单一 `plans.active_version_id`，移除 `is_active`；成员拆分同步档案与账号链接；`receipts` 统一附件模型（文件名、哈希、大小、墓碑）；账单按同步修订模型固化金额、币种、汇率、分摊与附件 ID 集，`expenses.receipts_json` 为派生投影列；旧 `importLevel` 映射/拒绝规则（`docs/unified-data-model-migration.md`）。
- [x] 服务端投影契约逐列定义：`search_text` 完整公式、`public_roster_json`、分享缓存失效、管理员读模型、`owner_user_id`、`revision` 等由共享合并引擎确定性派生（`docs/projection-contract.md` 与 `packages/sync/src/projection.ts`）。
- [x] 版本不可变改造：`setPhases` 创建新派生版本并切换生效指针；草稿、AI、MCP、冻结分享改用 `version_id`（数字版本号仅展示与兼容映射）；冻结分享按 ID 读取墓碑版本；彻底删除前处理未撤销冻结分享、草稿基线与已采纳引用（`docs/version-immutability.md` 与 `purgePreflight.ts`）。
- [x] 草稿采纳单事务、幂等：声明草稿 → 创建确定性版本 → 生效指针操作 → 审计；并发与重试不重复落版本；生效指针并发切换保留冲突候选。
- [x] 统一 blob 存储：内容键为 SHA-256，临时文件 → 校验大小与哈希 → fsync → 原子重命名；上传暂存绑定账号库、计划、上传者与过期时间并预留配额；数据库提交是唯一切换点（`apps/server/src/blob/**`、`docs/blob-storage.md`）。
- [x] 旧票据与本地附件迁移：对账 `receipts` 与 `expenses.receipts_json`，处理绝对 `storage_path`、缺失或损坏文件、旧 `/api/receipts/:id` URL 兼容映射；本地旧附件按需或分批哈希转 blob，不原地覆盖，崩溃可续跑（`blob/reconcile.ts`、`blob/cli.ts`、`local-data/blobMigration.ts`）。
- [x] 本地备份兼容：`formatVersion: 2` 增加 `missingFiles` 显式记录元数据有而内容未下载的附件；旧 `formatVersion: 1` 长期可导入（校验大小并计算哈希、剥离账号 ID、清同步状态）；见 `docs/local-backup-compat.md`。
- [x] 数据处理测试：迁移失败注入、双驱动迁移等价、版本不可变与 `setPhases`、草稿并发采纳、冻结分享删除与清除、票据对账、blob 原子写入、旧备份恢复、统一模型迁移。

### 5. 本地数据层与核心命令

- [x] 本地 SQLite 追加迁移 v3–v6：`sync_binding`、`sync_member_links`、`sync_maintenance`、`sync_replica`、`sync_cursor`、`sync_outbox`、`sync_applied_ops`、`sync_ack_receipts`、`sync_conflicts`、`sync_blob_cache`、`sync_snapshot_meta`、`sync_merge_state`；同步表与业务表同库。
- [x] 拆分三套清单：`BACKUP_TABLES/BACKUP_COLUMNS`、`SYNC_TABLES`、`RESET_TABLES`；同步元数据不进入 `meta`；`clearAll`、`importSnapshot`、`WorkspaceService` 与 `DataService` 两条清空入口统一清同步表。
- [x] 备份导出剥离账号 ID：`plan_members.user_id` 导出为空，`plans.owner_user_id` 导出为本地占位或由 owner 成员重推；历史 v1 备份导入时再防御性剥离；业务表不存真实账号 ID，`created_by` 统一为计划内成员 ID。
- [x] 关闭 Android 系统备份：`allowBackup="false"`，`dataExtractionRules` 与 `fullBackupContent` 排除云备份和设备迁移；迁移前 `VACUUM INTO` 副本移入 `no_backup` 目录并纳入清理；`TriAtlasSecure` 凭证按实例与账号命名空间隔离，提供只清同步凭证不误删 AI Key 的 `clearSyncCredentials`（`docs/android-local-data.md`）。
- [x] 操作者上下文：未绑定空间操作者为计划本地 owner 成员，`local-owner` 仅作 `user_id` 与 `owner_user_id` 占位；绑定后按计划映射账号到成员；`planService`、`itineraryService`、`memberService`、`buildSummary().my_role` 不再写死 owner；计划级可执行操作与只读状态由 core 根据同步状态和角色返回，UI 只消费结果；服务端仍是最终守卫（`core/services/operatorContext.ts`、`PlanSummary.access`、本地迁移 v4、`createSqliteOperatorBindingProvider`、移动端注入；测试 `operatorContext.test.ts`、`operatorBinding.test.ts`）。
- [x] 绑定后可离线编辑范围：计划资料、字段组、回收站；匿名成员新增、显示名、顺序、非 owner 角色、软删除；新建、导入、采纳新版本并自然生效；账单新建、整修订、软删除与恢复；附件添加、墓碑、按需下载。服务端独占：账号绑定、owner 角色、账号成员状态、所有权转移、邀请、公开分享、永久彻底删除；显式切换生效版本与删除版本首版仅在线（core 操作者上下文统一守卫，测试 `operatorBinding.test.ts`）。
- [x] 命令与物化分离并统一事务：绑定空间写入走“命令校验 → 生成操作 → 共享合并引擎物化 → 写发件箱”，同一 SQLite 事务；草稿采纳/拒绝、模板实例化、导入等组合命令收敛为单个事务（`local-data/src/boundCommands.ts`、`boundCommands.test.ts`、`combinedCommands.test.ts`）。
- [x] 本地读模型“服务端已应用基线 + 待发操作覆盖层”：待发操作参与冲突推导；收到 ack 后移出发件箱并写回执；永久拒绝的操作进入隔离区，依赖操作重定位或隔离；`applyAck`/`applyAcks` 推进基线、写 `sync_applied_ops` 与 `sync_ack_receipts`；`LocalSyncReadModelPort` 在 `core/src/ports/sync.ts` 暴露绑定、维护只读、状态、游标、冲突与计划摘要给 `SyncPort`。
- [x] 维护闸门基础：`sync_maintenance`（迁移 v5）与 `createSqliteMaintenanceCoordinator`（`getState`/`isActive`/`runExclusive`/`beginSyncWork`/`cancelAndWaitInFlight`/`assertBindingGeneration`）；core 备份/恢复/清空接入独占闸门；维护期操作者只读；启动清理遗留维护标记与临时文件；移动端接入；`local-data/test/maintenance.test.ts` 已覆盖基础协调逻辑。
- [x] 维护闸门完整接入：同步协调器已接入 `beginSyncWork` 并在取消时等待在途同步（`outcome='cancelled'` 零表写入），绑定、解绑与移除本机副本持独占权，写响应落地前校验绑定代次、落地事务内复核 `state='bound'`（`syncCoordinator.ts`、`syncPort.ts`、`maintenance.test.ts` 已覆盖）。附件/blob staging 使用临时文件 + fsync + 原子重命名（`nodeDriver.ts`、`TriAtlasFilesPlugin.java`），提交后由 `collectAttachmentGarbage` 做 GC 与启动对账（`attachmentGc.ts`，接入 `syncCoordinator.ts`、`syncPort.ts`、`apps/mobile/src/services.ts`）；GC 引用根计入墓碑附件、账单回执、冲突候选、待发发件箱与合并基线，清理无引用文件、无引用 `sync_blob_cache` 行与遗留临时文件并报告活跃附件缺文件；`maintenance.test.ts` 覆盖引用计数、Node 存储临时文件清理与 `PLAN_PURGED` 提交后回收。
- [x] 本地数据已有测试：统一模型迁移、操作者绑定、绑定命令执行器、组合命令、旧附件 blob 迁移、维护闸门基础、WorkspaceApp 备份/恢复与旧备份导入。
- [x] 本地测试补齐：真实 Node SQLite 驱动与 Android community/原生回退两驱动覆盖迁移、事务回滚与无死锁、并发命令与同步应用、备份导出无账号 ID 与同步状态、恢复与清空全清、绑定态导出后再导入、旧库升级、附件崩溃恢复。Node 侧覆盖见 `unifiedModel.test.ts`、`combinedCommands.test.ts`、`boundCommands.test.ts`、`syncCoordinator.test.ts`、`workspaceApp.test.ts`（附件目录崩溃重开）、`maintenance.test.ts`；Android 两种驱动由 `apps/mobile/test/sqliteDrivers.test.ts` 使用 `node:sqlite` 模拟原生桥与社区连接运行完整驱动契约（迁移幂等、事务提交/回滚、迁移失败保留数据、万行批量写入）、本地全量迁移与并发事务串行化（`nativeDriver.ts`/`communityDriver.ts` 支持注入测试连接）。

### 6. Web 写路径与冲突

- [x] 冲突读取与解决 API：共享冲突视图模型与错误码文案；`ApiError` 透传 `details`；`onlineApi` 提供 `listSyncConflicts` / `resolveSyncConflict`，`executeSyncCommand` 支持 `base_revision_id`、`base_tokens`、`idempotency_key`；409 响应携带冲突 ID、候选完整内容、当前修订与解决端点。
- [x] 冲突列表/解决页 `/plans/:planId/conflicts`（`SyncConflictsPage.tsx`）。
- [x] 已绑定计划 `updatePlan`、`deletePlan`、`restorePlan` 具备命令层回落路径（先旧路由失败再回退）。
- [x] 计划资料字段组修改与回收站：移除 `onlineApi.updatePlan` 的“先旧路由失败再 `getPlan` 回退”流程；已绑定计划先读 baseline，直接携带 `base_revision_id` 与受影响字段组 `base_tokens` 发 `plan.update`，`delete`/`restore` 直接带 `plan/lifecycle` 令牌；日期与预算必须成对提供完整字段组，空值显式为 `null`；仅未绑定计划走旧路由，并发绑定后重新读基线改走命令；禁止 GET 合并读改写。`PlanProfilePage` 保存时保留日期/预算键。测试 `plan-sync-write.test.ts` 与 `OnlineProfileDate.test.tsx` 覆盖。
- [x] 字段组修订令牌读取通道：服务端 `GET /api/plans/:planId/sync-commands/baseline` 经 `derivePlanBaseline` 返回 `revision`、`projection_etag`、字段组 `tokens` 与寄存器状态，校验与读取共用 `deriveRegisterBaselineToken`（与投影 `valueHash` 对齐，未解析/缺失为 `absent`）；`command-layer.test.ts` 覆盖匹配写入、过期令牌 `409 baseline_token_mismatch` 与未绑定拒绝。
- [x] 匿名成员与所有权：Web 匿名成员新增、显示名/顺序/非 owner 角色修改与软删除走 `member.add/update/remove`（携带基线修订与 profile/role/lifecycle 字段组令牌，新增不伪造新实体令牌）；`MemberView`/`Member` 暴露 `is_anonymous` 与 `seq`；已绑定计划 Web 团队页隐藏账号成员邀请、角色变更与所有权转移入口并显示说明，可管理匿名成员，不把 403 暴露为通用错误（`plan-anonymous-members.test.ts`、`team-sync-bound.test.tsx`）。
- [x] 版本与阶段：版本创建携带 `expected_active_version_id`；阶段更新走 `version.set_phases` 创建派生版本并携带 `base_version_id`；在线切换生效指针 `version.activate` 与删除墓碑 `version.delete` 走命令层；移除旧 `itineraryApi` 写路径对已绑定计划的调用与回退。已实现：`onlineApi` 版本保存/回退/阶段/激活/删除写路径按基线区分绑定状态，已绑定直接发 `version.*` 命令并携带 `plan/activeVersionId`、基础版本 `content` 与目标 `lifecycle` 字段组令牌，未绑定保留旧路由且并发进入绑定时重读基线改走命令；`OnlineServices` 暴露 `saveItineraryPhases`/`activateItineraryVersion`/`deleteItineraryVersion`；`apps/web/test/itinerary-sync-write.test.ts` 覆盖。
- [x] 账单整修订：创建、整修订修改、删除、恢复走 `expense.create/update/delete/restore` 并携带基线修订令牌；不读当前行套补丁；Web 表单 DTO 对齐命令层字段（`amount`/`amount_cny`/`fx_rate`/`quantity` 的数值格式与必填规则），不直接改 `revision` 或 `receipts_json`。已实现：`onlineApi` 账单写路径按基线区分绑定状态，已绑定直接发 `expense.*` 命令（更新携带 `expense/<id>/revision` 令牌，删除/恢复携带 `expense/<id>/lifecycle` 令牌，命令返回修订映射为 `Expense`）；`expenses.ts` 增字段白名单转换与修订映射；未绑定保留旧路由且并发绑定重读基线改走命令；`apps/web/test/expense-sync-write.test.ts` 覆盖。
- [x] 附件上传与墓碑删除：新增 Web 会话 blob 上传端点 `POST /api/plans/:planId/sync-commands/attachments/blobs`（解析前校验 active 成员与 `expense:create`、绑定与库；MIME 白名单禁 SVG/HTML、大小与配额、原子写 blob 并登记 `sync_blobs`/配额）及附件内容下载端点 `GET /api/plans/:planId/sync-commands/attachments/:attachmentId/content`（成员/绑定校验与安全响应头）；Web 上传成功后发 `attachment.add` 命令（带基线），删除走 `attachment.delete` 墓碑命令并携带 `expense/<id>/revision`、`attachment/<id>/lifecycle` 令牌，不直接写 `receipts_json` 或账单 `revision`；未绑定保留旧路由、并发绑定重读基线；`ReceiptDialog` 增加删除入口；`apps/web/test/attachment-sync-write.test.ts`、`new-pages.test.tsx` 覆盖。
- [x] 草稿与 AI 采纳：草稿采纳、AI 采纳走 `draft.adopt` 命令（单事务、幂等、带 `expected_active_version_id`）。已实现：Web `onlineApi.adoptDraft` 先读计划基线，已绑定计划取当前生效版本与 `plan/activeVersionId` 令牌后发 `draft.adopt` 命令；未绑定保留旧路由，并发绑定（旧路由返回 `PLAN_BOUND_COMMAND_ONLY`）重读基线回落命令；`apps/web/test/draft-sync-write.test.ts` 覆盖。MCP 工具仅创建/检查草稿无正式采纳工具，说明补充已绑定计划须由用户在草稿评审页经命令层采纳（`apps/server/test/mcp.test.ts` 通过）。
- [x] 冲突入口与 Web 回归：已同步计划在计划详情页（行程/记账/团队/草稿及历史版本）与计划资料页显示冲突入口与未解决数量，支持跳转冲突页、手动刷新、窗口聚焦/页面可见与冲突变更事件触发刷新；冲突页展示全部候选，解决后重新拉取并广播变更。`SyncConflictEntry`、`useRefreshOnFocus` 与 `apps/web/test/sync-conflicts.test.tsx` 覆盖；基线拒绝、命令层回落与未绑定计划在线协作回归由 `plan-sync-write.test.ts` 等写路径测试覆盖。

### 7. 同步 API、客户端协调器与移动端

- [x] 同步 API（`syncApi.ts`）：实例与协议协商、设备注册与撤销、绑定会话（`begin/preview/confirm/cancel`）、推送（逐条状态 `accepted/duplicate/rejected_retryable/rejected_permanent/blocked`）、按 `library_seq` keyset 拉取（不可见条目也推进游标）、快照引导、冲突读取与解决、blob 上传下载；独立于全局 2MB JSON 限制的解析与批量、单条、解压后上限；按账号、设备与 IP 限流及配额预检。
- [x] 首次绑定服务端：`bindingStaging.ts` 暂存 blob 上传与校验、配额预留，基线操作暂存不可见，`confirm` 单事务发布并建立绑定，失败或取消可恢复或过期清理（`sync-binding-staging` 测试）。
- [x] 首次绑定界面与流程（移动端）：登录后只显示连接状态；`begin-bind` 固定快照与本地清单哈希并展示预览令牌、配额与合并统计；确认时校验基线，变化返回 `409 preview_stale` 并重新预览；blob 先传暂存区，最终单事务发布并建立绑定；取消/过期清理可恢复。移动端 `packages/ui/src/local/SyncCenterView.tsx` 已展示预览令牌、配额、合并统计、预计上传与确认要点，确认遇到 `PREVIEW_STALE` 自动重新生成预览并提示重新确认，取消/过期清理展示恢复路径；`apps/mobile` 与 `packages/ui` 测试覆盖。
- [x] 客户端同步协调器：`syncCoordinator.ts` 推送发件箱（批量）、按 `library_seq` keyset 拉取并在单事务内应用远端操作（`remoteApply.ts`：合并 → 投影 → 物化业务表 → `sync_applied_ops` → 发件箱收敛 → 冲突重算 → 游标只取服务端 `next_cursor`，不可见条目也推进并持久化，`deferred` 整页回滚不推进）；本地状态叠加待发操作并重算冲突（复用 `boundSyncState.ts`）；`ack` 回执与快照水合前沿去重、稀疏集合去重；旧 epoch 回执不算重复；无效游标、`CURSOR_AHEAD`、`LIBRARY_EPOCH_CHANGED` 时按“本地是否领先快照”选择 fork 预览或快照引导（`snapshotBootstrap.ts` 四判据，引导同步更新绑定 epoch 并先收敛已覆盖发件箱），始终保留待发操作；协议协商校验最低客户端版本，读取服务端真实嵌套错误体与 `Retry-After`；单飞、无定时器、无后台常驻，时间/随机/网络全部注入。
- [x] 线级契约测试（回归门）：`packages/local-data/test/syncServerContract.test.ts` 按服务端 zod schema 与真实响应形状断言协议字段大小写、pull 响应无 `library_id` 仍落地、设备凭证 `{label}` + Authorization、绑定预览必填 `preview_token`/`manifest_hash`、暂存 blob 的 `x-preview-token`、取消必填 `preview_token`、确认结果取 `conflicts` 数组长度，以及“首页落地 + 次页 deferred 整页回滚、游标停在首页末尾、发件箱不变”。自包含录制型 transport，不引用测试替身，防止替身形状漂移掩盖契约缺陷。
- [x] 错误与生命周期矩阵：401 暂停并引导重新登录，保留绑定与发件箱；`403 DEVICE_REVOKED` 与 `ACCOUNT_BANNED` 停止同步、保留自有本地副本/绑定/发件箱，同账号重登录可恢复；`410 PLAN_PURGED` 与 `LIBRARY_PURGED` 只清对应作用域；普通 403、410、5xx、429 与断网只退避，不清数据（`packages/core/src/sync/failurePolicy.ts` 分类 + `backoff.ts` 退避封顶 300s、Retry-After 优先并夹 1s–1h；`syncErrorMatrix.test.ts` 逐条覆盖；退避状态跨重启保存在 `sync_runtime_state`，到点不自动重试）。
- [x] 退出、切账号、解绑、重绑与彻底删除客户端处理：已完成退出只撤销并删除本机设备凭证（绑定、游标、发件箱、冲突不动，同账号重登后同步恢复，退出后手动同步不发网络请求）、已绑定账号 A 时登录账号 B 被阻断（A 发件箱不会用 B 凭证发送）、在线解绑清空游标/快照/冲突/发件箱与同步表并把 `sync_binding` 置 `unbound` 且代次 +1（业务数据与远端保留）、离线解绑返回未发送操作去向说明、设备被远端撤销不自动清本机、移除本机副本复用统一清空入口（`syncPort.ts` 与 `syncPort.test.ts`）；本地领先且服务端允许时自动完成 fork 预览/确认与快照引导并继续同步，服务端拒绝时降级提示并保留发件箱。移动端同步中心已接线解绑后重绑另一账号的“整个本地空间将上传给新账号”警告、离线解绑只说明未发送操作去向、同账号重新登录恢复；解绑结果提示在解绑成功后仍保持可见；`data-changed` 事件驱动计划列表/详情刷新与已清除计划隔离提示，界面展示 `LIBRARY_EPOCH_CHANGED` 的重新合并提示；备份恢复与清空数据经 `WorkspaceApp.dataReplaced` 调用 `SyncPort.unbind` 清理同步凭证、会话与绑定状态，得到未绑定空间（双端 HTTPS 设备冒烟覆盖）。
- [x] 端口与注入：本地壳唯一注入根保持 `AppServices`，新增可选 `sync?: SyncPort`（生产代码不注入空壳，测试替身仅放在 `test/support/`）；核心端口层已定义 `SyncTransport`（协议协商、推送、按 `library_seq` 拉取、快照引导、blob 上传下载、取消与超时）、同步凭证存储（实例与账号命名空间隔离，`clearSyncCredentials` 不误删 AI Key）与 `SyncPort`（连接与登录状态、绑定预览/确认/取消、同步状态与手动触发、设备列表与撤销、冲突列表与解决、维护只读、数据变更订阅）。
- [x] 适配器与组合根装配：移动端 `apps/mobile/src/services.ts` 已装配 `SyncTransport`（独立原生 HTTPS 通道与开发期 fetch 回退）、`SyncCredentialStore`（`syncCredentialStore.ts` 基于 `TriAtlasSecure`）、`createSqliteBoundCommandRunner`、`createSyncCoordinator` 与 `createSyncPort`，启动时执行 `prepareAfterStartup()`；注入 `sync` 时以 `createCapabilityProfile('local', { remoteConnection:true, ownPlanSync:true })` 声明能力，`createCapabilityProfile('local')` 未传 options 时行为不变。Web 端在线写路径继续经 HTTP 适配器与同步命令层访问服务端，不注入本地 `SyncPort`。
- [x] 移动端传输：独立原生 HTTPS 同步通道为主（GET 与 POST、blob 流式上传下载、响应大小上限、取消与超时、TLS-only（调试 localhost 显式开关）、禁止跨源重定向与鉴权头转发、证书错误明确提示）；WebView `fetch` 仅作开发回退且只在明确网络/CORS 错误回退；部署文档补充 CORS 来源 `https://localhost`。已实现 `TriAtlasSyncHttpPlugin` 与 `apps/mobile/src/adapters/syncTransport.ts`（含 `withDevFetchFallback` 开发期回退），`docs/sync-deployment.md` 记录 HTTPS 反向代理、CORS 与调试开关。
- [x] 能力与 UI：保持 `AppMode='local'`，新增可选能力 `remoteConnection` 与 `ownPlanSync`（与云端现有 `sync` 能力区分）；动态连接、绑定、同步与维护状态只由 `SyncPort` 提供；未绑定界面行为不变；沿用 `useState` 视图切换与 `tripatlas:back`，不引入路由；同步入口在设置内，计划页只显示同步状态与冲突入口；新增轻量登录、绑定预览、同步状态、设备管理、冲突列表与解决页面；纯视图模型与错误码文案放入不依赖 React/MUI 的共享模块，设计 token 以 CSS 变量共享，不抽共享 MUI/React 组件；不引入 `@tripatlas/ui/online`、MUI、Emotion 或 react-router；数据变更刷新与维护只读接入。已实现 `packages/core/src/sync/localSyncView.ts`（纯视图模型/共享文案）、`SyncCenterView.tsx`、`SyncConflictsView.tsx`、`PlanSyncStatusBar.tsx`、`SettingsView.tsx` 入口与 `WorkspaceApp.tsx` 返回键视图切换；`apps/mobile/src/styles.css` 定义同步 CSS 变量令牌。
- [x] 触发时机：回前台、网络恢复、手动触发、绑定与解绑后；不做常驻后台同步；网络状态只经 `PlatformAdapter`。`apps/mobile/src/syncTriggers.ts` 监听 Capacitor App 前后台与 `PlatformAdapter.subscribeOnline`，仅在已连接登录且兼容时触发；手动同步与绑定后首次同步由同步中心调用 `SyncPort`，无定时器与后台常驻任务。
- [x] 构建约束：ESLint 禁止导入规则（禁 `@tripatlas/ui/online`、MUI、Emotion、react-router，移动端不直接依赖 `packages/sync`）加移动端构建产物扫描与 chunk 大小预算。`eslint.config.js` 已覆盖 `apps/mobile/src` 与 `packages/ui` 本地壳/根入口；`apps/mobile/scripts/check-build.mjs` 在 `npm run build` 中扫描禁用依赖痕迹并限制单 JS chunk 1.3MB、总 JS 1.6MB、总 CSS 128KiB。
- [x] 测试与设备冒烟：`apps/mobile/scripts/sync-https-smoke.mjs` 启动可配置 HTTPS 测试服务端（production 模式后端 + 测试证书 TLS 终止代理，临时数据目录与随机端口，为两设备分配独立代理端口按设备模拟断网）与双模拟器第二端，34 项检查全部通过：登录不改变远端、首次绑定预览/确认、第二端换机拉取与 409 过期重预览、断网修改恢复收敛、并发冲突在双端可见并由界面选择候选解决、解绑后本地可用且远端保留、备份恢复后为未绑定空间；不把测试地址写入正式包。测试 CA 仅放 debug-only 资源与 `scripts/fixtures/`（release 不包含），Android 17 访问 `10.0.2.2` 所需 `ACCESS_LOCAL_NETWORK` 仅声明于 debug manifest 并由冒烟脚本授予；`device-smoke.mjs` 同时校验 `TriAtlasSyncHttp` 插件注册，`npm run verify` 的移动端单测与构建产物扫描通过。

### 8. 安全、配额与运维

- [x] 请求体、JSON 深度、批量、单条与 blob 预检；按 IP、设备与账号限流；blob 暂存配额；计划实体数量上限；设备数上限。
- [x] 剩余配额与认证加固：单计划/账号日志数上限、快照大小上限（`max_snapshot_bytes` 已在 `checkpoint.ts` 强制校验并由 `sync-checkpoint.test.ts` 覆盖回滚）、`scrypt` 异步与进程内并发闸门（上限 2）、登录失败窗口计数与锁定（`AUTH_LOGIN_MAX_FAILURES`/`AUTH_LOGIN_LOCK_MS`/`AUTH_LOGIN_FAILURE_WINDOW_MS`）、账号不存在时固定 dummy 哈希校验与统一锁定响应以消除时序/存在性枚举（`auth-hardening.test.ts`）。单计划/账号日志上限已由 `syncMaxOpsPerPlan` 与库配额 `max_ops` 在命令层/推送预检强制。
- [x] 生产 TLS 强制：`/api/auth*` 与 `/api/sync*`（含 blob）非 HTTPS 返回 `403 HTTPS_REQUIRED`；`TRUST_PROXY` 精确跳数配置。
- [x] TLS 部署与 PostgreSQL SSL：Caddy/Nginx 终止 TLS 的受支持拓扑、应用仅监听私有地址或回环、代理层 HSTS、移动端调试 CORS 来源 `https://localhost` 的部署文档（`docs/sync-deployment.md`）；PostgreSQL SSL 证书校验已改为 `rejectUnauthorized: true`（`postgresSslConfig`，CA 通过 `NODE_EXTRA_CA_CERTS` 配置），`instance/lock.ts` 实例锁连接同步校验；`auth-hardening.test.ts` 覆盖配置，实际 PostgreSQL TLS 连接测试需 `TEST_DATABASE_URL`。
- [x] Blob 通道安全（设备凭证）：解析前鉴权与配额；MIME 白名单、禁 SVG/HTML；`X-Content-Type-Options: nosniff`；非图片强制 `Content-Disposition: attachment`；文件名不拼响应头；下载校验计划引用、账号归属与未清除状态。
- [x] Blob 安全收尾：核查 `sync_blobs` 全局 SHA-256 去重与暂存错误在跨账号场景下不泄露存在性；Web 会话上传端点与命令层附件登记端到端测试（见第 6 节）。`sync-blob-security.test.ts` 验证不同账号无法下载未引用/他账号 blob、相同内容上传返回统一 201、暂存校验错误对已知/未知 SHA 一致、会话上传 + `attachment.add` + 内容下载 + 跨账号 403 + `attachment.delete` 后 404 的端到端链路。
- [x] 日志与审计：HTTP 请求/错误日志白名单字段与脱敏（route 兜底、reason 脱敏、无 detail/stack/正文/令牌）；配额拒绝审计 `sync.quota.denied`；设备注册/撤销/封禁/恢复、命令应用、绑定、回填、彻底清除等审计接入。
- [x] 日志与审计收尾：探针与 logcat 纳入扫描（`findSensitiveLogLeaks`/`logPrivacy.test.ts` 扫描移动端与 Java 源码、`device-smoke.mjs` 扫描 logcat、发布密钥扫描含同步设备凭证）；审计覆盖清单、只增不改与 `AUDIT_RETENTION_DAYS` 保留期说明、只记录元数据的可观测性边界已记录在 `docs/sync-operations.md`。
- [x] 运维演练与性能：定期备份恢复演练与同步一致性恢复演练（备份恢复 dry-run、`blob/reconcile` dry-run、`health-cli`、`projection-cli` 已存在）；可观测性指标只记录延迟、数量、字节、错误码，不记录内容；SQLite 与 PostgreSQL 大数据量性能验证（大计划、多版本、大量账单、多设备并发）。已补充 `docs/sync-operations.md` 演练/审计/指标边界与 `sync-scale.test.ts` 多设备规模基线（SQLite 约 0.6s 通过；PostgreSQL 用例在 Docker `postgres:16-alpine` 实测约 2.4s，低于 20s 宽松门限）。
- [x] 全量验证：`npm run verify`、服务端 PostgreSQL 测试、Android 构建、双 SQLite 驱动测试与设备冒烟。已完成：`npm run verify` 通过（含 typecheck、lint、runtime 校验、core/local-data/sync/ui/mobile/server/web 测试、release/start 测试与 hygiene）；服务端 PostgreSQL 全量测试通过（51 文件/378 用例，`TEST_DATABASE_URL` 指向本机 Docker PostgreSQL 16，修复并提供 `010_plan_expense_revision_bigint.pg.sql` 使 `plans/expenses.revision` 使用 BIGINT）；Android debug 构建（`npm run android:assemble --workspace=@tripatlas/mobile`）通过；单机设备冒烟 43 项与双端 HTTPS 同步设备冒烟 34 项均通过。

## 完成判定（最终验收清单）

以下为同步首版验收条件，已完成核对（任务进度与验证记录见实施清单、`README.md` 与 `docs/`）。

- [x] 不登录的本地 App 与当前行为一致，断网可完整使用。
- [x] 仅登录不会上传、下载或改变本地空间；绑定确认文案完整说明明文与合并规则。
- [x] 只有符合资格的自有单人计划进入同步库；含协作者或公开分享的存量计划仅在线使用；已同步计划的旁路路由全部被服务端拒绝。
- [x] 首次绑定使用预览令牌；确认时基线变化会返回 409 并重新预览；同 ID 分叉按规则合并，`local-owner` 正确映射，同名不同 ID 保留两份，无静默删除。
- [x] 绑定后 Web、旧设备与新手机对自有计划、匿名成员、行程版本、账单、附件的修改最终收敛一致；并发冲突三端可见可解决，候选不丢失。
- [x] Web 对已绑定计划的无基线写入被拒绝；409 候选可查看并解决；未同步计划的登录、协作、分享接口不回归。
- [x] 版本不可变，阶段更新生成派生版本；草稿、AI、MCP、冻结分享按版本 ID 工作且不回归。
- [x] 退出登录、切换账号、解除绑定、设备撤销、备份恢复、清空数据、Android 系统备份均不会误删、误传或泄漏数据；文案区分空间级“绑定”与计划级“入同步库/已同步计划”，说明退出登录后同账号重登的设备凭证恢复方式与离线解绑时未发送操作的去向；离线与解绑设备及历史备份的清除例外有明确告知，首版彻底删除文案仅指整计划在线清除。
- [x] 服务端恢复旧备份、日志回退、游标超前、彻底删除、blob 丢失或损坏均有可验证处理；客户端不会静默丢弃已确认修改。
- [x] Android 未绑定时的界面与行为与当前一致；绑定相关界面只经 `SyncPort` 与 core 端口，计划级只读与可执行操作由 core 返回；不引入 MUI、Emotion、react-router 或 `@tripatlas/ui/online`，本地 UI 不直接依赖 `packages/sync`，构建产物扫描与 chunk 大小预算通过。
- [x] 本地 Node SQLite、Android 两套 SQLite 驱动、PostgreSQL、Android 构建与设备冒烟全部通过；`npm run verify` 通过。

## 后续单独设计

以下能力不在本次同步首版范围内，待后续单独设计并接入同一账号计划库：

- [ ] 多账号共享计划的离线副本与同步：邀请、账号成员绑定、角色变更、所有权转移、权限收回事件与本地清理。
- [ ] 公开分享链接、冻结版本与同步计划删除、回收站、彻底删除的完整关系；同步后转协作或共享。
- [ ] MCP 与平台 AI 对已同步计划的正式写回接入；平台管理与超管操作审计接入计划库投影。
- [ ] 账号自助注销（首版先有运营处置 runbook）、服务端迁移与合并、跨实例数据导出导入。
- [ ] 多本地空间管理与同账号多空间策略；后台同步；PC 桌面客户端与 iOS 客户端。
- [ ] 端到端加密（首版明确不做，服务端与备份可见明文）。
- [ ] 在线无停机回填与双写、多应用实例与共享限流、单条实体物理清除、回收站自动过期、blob 断点续传与流式分块、本地数据库加密。

## UI 架构与后续安排

### 架构结论

同步首版保持 Android 与 Web 两套 UI 壳不合并：Android 保持纯 React + `.ta-*` 的本地壳与 `AppMode='local'`，不引入 `@tripatlas/ui/online`、MUI、Emotion 或 react-router；Web 保持 `@tripatlas/ui/online` + MUI + `OnlineServices`。两端共享领域核心（`@tripatlas/core`）、core renderer、纯视图模型、错误码文案映射与设计 token；同步内核 `packages/sync` 只由服务端与本地数据层使用，UI 不直接依赖。不要求 Web 在本次全量迁移到核心服务端口；UI 壳层是否收敛留到同步稳定后的决策门。

同步首版内的 UI 约束已归入实施清单第 5、6、7 节。

### 同步完成后的剩余工作

同步首版已完成；以下 UI 剩余工作按对账后的缺口逐项完成，每项完成后更新本清单。实施清单已覆盖的 UI 工作不重复实现，未满足的验收条件先补齐。

- [ ] 对账并收窄清单：核对实现与 `README.md`、`AGENTS.md`、`TODO.md` 及 `docs/`，去除已完成或重复条目，修正与最终接口不一致的描述；确认移动端同步 UI、数据变更刷新、Web 冲突界面、ESLint 禁止导入与构建产物扫描确已落地。
- [ ] 清理已完成改造文档：复核 `docs/version-immutability.md`、`docs/unified-data-model-migration.md`、`docs/local-backup-compat.md`、`docs/android-local-data.md` 等记录已完成改造的文档，仍有长期约束的合并进 `docs/sync-design.md` 或 `AGENTS.md`，其余删除。
- [x] 本地行程预览迁移到 core renderer 与共享 trip view model（基于最终不可变版本模型），抽取共享设计 token；地图组件暂不强行统一。
  - [x] 在 `@tripatlas/core/renderer` 提供不执行运行时、不挂地图的共享静态预览产物与预览视图模型，在线渲染桥复用同一实现。
  - [x] 本地行程页与草稿预览改用共享静态渲染器，保留阶段展示与本机 `TripMap`，移除手写 `TripPreview` 及旧样式。
  - [x] 抽取共享 shell 设计 token 并在本地壳根节点注入，移动端样式改用共享 CSS 变量。
  - [x] 补充预览迁移测试，确认本地渲染与 core renderer 同源、无运行时脚本且未绑定界面不变。
- [x] 若同步实现尚未满足：本地 UI 仅依赖 core 服务接口与 `AppServices`，`createWorkspaceApp` 留在组合根内；以架构目标为准，不为了类型名称做无行为收益的重构。
- [x] 核对两端冲突视图模型与错误码文案是否共享或语义一致；不足则抽到不依赖 React/MUI 的共享模块。
  - [x] 在 `packages/core/src/sync/` 统一错误描述与候选值安全展示辅助，两端冲突页复用。
  - [x] 统一 `canResolve` 处理、错误兜底与刷新行为，补充 core 与两端 UI 语义一致测试。
- [ ] 更新本地 UI 测试与设备冒烟选择器（如 `.ta-plan-title`、备份/恢复文本域），覆盖未绑定、已绑定、维护只读与冲突刷新场景，确保未绑定行为不变。
  - [x] 扩充本地同步 UI 测试，覆盖未绑定、已绑定、维护只读、`data-changed` 刷新与冲突自动刷新。
  - [x] 抽取 `device-smoke` 与双端 HTTPS 冒烟共用选择器及单测，增加设置页恢复文本域、同步入口与备份预览文本域校验。
  - [x] 更新双端 HTTPS 同步冒烟断言，补充服务端维护窗口同步失败与恢复后同步、冲突页回前台自动刷新验证。
- [ ] 完整回归：同步验收用例、`npm run verify`、移动端构建与产物扫描（不含 MUI/Emotion/react-router/online，满足 chunk 大小预算）、Android 构建与设备冒烟。
  - [ ] `npm run verify`
  - [ ] 移动端构建与产物扫描（含 chunk 与 CSS 预算）
  - [ ] Android debug 构建
  - [ ] 单机设备冒烟与双端 HTTPS 同步冒烟

### 壳层收敛决策门（同步完成后，不纳入本次承诺）

- [ ] 仅在同步阻断项全部通过且产品明确需要时，评估是否用轻量响应式共享 UI 承接两端通用流程；不把 MUI 壳搬入 Android，不在同步首版预留迁移中间态。
- [ ] 若不收敛，长期保持“共享核心与纯渲染 + 两个薄壳”为最终形态。

### 本方案明确不做

- [ ] 不在首版把 Android 迁到 MUI/online UI，也不强制统一 `OnlineServices` 与核心服务端口全部方法。
- [ ] 不让本地 UI 直接依赖 `packages/sync`、操作信封或合并引擎，不在本地壳引入路由或后台常驻同步。
- [ ] 不提前为 PC 桌面端、iOS、多本地空间或多账号共享离线副本预留空壳。
