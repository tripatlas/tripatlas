# 旧 `/api/sync` 与 `sync_mutations` 退役方案

本文档对应 [TODO.md](../TODO.md) 的“服务端收尾”与 `docs/sync-design.md` §8.3。结论先行：

- **旧同步路由采用「先显式 `410`、后删除」两阶段退役**：新同步协议上线并放量后，`/api/sync/push` 与 `/api/sync/pull` 统一返回 `410 Gone`（错误码 `LEGACY_SYNC_RETIRED`），保留一个发布周期的兼容观察窗口，再删除路由、服务与仓储。
- **`sync_mutations` 表在四处幂等调用全部迁移到新命令层幂等回执之前绝不删除**，也不能与旧路由同批直接 `DROP`。旧路由退役不等于该表可删：它当前还是 4 个在线写接口的幂等存储。

## 1. 现状盘点

### 1.1 旧同步路由与实现

| 路径 | 实现 | 当前语义 |
| --- | --- | --- |
| `POST /api/sync/push` | `apps/server/src/modules/sync/routes.ts` → `service.ts` (`push`) | 逐条处理 `plan` / `expense` 的 `create` / `update` / `delete`，使用 `sync_mutations` 占用幂等键 |
| `GET /api/sync/pull?since=&plan_id=` | 同上 (`pull`) | 旧版 `updated_at + id` 实体游标增量拉取，游标编解码来自 `@tripatlas/core/sync`（`packages/core/src/sync/cursor.ts`） |

旧路由由 `apps/server/src/app.ts` 挂载在 `/api/sync`，依赖模块 `modules/sync/{routes,service,repository}.ts`。客户端代码（`apps/mobile`、`apps/web`）当前**没有任何调用**，仅服务端测试引用。

### 1.2 `sync_mutations` 的独立用途（四处幂等调用）

除旧同步推送自身外，以下四处在线写接口把 `sync_mutations` 当作幂等键表（`apps/server/src/lib/idempotency.ts`）：

1. **草稿**：`apps/server/src/modules/drafts/service.ts`（`findIdempotentResult` / `recordIdempotentResult`）
2. **账单**：`apps/server/src/modules/expenses/service.ts`（`findIdempotentEntry` / `recordIdempotentResult`）
3. **行程版本**：`apps/server/src/modules/itinerary/service.ts`（`findIdempotentResult` / `recordIdempotentResult`）
4. **分享链接**：`apps/server/src/modules/share/service.ts`（`findIdempotentEntry` / `recordIdempotentResult`）

现有测试也直接断言了这张表：`apps/server/test/sync-expenses.test.ts` 查询 `sync_mutations` 确认失败的账单与计划创建不会留下幂等键；`apps/server/test/api-contract.test.ts` 覆盖旧同步接口协议。`apps/server/test/driver-isolation.test.ts` 的表清单中也包含 `sync_mutations`。

### 1.3 与新同步协议的关系

`docs/sync-design.md` 的新同步协议（`@tripatlas/sync` 操作信封、`library_seq`、设备凭证、计划库）**不复用**旧 `/api/sync` 与 `sync_mutations`。两者在过渡期并存；新协议上线后旧路由必须停止写入（特别是已绑定计划禁止旧推送，见能力矩阵 `PLAN_BOUND_COMMAND_ONLY`）。

## 2. 退役阶段与准出条件

### 阶段 0（当前）：保持现状

- 旧 `/api/sync/push`、`/api/sync/pull` 与 `sync_mutations` 原样保留，现有测试继续通过；默认未进入 `410` 观察窗口（`SYNC_LEGACY_API_RETIRED=false`）。
- 新同步协议（账号计划库、命令层、`/api/sync/v1/*`）已实现；已绑定计划的旧推送由 `boundPlanGuard` 拒绝（`PLAN_BOUND_COMMAND_ONLY`）。不得修改旧路由语义；新增写接口不得再复用 `sync_mutations`，统一使用新命令层幂等回执表。
- 需要进入观察窗口时设置 `SYNC_LEGACY_API_RETIRED=true`：`createLegacySyncRetiredRouter` 接管 `/api/sync/*`（不鉴权、不访问数据库），任意方法均返回 `410 LEGACY_SYNC_RETIRED` 与 `Cache-Control: no-store`；旧路由实现仍保留在仓库中，可关闭开关回滚挂载。

### 阶段 1：新同步上线 + 旧路由显式 `410`

准出条件：

- 新同步 API（协商、快照/操作拉取、操作推送、ack、设备凭证）已完成并通过端到端测试；`/api/sync` 的最小客户端版本（`SYNC_MIN_CLIENT_VERSION`，见 `packages/sync/src/protocol.ts`）已在协商响应中暴露。
- 已确认没有在线客户端依赖旧路由（当前 Web/Mobile 仓库内无调用；需核对发布记录与访问日志）。
- 四处幂等调用点全部完成迁移（见第 3 节），或已明确旧接口下线时间。

行为变更：

- 新增错误码 `LEGACY_SYNC_RETIRED`，`/api/sync/*` 任意方法统一返回：

  ```json
  {
    "error": {
      "code": "LEGACY_SYNC_RETIRED",
      "message": "旧版同步接口已退役，请升级客户端后使用新的账号计划库同步",
      "details": { "min_client_version": "0.2.0", "protocol_version": 1 },
      "request_id": "…"
    }
  }
  ```

  状态码 `410`；`Cache-Control: no-store`。实现上把 `app.use('/api/sync', createSyncRouter(...))` 替换为独立的 `legacySyncRetiredRouter`（不鉴权、不访问数据库，避免旧请求继续占用同步资源），并在 `ERROR_CODES` 中登记 `LEGACY_SYNC_RETIRED`。
- 旧 `/api/sync` 的写能力必须被新能力矩阵同时拦截：即使阶段 1 窗口内需要临时保留读写，已绑定计划也必须返回 `PLAN_BOUND_COMMAND_ONLY`；推荐直接 `410` 一劳永逸。
- 记录 `audit_log`/访问日志告警：窗口内命中 `410` 的旧客户端 UA/请求计数，作为是否存在历史 APK 的判断依据。观察窗口至少覆盖一个发布周期（建议 ≥ 30 天）。

### 阶段 2：删除旧路由与旧实现

准出条件：

- 阶段 1 观察窗口内无真实客户端调用（仅测试或监控探针），或已通过强制升级下线旧客户端。
- 四处幂等调用已全部切换到新幂等回执存储并通过并发/重试测试。
- 旧 `@tripatlas/core/sync` 游标（`cursor.ts`）仅剩旧同步测试引用；删除旧代码时同步清理导出（保留共享错误文案、能力矩阵、用户文案、冲突视图模型）。

删除内容：

- `apps/server/src/modules/sync/` 整个目录（`routes.ts`、`service.ts`、`repository.ts`）及 `app.ts` 中的挂载与 `AppContext.sync` 字段/构造。
- `packages/core/src/sync/cursor.ts` 及 `packages/core/src/sync/index.ts` 对它的导出（或仅保留给仍在迁移期的测试，随后移除）。
- 若采用直接删除而非 `410` 窗口，可跳过阶段 1 的路由层，但仍必须先满足四处幂等调用迁移与客户端确认；本文档推荐 `410` 窗口作为默认方案。

### 阶段 3：删除 `sync_mutations` 表

**前置硬条件：四处幂等调用点全部迁移完成。**

- 新增迁移文件（例如 `006_retire_sync_mutations.sql`，方言中立）：`DROP TABLE IF EXISTS sync_mutations;`（SQLite / PostgreSQL 均可执行；若未来仍希望保留历史回执，可先归档到 `sync_mutations_archive` 再 drop，但不再作为在线幂等表）。
- 迁移前检查：
  1. 全仓检索不存在 `sync_mutations`、`recordIdempotentResult`、`findIdempotentEntry`、`findIdempotentResult`、`modules/sync` 的在线引用（仅迁移文件/退役测试可保留）。
  2. `apps/server/test/driver-isolation.test.ts` 的表清单移除 `sync_mutations`（或迁移到新幂等表名）。
  3. 新命令层幂等回执（设计 §8.4：`写幂等回执`）已覆盖：失败不留键、重复请求返回首次结果、跨账号撞键冲突、并发同名键仅一次生效。
  4. 已有迁移文件的 checksum 不得改动（`001_init.sql` 保持原样；只通过新迁移 drop 表）。

## 3. 四处幂等调用迁移方案

目标：把 `apps/server/src/lib/idempotency.ts` 的 `sync_mutations` 依赖替换为新命令层的幂等回执表（设计 §8.4 的「幂等与拒绝回执」；表 `sync_command_receipts` 已由 `apps/server/src/db/migrations/007_sync_library.sql` 创建，命令层写路径已使用）。迁移顺序按调用点逐个切换、逐个合并，期间不回退旧路径：

| 顺序 | 调用点 | 入口函数 | 现状关键点 | 迁移验收 |
| --- | --- | --- | --- | --- |
| 1 | 行程版本 | `itinerary/service.ts` (`createVersion`) | 在事务内 `findIdempotentResult` → `recordIdempotentResult` | 并发 `client_mutation_id` 仅落一个版本；失败回滚不留回执 |
| 2 | 草稿 | `drafts/service.ts` | 事务内先查后写；与草稿采纳相关 | 同键重放返回同草稿；跨账号 409 |
| 3 | 账单 | `expenses/service.ts` | `findIdempotentEntry` 在事务外预查、事务内记录 | 分摊校验失败不留键；重复请求返回原账单；并发仅一次 |
| 4 | 分享链接 | `share/service.ts` | `insertLink` 内记录；事务外 `findIdempotentEntry` 处理竞态 | 重复请求返回同一链接与令牌；跨账号 409 |

实现要求：

- 新幂等接口命名与旧函数解耦（例如 `lib/commandIdempotency.ts`：`findCommandReceipt` / `recordCommandReceipt`），入参包含 `clientMutationId`、`userId`、`planId`、`resultId`、`operationKind`、`requestHash`（可选）；存储放入新迁移表，**不要**继续写 `sync_mutations`。
- 每迁移一个调用点，保留对应幂等测试并改为断言新表；旧 `sync_mutations` 仅由旧同步 `push` 使用。
- 四个调用点全部迁完后，`lib/idempotency.ts` 改仅被 `modules/sync` 使用，随后与旧路由一并删除。

## 4. 测试迁移清单

| 现有测试 | 当前覆盖 | 退役阶段动作 |
| --- | --- | --- |
| `apps/server/test/sync-expenses.test.ts`（约 12 项） | 旧 `/api/sync/push` 创建/更新/删除计划与账单、失败不留 `sync_mutations`、旧游标 `/api/sync/pull` 增量与非法游标 | 阶段 1 前：保留；同时新增 `legacy-sync-retired.test.ts` 断言 `410 LEGACY_SYNC_RETIRED`（`POST /push`、`GET /pull`、未知子路径与错误方法均 410）。阶段 2：把其中的幂等/分摊/更新业务断言迁到新命令层 API 测试；旧同步协议测试整体删除 |
| `apps/server/test/api-contract.test.ts` 中 `/api/sync` 段落 | 旧同步 API 契约与错误码 | 阶段 1：替换为 410 契约断言（状态码、错误码、`details.min_client_version`、`Cache-Control: no-store`）；阶段 2：删除该段落 |
| `apps/server/test/driver-isolation.test.ts` | 迁移文件/表清单包含 `sync_mutations` | 阶段 3 迁移 `006_retire_sync_mutations.sql` 时从期望表清单移除 `sync_mutations`，并新增断言迁移后表不存在、其他表不受影响 |
| 幂等四接口现有 API/服务测试（drafts / itinerary / expenses / share） | 断言 `sync_mutations` 行或仅断言行为 | 每个调用点迁移时，把直接查询 `sync_mutations` 的断言改为新幂等回执表；行为断言（同键重复返回首次结果、失败不留键、跨账号冲突）保持不变 |
| 新同步协议测试（`sync-api`、`sync-limits`、`sync-binding-staging`、`sync-purge` 等，已落地） | 新同步 API | 不复用旧游标；`@tripatlas/core/sync` 游标单元测试随旧游标一起在阶段 2 删除 |

阶段 1 必须新增的回归测试（在替换路由为 410 的同一提交中）：

1. `POST /api/sync/push`、`GET /api/sync/pull` 返回 `410`、`error.code === 'LEGACY_SYNC_RETIRED'`、`details` 含 `min_client_version` 与 `protocol_version`。
2. 旧请求不再写 `sync_mutations`、不再修改任何计划/账单数据。
3. `/api/health`、`/readyz` 与其他 API 不受影响。

## 5. 回滚与风险

- **阶段 1 可回滚**：保留旧 `modules/sync` 代码在仓库历史中；若 `410` 误伤真实旧客户端，可临时恢复旧路由挂载（已绑定计划仍应拦截），但不得让旧客户端写入新同步已绑定计划，否则会破坏 `library_seq`/操作日志一致性。
- **阶段 2/3 不可原地回滚**：执行 `DROP TABLE sync_mutations` 后回滚旧镜像会丢幂等记录；必须按 `docs/sync-design.md` §8.6 的受控恢复流程处理（恢复备份 + `epoch+1`），或前滚。
- 监控确认：阶段 1 观察窗口统计 `410` 命中；为 `LEGACY_SYNC_RETIRED` 接入日志告警，避免长期有旧客户端静默失败。
