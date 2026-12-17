# TODO

本文件记录尚未完成的工作与后续设计边界。产品定位、配置与验证命令见 [README.md](README.md)，实现约束见 [AGENTS.md](AGENTS.md)。

## 账号计划库与跨设备同步

共享同步内核（`packages/sync`）与设计文档（`docs/sync-design.md`）已完成；服务端、本地数据层、Web 与移动端接入尚未开始。

目标：本地 App 不登录也能完整离线使用；Web 端登录自托管服务端后直接使用账号计划库；本地登录后必须显式确认“合并此空间并开启同步”，才成为账号计划库的完整离线副本。绑定后 Web、绑定设备与新手机围绕同一账号计划库双向同步，离线修改联网后收敛，并发冲突保留候选并可显式解决。首次合并按计划 ID 取并集：本地独有上传、账号独有下载、同 ID 走合并规则、同名不同 ID 保留两份，不按名称匹配，不因缺失删除。

首版同步单位为“仅本人可同步计划”：账号自有、除 owner 外无任何账号关联成员、无有效邀请、无存活公开分享链接的计划，包含匿名旅行同伴。含协作者或公开分享的存量计划保持在线专用，不进入同步库。多账号共享计划、邀请、公开分享、所有权转移、MCP 与平台管理接入留到后续阶段。服务端需要读取明文数据供 Web 使用，首版不做端到端加密。

### 范围与不变量

1. 登录、连接服务端不改变本地空间；只有显式确认绑定才建立同步关系。
2. 本地空间 ID 仅属于本机，不上传；计划与实体 ID 全局唯一且创建后不变；同账号库内同 ID 按 fork 合并处理，不同账号或实体类型才拒绝。
3. 备份不包含绑定关系、设备身份、凭证、游标、待发操作、已应用回执和冲突缓存，也不含真实账号 ID；恢复后成为未绑定的本地独立空间。
4. 退出登录只暂停同步，本地副本继续可读写；切换账号不能把原空间或旧发件箱推给新账号。
5. 解除绑定保留本地数据，远端计划库保留；本地删除与删除远端分开确认。
6. 普通删除进入回收站并保留墓碑；彻底删除必须在线二次确认，不能随绑定、退出、恢复或过期自动发生。
7. 一个本地空间最多绑定一个账号计划库；一个账号计划库在一台设备上最多对应一个本地空间。
8. 用户命令可因业务规则拒绝；远端操作物化必须接受所有合法并发状态，不因本地唯一约束、界面规则或“不能删当前版本”丢操作。
9. 待发操作和冲突候选都属于本地读模型的一部分，不能被拉取或快照静默覆盖；任何已确认修改不能在日志回退时静默消失。

### 实施清单

#### 1. 范围、能力矩阵与文档

- [x] 新增同步设计文档：身份模型、三状态机、绑定协议、操作/游标/ack、合并与冲突、删除与清除、权限矩阵、失败恢复、威胁模型、备份恢复 runbook（见 `docs/sync-design.md`）。
- [x] 定义“仅本人可同步计划”资格条件：未删除；`owner_user_id` 为当前账号；存在且仅存在一个 active owner 成员并与账号绑定；不存在其他 `user_id` 非空的成员行（含已 `left` 的历史账号成员）；无未完成邀请（未过期且未用尽）；无未撤销的公开分享链接；匿名成员允许。
- [x] 定义“计划类型 × 路由 × 能力”矩阵：未同步计划保留现有协作与分享；已同步计划由服务端中心守卫拒绝邀请创建与接受、账号成员变更、所有权转移、公开分享创建、旧 `/api/sync` 推送和直接票据写入。匿名成员资料由命令层编辑；临时草稿与生成任务可保留，正式采纳必须走命令层，否则首版对已同步计划禁用采纳入口。
- [x] 更新用户文案：空间级“绑定”与计划级“入同步库/已同步计划”的术语区分；绑定确认（上传整个本地空间、服务端和备份可读明文、无 E2EE、下载账号库全部计划、同名不同 ID 保留两份、不因缺失删除、并发冲突保留候选、预计体积与配额）；登录不上传；退出、解绑、清空、恢复、移除本机副本的区别；退出登录后同账号重登的设备凭证恢复方式；离线解绑时未发送操作的去向与界面告知；设备撤销不自动抹除本机；首版彻底删除仅指整计划在线清除，以及离线与历史备份的例外。
- [x] 更新 `README.md`、`AGENTS.md`、`TODO.md`：修正“App 不向远程 TriAtlas 服务发请求”“本地模式只有三个能力”“同步不进入本地模式”等旧约束，写入新的能力模型与验证要求。
- [x] 定义协议版本、合并规则版本、最低客户端版本、错误码与用户提示映射（`PREVIEW_STALE`、`BASELINE_REQUIRED`、`CONFLICT`、`CURSOR_AHEAD`、`DEVICE_REVOKED`、`PLAN_PURGED`、`ORPHANED_BY_PURGE` 等）；错误码文案与冲突视图模型放入不依赖 React/MUI 的共享模块，保证两端语义一致。

#### 2. 规范实体模型与共享同步内核

已新增纯 TypeScript 内部包 `packages/sync`（`@tripatlas/sync`），由客户端与服务端共用，不复用现有 `/api/sync`；UI 不直接依赖该包。

- [x] 定义唯一规范实体 schema 与逐字段映射：计划（字段组、金额分与元、空值与缺省）、成员同步档案（显示名、顺序、匿名成员角色与状态）与账号链接（`user_id`、owner 角色、联系方式）分离、行程版本（含 phases，不可变）、账单修订（固化金额、币种、汇率、`amount_cny`、付款人、参与人、`shares`、附件 ID 集）、附件元数据与 blob 哈希、生命周期与墓碑（规范实体与寄存器 schema 已在 `packages/sync` 实现；旧业务表的逐字段映射由后续章节接入）。
- [x] 同步 ID 生成器：新 ID 用 UUIDv7/ULID 加 `crypto.getRandomValues`，不依赖安全上下文 `randomUUID`；旧 ID 保留。
- [x] 定义操作信封：协议与合并规则版本、账号库 ID、计划 ID、操作 ID、副本 ID、副本序号、因果上下文（裁剪版本向量与压缩前沿）、Lamport 深度、计划内 `actorMemberId`、寄存器与字段组、显式 delta（区分清空与未改）、载荷哈希；时间只作展示。
- [x] 定义因果与排序规则：副本内序号、依赖闭合、Lamport 深度；服务端按账号库行锁分配 `library_seq`；并发判断与确定性拓扑线性化（Kahn，就绪集按 `(lamport_depth, op_id)` 取最小），不使用不具传递性的两两比较器（因果上下文与线性化内核已实现；服务端 `library_seq` 分配在后续章节接入）。
- [x] 实现合并规则：
  - [x] 计划资料按字段组；软删除与恢复为独立生命周期寄存器，与编辑并发时保留双方。
  - [x] 成员按 ID 合并；匿名成员显示名、顺序、非 owner 角色可离线修改；账号关联、owner 角色、账号成员状态、所有权不由客户端离线修改；允许并发重名与同序号。
  - [x] 行程版本不可变、按 ID 并集、展示号仅展示；`plans.active_version_id` 为唯一生效指针寄存器；删除是墓碑寄存器，与并发激活冲突时保留版本与指针候选。
  - [x] 账单按整体修订合并，候选修订 ID 为创建操作 ID，整数 `revision` 仅投影；禁止跨修订拼接和物化时重算分摊；删除与恢复同编辑并发时保留双方。
  - [x] 附件元数据不可变，内容按 SHA-256 引用；附件归属只存在于账单修订的附件 ID 集，`receipts_json` 由投影派生；附件增删不推动账单修订。
  - [x] 回收站、彻底删除与 purge 水位；已彻底删除实体上的旧操作返回 `ORPHANED_BY_PURGE`，不得复活。
- [x] 定义冲突：同一寄存器中未被因果后代覆盖的活跃候选；两个及以上并发候选即冲突；冲突键为寄存器路径加有序候选 ID 集哈希；解决操作声明目标寄存器、精确候选集、选定值或候选并因果依赖全部被解决候选；并发解决或解决后再编辑重新冲突，永不丢候选。
- [x] 实现 `SnapshotForkMerge`：缺失不等于删除；同 ID 比较规范化内容哈希，相同无操作，不同生成与账号库全部存活候选并发的 fork 候选；本地回收站对服务端存活保留双方；确定性基线操作 ID 由绑定会话与实体派生。
- [x] 定义首次绑定 fork 的 `local-owner` 映射：本地占位主体不上传；本地独有计划的 owner 成员保留 ID，服务端投影绑定账号；同 ID 分叉已有服务端 owner 时，把本地 owner 在所有候选中的引用（付款人、参与人、分摊、`created_by`、成员列表）重映射到服务端 owner 成员 ID，不产生第二个 owner。
- [x] 定义快照与检查点：`library_seq`、epoch、各副本压缩前沿与稀疏已应用集、purge 水位、冲突候选、墓碑、合并规则版本；离线过久后引导快照并只重放未被前沿覆盖的待发操作（内核 `MergeSnapshot` 为合并层切片，`library_seq`、epoch 与逐操作历史由后续传输与检查点封装携带）。
- [x] 单元与性质测试：随机排列、重复与乱序投递、因果依赖、字段组并发、删除与编辑、指针并发、解决后再并发、fork 合并、缺失不删除、purge 后重放、旧 epoch 回执，全部验证收敛与确定性（`packages/sync` 当前 9 套 132 项；真实 SQLite、PostgreSQL 与端到端测试在后续章节补齐）。

#### 3. 服务端基础设施前置

- [x] 迁移器加固：每个迁移文件在事务内执行；PostgreSQL advisory lock 防并发迁移；已应用迁移 checksum 校验；SQLite 表重建流程；失败回滚或进入明确维护态。
- [x] 事务穿透：所有仓储与服务接受当前事务句柄，或驱动在已有事务上下文内使用 `SAVEPOINT`；禁止在事务内重新从根连接构造仓储；SQLite 写事务内不做文件或网络 IO；多计划写入固定锁顺序；补 SQLite 与 PostgreSQL 嵌套事务、整体回滚、无死锁测试。
- [x] 修复现有竞态：`nextVersionNo` 的 `MAX+1`、票据更新不按 revision 条件、邀请接受在事务外算 `nextSeq`、`setPhases` 非事务、PostgreSQL 序列化失败无重试。
- [x] 服务端单实例约束：SQLite 单进程；PostgreSQL 使用数据库租约或咨询锁，拿不到锁拒绝启动或只读，禁止首版多实例同时分配序号。
- [x] 实例与 epoch：在数据库外控制文件保存 `instance_id` 与单调 `epoch`，数据库内只存镜像校验值；启动比对并持锁。提供受控恢复 CLI：停写 → 恢复数据库、blob 与 manifest → `epoch = max(控制值, DB 值, 备份值) + 1` → 撤销全部会话、设备凭证与 MCP 令牌 → 轮换分享令牌盐 → 写审计 → 启动。不接受裸拷贝数据目录。
- [x] 服务端备份：数据库、blob 与票据文件、密钥与控制元数据 manifest 一致备份；恢复前校验缺失与损坏及哈希；消除 `docker/backup.sh` 只备份数据库的限制。
- [x] 旧 `/api/sync` 与 `sync_mutations`：制定旧同步路由退役方案（明确 `410` 或删除）与测试迁移；`sync_mutations` 在四处幂等调用全部迁移前不能删除（见 `docs/legacy-sync-retirement.md`）。

#### 4. 统一数据模型与附件、票据

- [x] 本地与服务端同步追加迁移（SQLite 与 PostgreSQL 分别处理表重建）：解除 `(plan_id, version_no)` 唯一约束；版本增加展示顺序、墓碑、`derived_from_version_id`；单一 `plans.active_version_id`，`is_active` 改为派生或移除；成员拆分同步档案与账号链接；`receipts` 统一为附件模型并支持文件名、哈希、大小、墓碑；`expenses.receipts_json` 改为派生投影；明确旧数据中 `importLevel` 为空时的逐字段映射或拒绝规则（规范寄存器要求非空 `importLevel`）。映射与拒绝规则见 `docs/unified-data-model-migration.md`。
- [x] 服务端投影契约逐列定义：`search_text` 完整公式、`public_roster_json`、分享缓存失效（计划资料与成员变化时不能只按版本 ID 缓存）、管理员读模型、`owner_user_id`、`revision` 等由共享合并引擎确定性派生（见 `docs/projection-contract.md` 与 `packages/sync/src/projection.ts`）。
- [x] 版本不可变改造：`setPhases` 改为创建新派生版本并切换生效指针；草稿、AI、MCP、分享全部改用 `version_id`（数字版本号仅展示与兼容映射）；冻结分享按 ID 读取墓碑版本；彻底删除前处理未撤销冻结分享、草稿基线和已采纳引用，或让冻结分享保存独立内容快照（见 `docs/version-immutability.md` 与 `purgePreflight.ts`）。
- [x] 草稿采纳改为单事务、幂等：声明草稿 → 创建确定性版本 → 生效指针操作 → 审计；并发与重试不重复落版本；生效指针并发切换保留冲突候选。
- [x] 统一 blob 存储：内容键为 SHA-256，写入采用临时文件 → 校验大小与哈希 → fsync → 原子重命名；上传暂存绑定账号库、计划、上传者与过期时间并预留配额；数据库提交是唯一切换点（见 `docs/blob-storage.md` 与 `apps/server/src/blob/**`）。
- [x] 旧票据与本地附件迁移：对账 `receipts` 与 `expenses.receipts_json`，处理绝对 `storage_path`、缺失或损坏文件、旧 `/api/receipts/:id` URL 兼容映射；本地旧附件文件按需或分批计算哈希转为 blob，不原地覆盖，崩溃可续跑（`blob/reconcile.ts`、`blob/cli.ts`、`local-data/blobMigration.ts`）。
- [x] 本地备份兼容：旧 `formatVersion: 1` 长期可导入（校验大小并计算哈希，剥离账号 ID，清同步状态）；新格式若升 v2 必须保留 v1 导入；按需下载附件在备份前补齐内容，或 v2 显式记录“元数据有、内容未下载”，不能默认报错（见 `docs/local-backup-compat.md`）。
- [x] 测试：迁移失败注入、双驱动迁移等价、版本不可变与 `setPhases`、草稿并发采纳、冻结分享删除与清除、票据对账、blob 原子写入、旧备份恢复（覆盖：`db-transactions-migrations.test.ts`、`dual-driver-equivalence.test.ts`、`version-immutability.test.ts`、`drafts.test.ts`、`blob-storage.test.ts`、`unifiedModel.test.ts`、`workspaceApp.test.ts`）。

#### 5. 本地数据层与核心命令

- [x] 本地 SQLite 追加迁移：绑定关系、副本身份、绑定代次、发件箱、已应用操作、ack 回执、游标、冲突与解决状态、快照元数据、blob 缓存与下载状态；同步表与业务表同库（`localSchema.ts` 迁移 v3 `sync_state`：`sync_binding` / `sync_replica` / `sync_cursor` / `sync_outbox` / `sync_applied_ops` / `sync_ack_receipts` / `sync_conflicts` / `sync_blob_cache` / `sync_snapshot_meta`）。
- [x] 拆分三套清单：`BACKUP_TABLES/BACKUP_COLUMNS`、`SYNC_TABLES`、`RESET_TABLES`；同步元数据不进入 `meta`；`clearAll`、`importSnapshot`、`WorkspaceService` 与 `DataService` 两条清空入口统一清同步表。
- [x] 备份导出剥离账号 ID：`plan_members.user_id` 导出为空，`plans.owner_user_id` 导出为本地占位或由 owner 成员重推；历史 v1 备份导入时再防御性剥离。业务表不存真实账号 ID，`created_by` 统一为计划内成员 ID。
- [x] 关闭 Android 系统备份：`allowBackup="false"`，并配置 `dataExtractionRules` 与 `fullBackupContent` 排除云备份和设备迁移；迁移前 `VACUUM INTO` 副本移入 `no_backup` 目录并纳入清理；`TriAtlasSecure` 凭证按实例与账号命名空间隔离，退出与解绑只清同步凭证，不误删 AI Key；清理动作同步落盘（见 `docs/android-local-data.md`）。
- [x] 引入操作者上下文：未绑定空间操作者为计划本地 owner 成员；`local-owner` 仅作 `user_id` 与 `owner_user_id` 占位；绑定后按计划映射账号到成员；`planService`、`itineraryService`、`memberService`、`buildSummary().my_role` 不再写死 owner。计划级可执行操作与只读状态由 core 根据同步状态和角色返回，UI 只消费结果，不复制资格矩阵；服务端仍是最终守卫（`core/services/operatorContext.ts`、`PlanSummary.access`、本地迁移 v4 `sync_member_links`/`read_only`、`createSqliteOperatorBindingProvider`、移动端注入；测试 `core/test/operatorContext.test.ts`、`local-data/test/operatorBinding.test.ts`）。
- [x] 命令与物化分离并统一事务：绑定空间写入走“命令校验 → 生成操作 → 共享合并引擎物化 → 写发件箱”，同一 SQLite 事务；业务写入、草稿采纳、模板实例化、导入等组合命令不得拆成多个独立事务（`local-data/src/boundCommands.ts` 的 `createSqliteBoundCommandRunner` 在同一事务内加载基线、叠加待发操作、调用 `authorOp`/`authorResolution`、写 `sync_outbox` 并物化投影；核心草稿采纳/拒绝、模板实例化、导入均收敛为单个事务，`existing` 事务存储复用嵌套写入；测试 `local-data/test/boundCommands.test.ts`、`local-data/test/combinedCommands.test.ts`）。
- [x] 本地读模型采用“服务端已应用基线 + 待发操作覆盖层”：待发操作参与冲突推导；收到 ack 后移出发件箱并写回执；永久拒绝的操作进入隔离区，其依赖操作重定位或隔离，不阻塞整个发件箱；维护只读状态与同步状态由核心读模型暴露给 `SyncPort`，UI 不自行推导（`sync_merge_state` 迁移 v6 基线 + `sync_outbox` 覆盖层投影/冲突；`applyAck` / `applyAcks` 推进基线、写 `sync_applied_ops` 与 `sync_ack_receipts`、永久拒绝按因果依赖传递隔离；`LocalSyncReadModelPort` 在 `core/src/ports/sync.ts` 暴露绑定、维护只读、状态、游标、冲突与计划摘要）。
- [x] 绑定后可离线编辑范围：计划资料、字段组、回收站；匿名成员新增、显示名、顺序、非 owner 角色、软删除；新建、导入、采纳新版本并自然生效；账单新建、整修订、软删除与恢复；附件添加、墓碑、按需下载。服务端独占：账号绑定、owner 角色、账号成员状态、所有权转移、邀请、公开分享、永久彻底删除；显式切换生效版本与删除版本首版仅在线（core 操作者上下文对 `planService` / `memberService` / `itineraryService` / `expenseService` / `attachmentService` 统一守卫，绑定空间禁用转让、分享、版本删除及账号成员修改；服务端路由级守卫在 §6 落地；测试 `local-data/test/operatorBinding.test.ts`）。
- [ ] 维护闸门与文件安全：备份、恢复、清空、绑定与解绑、迁移持独占权，取消并等待在途同步；维护期间 UI 只读；写响应落地前校验绑定代次；附件与 blob 使用 staging 加原子重命名，提交后 GC，启动时对账清扫；GC 计入墓碑、冲突候选和发件箱引用。（已完成：本地 `sync_maintenance`（迁移 v5）与 `createSqliteMaintenanceCoordinator`、`packages/core` 备份/恢复/清空接入独占闸门、维护期操作者只读、在途同步取消并等待、启动清理遗留维护标记与临时文件、绑定代次校验 helper、移动端接入；待补：同步协调器接入后的绑定/解绑/迁移独占与 GC 引用计数；测试 `local-data/test/maintenance.test.ts`。）
- [ ] 测试：真实 Node SQLite 驱动与 Android community/原生回退两驱动覆盖迁移、事务回滚与无死锁、并发命令与同步应用、备份导出无账号 ID 与同步状态、恢复与清空全清、绑定态导出后再导入、旧库升级、附件崩溃恢复。

#### 6. 服务端计划库、命令层、回填与 Web

- [x] 服务端迁移：账号计划库、计划资格与绑定状态、设备凭证、操作日志（带行锁计数器的 `library_seq`）、幂等与拒绝回执、快照、冲突、配额、purge 墓碑、库级 epoch、blob 元数据；SQLite 与 PostgreSQL 兼容。
- [x] 设备凭证：独立于 Web 会话；高熵随机令牌只返回一次，库中存哈希；支持列表、撤销、轮换、每账号上限；Web 登录会话一次性换取设备凭证；同步端点只认设备凭证。改密、管理员重置密码、封禁、恢复备份撤销全部会话、设备凭证与 MCP 令牌；Web 退出只撤销当前会话。
- [x] 运行期资格闸门：所有写路由与服务入口按计划查绑定标记；已绑定计划只允许命令层写入，旧路由返回 `PLAN_BOUND_COMMAND_ONLY`；绑定前已签发邀请在绑定时作废或接受时拒绝；旧 `/api/sync` 禁止修改；新增路由必须过统一守卫，采用白名单而非逐条黑名单。
- [x] 服务端命令层：资格、权限、schema、基线校验 → 生成操作 → 分配 `library_seq` → 追加日志 → 共享合并引擎物化 → 投影旧表与读模型 → 审计 → 幂等回执，同一事务；每操作独立事务，批次互不回滚；写审计记录操作者成员、设备、操作类型，不记录载荷正文。
- [x] 物化投影：计划、成员、版本、账单、附件与票据、搜索文本、花名册、分享缓存、管理员读模型由合并引擎确定性派生；提供从操作日志与快照全量重建投影的 CLI 与一致性校验。
- [ ] Web 写路径改造（已绑定计划）：
  - [ ] 计划创建、资料字段组修改、回收站与恢复（已完成：移除 `onlineApi.updatePlan` 的 GET 合并读改写，已绑定计划 update/delete/restore 经命令层回落，commit 38b092a；待补字段组修订令牌）；禁止无基线覆盖；移除 `onlineApi.updatePlan` 的 GET 合并读改写。
  - [ ] 匿名成员添加、修改、顺序与角色、软删除；账号成员与所有权写路径对已绑定计划关闭。
  - [ ] 版本创建、派生阶段版本、在线切换生效指针、删除墓碑；创建带 `expected_active_version_id`，阶段带 `base_version_id`。
  - [ ] 账单创建、整修订修改、删除、恢复；携带基线修订令牌，不读当前行套补丁。
  - [ ] 附件上传与墓碑删除走命令层，不直接改 `receipts_json` 或账单 revision。
  - [ ] 草稿采纳、AI 采纳走命令层；MCP 与平台 AI 正式写回首版对已绑定计划关闭并写入 TODO，临时草稿生成可保留。
- [ ] Web 基线令牌与冲突（已完成部分，commit 38b092a：`ApiError` 透传 `details`、409 候选与解决端点、共享冲突视图模型、冲突列表/解决页 `/plans/:planId/conflicts`；待补字段组修订令牌与计划页入口链接）：保留 `revision`，新增不透明 `base_revision_id` 与字段组修订令牌；已绑定计划缺少基线返回 `400 BASELINE_REQUIRED`；`409 CONFLICT` 的 `details` 携带冲突 ID、候选完整内容、当前修订与解决端点；`ApiError` 透传 `details`；Web 增加冲突列表、解决界面与刷新机制，冲突视图模型与文案消费共享纯模块（不依赖 React/MUI），与本地端语义一致。
- [ ] 历史回填与切换（已完成服务端：`backfill.ts`、`backfill-cli`、票据转 blob 与哈希报告、迁移 008 暂存、`sync-backfill.test.ts`，commit 8343830/d0a62df/2a8577b；维护窗口停写切换与演练待补）：维护窗口停写，只回填符合资格的自有单人计划；每计划原子生成确定性基线操作并记录完成标记；校验投影与旧表等价；票据转 blob 并校验哈希，输出缺失与损坏报告；回填幂等可续跑。回填完成前不放行该计划绑定。
- [x] 回滚规则（见 docs/sync-rollback.md，commit a88bae3）：新版本接受任何同步或命令写入前可回滚镜像；一旦接受写入禁止旧镜像原地启动，只能前滚，或停写恢复切换前备份、提升 epoch 并让客户端重新 fork（明确切换后写入丢失）。
- [ ] 测试（已完成部分：路由守卫 bound-plan-guard、command-layer、sync-api、sync-limits、sync-binding-staging、sync-backfill、sync-purge、sync-tls-logging、health-cli、device-credentials、projection-maintenance、sync-quota-limits；待补 PostgreSQL 并发、回滚演练、Web 回归及旧 /api/sync 关闭组合）：路由守卫矩阵、跨账号 IDOR、伪造 actor、角色与账号绑定、每操作事务与 PostgreSQL 并发、基线缺失与过期、409 候选、草稿并发采纳、回填与切换及回滚演练、旧 `/api/sync` 关闭、Web 回归。

#### 7. 同步 API、客户端协调器与移动端

- [x] 同步 API（syncApi.ts：协议协商、设备凭证、绑定会话、逐条推送状态、keyset 拉取、快照、冲突、blob 上传下载、独立解析限制、账号/设备/IP 限流与配额预检；测试 sync-api 5、sync-limits 6、sync-binding-staging 2、sync-tls-logging 4）：实例与协议协商、设备注册与撤销、绑定会话（`begin/preview/confirm/cancel`）、推送（逐条状态 `accepted/duplicate/rejected_retryable/rejected_permanent/blocked`）、按 `library_seq` keyset 拉取（不可见条目也推进游标）、快照引导、冲突读取与解决、blob 上传与下载；独立于全局 2MB JSON 限制的解析与批量、单条、解压后上限；按账号、设备与 IP 限流及配额预检。
- [ ] 首次绑定流程（服务端已完成：begin/preview/confirm/cancel、暂存 blob 上传校验、confirm 单事务发布与过期清理，commit 2a8577b，测试 sync-binding-staging 2；移动端登录与绑定界面待第 7 节）：登录后只显示连接状态；`begin-bind` 固定快照与本地清单哈希并返回预览令牌、配额与合并统计；确认时校验基线，变化返回 `409 preview_stale`；blob 先传暂存区，基线操作暂存不可见，最终单事务发布并建立绑定；失败或取消可恢复或过期清理。
- [ ] 客户端协调器：推送发件箱、拉取并事务应用远端操作、推进游标；本地状态叠加待发操作并重算冲突；`ack_receipts` 与快照压缩前沿、稀疏集合去重；旧 epoch 回执不算重复；无效游标、`CURSOR_AHEAD`、epoch 变化时按“本地是否领先快照”选择 fork 预览或快照引导，始终保留待发操作。
- [ ] 错误与生命周期矩阵：401 暂停并引导重新登录，保留绑定与发件箱；`403 DEVICE_REVOKED` 与 `ACCOUNT_BANNED` 停止同步、保留自有本地副本、绑定与发件箱，同账号重登录可恢复；`410 PLAN_PURGED` 与 `LIBRARY_PURGED` 只清对应作用域；普通 403、410、5xx、429 与断网只退避，不清数据。
- [ ] 退出、切账号、解绑与重绑：退出只撤销并删除本机设备凭证，保留绑定与发件箱；切账号阻断同步，A 发件箱不得用 B 凭证发送；解绑建议在线，清空游标、快照、冲突、发件箱与同步表并保留本地为独立空间，远端保留；解绑后重绑另一账号必须明确警告整个本地空间将上传给新账号；设备被远端撤销不自动清本机，另提供“移除本机副本”。
- [ ] 移动端传输：新增或加固独立同步原生 HTTPS 通道作为主通道：GET 与 POST、blob 流式上传下载、响应大小上限、取消与超时、TLS-only（调试 localhost 显式开关）、禁止跨源重定向与鉴权头转发、证书错误明确提示；WebView fetch 仅作开发回退，且只在明确网络或 CORS 错误回退；CORS 来源 `https://localhost` 的部署说明写入文档。
- [ ] 端口与触发：本地壳唯一注入根保持 `AppServices`，新增可选 `sync?: SyncPort`（生产代码不注入空壳实现，测试替身仅用于测试）；在核心端口层定义 `SyncTransport`、同步凭证存储与 `SyncPort` 状态，`SyncPort` 覆盖连接与登录状态、绑定预览/确认/取消、同步状态与手动触发、设备列表与撤销、冲突列表与解决、维护只读状态以及数据变更订阅；移动端实现对应适配器；触发时机为回前台、网络恢复、手动、绑定与解绑后；不做常驻后台同步。
- [ ] 能力与 UI：保持 `AppMode='local'`，新增可选能力 `remoteConnection` 与 `ownPlanSync`，与云端现有 `sync` 能力区分；动态连接、绑定、同步与维护状态只由 `SyncPort` 提供；未绑定时界面与行为不变；沿用 `useState` 视图切换与 `tripatlas:back` 返回事件，不引入路由，同步入口放在设置内，计划页只显示同步状态与冲突入口；新增轻量登录、绑定预览、同步状态、设备管理、冲突列表与解决页面；纯视图模型与错误码文案放入不依赖 React/MUI 的共享模块，设计 token 以 CSS 变量共享，不抽取共享 MUI/React 组件；不引入 `@tripatlas/ui/online`、MUI、Emotion 或 react-router；ESLint 禁止导入规则加移动端构建产物扫描与 chunk 大小预算。
- [ ] 测试与设备冒烟：使用可配置 HTTPS 测试服务端与第二端（第二模拟器或 Web API 脚本），验证登录不改变远端、预览与确认及过期重预览、双端一致、断网收敛、换手机拉取、冲突解决、解绑后本地可用、备份恢复后为未绑定空间；不把测试地址写入正式包。

#### 8. 压缩、彻底删除、配额与安全运维

- [ ] 日志压缩与快照：检查点保留压缩前沿、活跃候选、墓碑、purge 水位、冲突与合并规则版本；裁剪副本向量并限制设备数；离线超期设备重放未覆盖待发操作，purged 实体操作返回 `ORPHANED_BY_PURGE`。
- [ ] 彻底删除屏障（首版整计划在线清除；服务端已完成：POST /api/plans/:planId/sync-commands/purge，owner 二次确认串、epoch+1 与 purge_watermark、删除计划子表/操作/回执/冲突/快照/绑定、无内容墓碑、GC blob 与配额回收、元数据审计，commit 11a386b；客户端 LIBRARY_EPOCH_CHANGED 处理与清除文案待第 7 节）：owner 二次确认 → 库写锁并提升 `library_epoch` → 单事务删除计划投影、该计划操作日志、含该计划的快照、冲突、作用域幂等记录、草稿与 AI 引用、搜索与花名册，仅保留无内容清除墓碑 → 禁止 blob 下载并在提交后物理回收无引用 blob → 审计只留元数据。其他设备收到 `LIBRARY_EPOCH_CHANGED` 后重拉不含该计划的快照，保留其他计划发件箱；已清除计划的待发操作隔离。文案写明离线设备、解绑设备、已导出文件、历史备份的例外。
- [ ] 配额与滥用（已完成：请求体/JSON 深度/批量/单条/blob 预检与 IP/设备/账号限流 commit c615c7b；blob 暂存配额 commit 2a8577b；计划实体数量上限 成员 100/版本 200/账单 5000 与附件上限，commit 6fd127e；设备数上限；待补：单计划/账号日志数、快照大小上限、登录失败锁定、异步/限并发 scrypt 与消除时序枚举）：账号存储、单计划与账号日志、快照大小、单条与批量及解压后请求、JSON 深度、版本向量与设备数、计划与成员及版本与账单及附件数量上限；超限返回可定位、可恢复错误；按 IP、账号与设备限流；登录失败锁定、异步或限并发 scrypt、消除时序枚举。
- [ ] TLS 与部署（已完成：生产 /api/auth* 与 /api/sync*（含 blob）非 HTTPS 返回 403 HTTPS_REQUIRED，TRUST_PROXY 精确跳数配置，commit 8939a60；待补：Caddy/Nginx 部署文档、应用仅监听私有/回环说明、HSTS 代理说明、PostgreSQL SSL 证书校验）：文档给出受支持反向代理拓扑（Caddy 或 Nginx 终止 TLS，应用只监听私有地址或回环）；`TRUST_PROXY` 精确层数；生产 `/api/auth`、`/api/sync`、blob 非 HTTPS fail-closed；HSTS 在代理层；PostgreSQL SSL 校验证书。
- [ ] Blob 安全：上传鉴权、配额、成员能力在解析请求体前校验；流式写临时文件；MIME 白名单、禁止 SVG 与 HTML、`X-Content-Type-Options: nosniff`、非图片强制 `Content-Disposition: attachment`、文件名不拼响应头；下载同时校验计划引用与当前权限；跨账号去重不泄露存在性。
- [ ] 日志与审计（已完成：http 请求/错误日志白名单字段与脱敏（route 兜底 unmatched、reason 脱敏、无 detail/stack/正文/令牌）、配额拒绝审计 sync.quota.denied，commit 8939a60；设备注册/撤销/封禁/恢复/彻底清除等审计已接入；待补：探针与 logcat 扫描、审计覆盖与保留期说明复核）：日志按事件白名单字段加值级清洗，不记录令牌、载荷、标题、备注、文件名、邮箱；错误只记错误码、requestId 与脱敏原因；探针与 logcat 纳入扫描；审计覆盖绑定与解绑、设备注册与撤销、改密与封禁、恢复与 epoch 提升、彻底删除、配额与平台操作；明确审计保留期。
- [ ] 运维工具与演练（已完成：同步体检 health-cli 与 health 脚本 commit 818775c、投影重建 projection-cli、历史回填 backfill-cli、恢复 CLI；待补：恢复 dry-run 与定期恢复演练、可观测性指标、SQLite 与 PostgreSQL 大数据量性能验证）：同步体检（实例、epoch、各库最新序号、未压缩日志、孤立或缺失 blob、待恢复标记）、投影重建、备份恢复 dry-run 与定期恢复演练；可观测性只记录延迟、数量、字节、错误码，不记录内容；性能验证覆盖大计划、多版本、大量账单、多设备并发、SQLite 与 PostgreSQL。
- [ ] 全量验证：`npm run verify`、服务端 PostgreSQL 测试、Android 构建、双 SQLite 驱动测试与设备冒烟。

### 首版必须完成（阻断项）

- [ ] 规范实体与操作协议、`SnapshotForkMerge`、两阶段绑定与确定性基线 ID。
- [ ] 服务端资格闸门与已绑定计划命令层独占，覆盖邀请接受、旧 `/api/sync`、分享创建、所有权转移等全部旁路。
- [ ] 服务端迁移器事务、锁与 checksum、事务句柄穿透、修复既有竞态；旧表重建与单一生效指针。
- [ ] 版本不可变与 `setPhases` 改造；账单修订固化分摊；附件与票据统一模型及单一归属前移。
- [ ] 本地三套表清单、备份剥离账号 ID、恢复与清空清同步状态、关闭 Android 系统备份、维护闸门与 blob 原子切换。
- [ ] 账号库级 `library_seq`、逐操作事务与 ack、拒绝回执、待发覆盖层、快照前沿去重。
- [ ] 库外 epoch、受控恢复流程与撤销矩阵、epoch 回退时 fork 合并、整计划清除屏障与文案。
- [ ] Web 基线令牌、409 候选、冲突界面与 `ApiError.details` 透传。
- [ ] 加固的原生 HTTPS 同步通道、前后台与网络触发、`AppServices` 可选 `SyncPort`、轻量同步 UI、维护只读与数据变更刷新、计划级可执行操作由 core 返回，不引入 MUI、Emotion、路由或 `@tripatlas/ui/online`。

### 完成判定

- [ ] 不登录的本地 App 与当前行为一致，断网可完整使用。
- [ ] 仅登录不会上传、下载或改变本地空间；绑定确认文案完整说明明文与合并规则。
- [ ] 只有符合资格的自有单人计划进入同步库；含协作者或公开分享的存量计划仅在线使用；已同步计划的旁路路由全部被服务端拒绝。
- [ ] 首次绑定使用预览令牌；确认时基线变化会返回 409 并重新预览；同 ID 分叉按规则合并，`local-owner` 正确映射，同名不同 ID 保留两份，无静默删除。
- [ ] 绑定后 Web、旧设备与新手机对自有计划、匿名成员、行程版本、账单、附件的修改最终收敛一致；并发冲突三端可见可解决，候选不丢失。
- [ ] Web 对已绑定计划的无基线写入被拒绝；409 候选可查看并解决；未同步计划的登录、协作、分享接口不回归。
- [ ] 版本不可变，阶段更新生成派生版本；草稿、AI、MCP、冻结分享按版本 ID 工作且不回归。
- [ ] 退出登录、切换账号、解除绑定、设备撤销、备份恢复、清空数据、Android 系统备份均不会误删、误传或泄漏数据；文案区分空间级“绑定”与计划级“入同步库/已同步计划”，说明退出登录后同账号重登的设备凭证恢复方式与离线解绑时未发送操作的去向；离线与解绑设备及历史备份的清除例外有明确告知，首版彻底删除文案仅指整计划在线清除。
- [ ] 服务端恢复旧备份、日志回退、游标超前、彻底删除、blob 丢失或损坏均有可验证处理；客户端不会静默丢弃已确认修改。
- [ ] Android 未绑定时的界面与行为与当前一致；绑定相关界面只经 `SyncPort` 与 core 端口，计划级只读与可执行操作由 core 返回；不引入 MUI、Emotion、react-router 或 `@tripatlas/ui/online`，本地 UI 不直接依赖 `packages/sync`，构建产物扫描与 chunk 大小预算通过。
- [ ] 本地 Node SQLite、Android 两套 SQLite 驱动、PostgreSQL、Android 构建与设备冒烟全部通过；`npm run verify` 通过。

## 后续单独设计

以下能力不在本次同步首版范围内，待后续单独设计并接入同一账号计划库：

- [ ] 多账号共享计划的离线副本与同步：邀请、账号成员绑定、角色变更、所有权转移、权限收回事件与本地清理。
- [ ] 公开分享链接、冻结版本与同步计划删除、回收站、彻底删除的完整关系；同步后转协作或共享。
- [ ] MCP 与平台 AI 对已同步计划的正式写回接入；平台管理与超管操作审计接入计划库投影。
- [ ] 账号自助注销（首版先有运营处置 runbook）、服务端迁移与合并、跨实例数据导出导入。
- [ ] 多本地空间管理与同账号多空间策略；后台同步；PC 桌面客户端与 iOS 客户端。
- [ ] 端到端加密（首版明确不做，服务端与备份可见明文）。
- [ ] 在线无停机回填与双写、多应用实例与共享限流、单条实体物理清除、回收站自动过期、blob 断点续传与流式分块、本地数据库加密。

## UI 架构与后续安排（交叉评审结论）

同步首版保持 Android 与 Web 两套 UI 壳不合并：Android 保持纯 React + `.ta-*` 的本地壳与 `AppMode='local'`，不引入 `@tripatlas/ui/online`、MUI、Emotion 或 react-router；Web 保持 `@tripatlas/ui/online` + MUI + `OnlineServices`。两端共享领域核心（`@tripatlas/core`）、core renderer、纯视图模型、错误码文案映射与设计 token；同步内核 `packages/sync` 只由服务端与本地数据层使用，UI 不直接依赖。不要求 Web 在本次全量迁移到核心服务端口；UI 壳层是否收敛留到同步稳定后的决策门。

同步首版内的 UI 约束已归入实施清单第 1、5、6、7 节与首版阻断项、完成判定，此处不再重复列任务。

### 同步完成后的剩余工作

同步首版完成后再执行以下事项。开始前先对账：同步清单第 1、5、6、7 节已覆盖的 UI 工作应已完成，不重复实现；未满足的阻断项先补齐。

- [ ] 对账并收窄清单：核对实现与 `README.md`、`AGENTS.md`、`TODO.md`，去除已完成或重复条目，修正与最终接口不一致的描述；确认移动端同步 UI、数据变更刷新、Web 冲突界面、ESLint 禁止导入与构建产物扫描确已落地。
- [ ] 本地行程预览迁移到 core renderer 与共享 trip view model（基于最终不可变版本模型），抽取共享设计 token；地图组件暂不强行统一。
- [ ] 若同步实现尚未满足：本地 UI 仅依赖 core 服务接口与 `AppServices`，`createWorkspaceApp` 留在组合根内；以架构目标为准，不为了类型名称做无行为收益的重构。
- [ ] 核对两端冲突视图模型与错误码文案是否共享或语义一致；不足则抽到不依赖 React/MUI 的共享模块。
- [ ] 更新本地 UI 测试与设备冒烟选择器（如 `.ta-plan-title`、备份/恢复文本域），覆盖未绑定、已绑定、维护只读与冲突刷新场景，确保未绑定行为不变。
- [ ] 完整回归：同步验收用例、`npm run verify`、移动端构建与产物扫描（不含 MUI/Emotion/react-router/online，满足 chunk 大小预算）、Android 构建与设备冒烟。

### 壳层收敛决策门（同步完成后，不纳入本次承诺）

- [ ] 仅在同步阻断项全部通过且产品明确需要时，评估是否用轻量响应式共享 UI 承接两端通用流程；不把 MUI 壳搬入 Android，不在同步首版预留迁移中间态。
- [ ] 若不收敛，长期保持“共享核心与纯渲染 + 两个薄壳”为最终形态。

### 本方案明确不做

- [ ] 不在首版把 Android 迁到 MUI/online UI，也不强制统一 `OnlineServices` 与核心服务端口全部方法。
- [ ] 不让本地 UI 直接依赖 `packages/sync`、操作信封或合并引擎，不在本地壳引入路由或后台常驻同步。
- [ ] 不提前为 PC 桌面端、iOS、多本地空间或多账号共享离线副本预留空壳。
