# 同步运维、日志、审计与演练

本文汇总同步功能的服务端日志/审计边界、保留期与演练步骤；部署拓扑见 [sync-deployment.md](sync-deployment.md)，协议与备份恢复流程见 [sync-design.md](sync-design.md)。

## 1. 日志与可观测性

- 运行日志为单行 JSON（`requestLogger`/`logger`）：只包含时间、级别、事件名、`route`、`method`、`status`、`durationMs`、`requestId`、`actorId`、脱敏 `ip` 与错误码/脱敏原因等元数据。
- 禁止记录请求/响应正文、令牌、授权头、密码、模型 Key、计划标题、备注、文件名与完整邮箱；`logger.redact` 与 `errorHandler` 只输出白名单字段与截断后的结构化原因。未匹配路由统一记录为 `unmatched`，不记录原始路径。
- 可观测性指标只允许延迟、数量、字节数与错误码（如 `sync.push`/`sync.pull` 的周期计数、耗时、字节、`code`）；不记录计划内容、附件内容或令牌。
- 溯源：HTTP 日志与审计用 `requestId` 串联；配额拒绝写审计 `sync.quota.denied` 并只包含元数据。
- 移动端探针与日志：`console.log('[PROBE] ...')`/原生 `logcat` 不输出令牌、密钥、密码或授权头；`apps/mobile/scripts/check-release-secrets.mjs` 同时提供 `findSecretKinds`（发布产物）与 `findSensitiveLogLeaks`（探针/logcat），`apps/mobile/test/logPrivacy.test.ts` 静态扫描移动端与 Java 源码，`device-smoke.mjs` 在设备冒烟时扫描 `logcat`。

## 2. 审计覆盖清单

审计只能经 `apps/server/src/lib/audit.ts` 的 `writeAudit`/`writeDeniedAudit` 写入，表 `audit_log` 只增不改，应用不提供修改/删除 API。当前覆盖：

- 平台与账号：`platform.user.grant_superadmin`、`platform.user.revoke_superadmin`、`platform.user.ban`、`platform.user.unban`、`platform.user.password_reset`、`platform.user.password_sync`、`account.deletion.request`、`account.deletion.cancel`、`account.deletion.finalize`（到期执行成功记为 `result=success, reason=cooling_off_elapsed`，存在阻塞项时记为 `result=failed, reason=preconditions_unresolved` 且同一申请周期只记一次）、`platform.ai_config.update/delete/test`、`platform.mcp_config.update`、`mcp.tool_call`（MCP 正式写回另写 `plan.command.apply`）；
- 平台只读与治理：`platform.plan.list/view/flag`、`platform.plan.break_glass.grant`（二次确认、原因必填、默认 15 分钟限时授权，`ADMIN_BREAK_GLASS_TTL_MINUTES` 可配置）、`platform.plan.break_glass.revoke`、`platform.plan.content.view`（仅记录授权 ID、到期时间与版本/账单/附件计数等元数据，不含正文）、上述 break-glass 动作的拒绝/失败尝试（`_denied` 或 `result=failed`）、`platform.expense.amount_update/payment_act`、`platform.share_link.delete`、`platform.user.list`、`audit_log.view`、`platform.access.denied`；治理动作不写入或修改同步寄存器/库状态；
- 计划协作与生命周期：`plan.member.invite/accept/role_change/remove/leave/unlink`（主动退出与解绑账号链接仅记录成员与角色元数据）、`plan.lifecycle.delete/restore`（共享计划软删除立即撤销公开/冻结分享并记录撤销数量，恢复不重新生效）、`plan.share_link.create/revoke`（在线显式开启/撤销公开分享，仅记录模式、有效期、是否设密、最大访问数等元数据，不记录令牌或密码）、`plan.ownership.transfer`（已绑定计划记录迁移前后 owner/成员、库与 epoch、基线操作数与迁移 blob 数等元数据）、`draft.create/adopt/reject/discard`；
- 同步域：`device.register/revoke/rotate`、`sync.bind.confirm`、`plan.command.apply`、`sync.quota.denied`、`plan.backfill.complete`、`sync.projection.rebuild`、`plan.purge`（含 owner 确认 `owner_purge`、回收站过期自动清除 `recycle_bin_expired` 及引用未解除跳过 `result=failed, reason=purge_references_unresolved`）、`compliance.data.purge`（后台单条数据物理清除：成功与阻塞均只记录实体类型/ID、引用阻塞计数、删除计数与库 epoch 等元数据，阻塞以 `result=failed`、`reason=entity_not_tombstoned|purge_references_unresolved` 记录）；
- 实例恢复与迁移：恢复完成写入 `system.recovery_completed` 审计（目标 `system`，记录恢复计划与代次提升）；跨实例离线迁移写入 `instance.migration.export` 与 `instance.migration.import`（导入 ID 冲突写 `result=failed, reason=id_conflict`，仅记录主账号、来源/目标实例 ID 与 epoch、各表计数与冲突表名，不记录正文或令牌）；运营单计划迁移写入 `operator.plan.migrate`（仅记录所有者/成员、库与 epoch、基线操作数与迁移 blob 数）；默认管理员种子与口令同步也写审计。

审计快照只记录摘要：敏感键名（password/secret/token/credential/contact/phone/email/note/cookie/authorization 等）打码为 `[redacted]`，数组只记录长度/标量摘要，字符串截断为 200 字符；不保存完整载荷。

### 保留期

- 配置项 `AUDIT_RETENTION_DAYS` 默认 365 天，作为部署方的审计保留目标；`audit_log` 在应用内没有删除接口或后台自动清理任务（只增不改）。
- 达到保留期的归档/清理由部署者在停机维护窗口完成：先按备份流程导出数据库，再对 `audit_log` 做受控归档；不要把生产审计和业务备份混放，不要删除未归档的近期审计。
- 审计随数据库备份保留；恢复旧备份会恢复备份时点的审计记录，不会恢复备份之后的事件，应在恢复演练中一并核对。

## 3. 定期演练

1. **备份与恢复 dry-run**：按 [sync-design.md](sync-design.md) 使用 `createServerBackup`/`recoverInstance`（CLI：`node apps/server/dist/instance/recover-cli.js --backup <backupDir>`，不带 `--apply`）检查备份清单、缺失/损坏文件与计划提升的 epoch；核对 stdout 报告的 `nextEpoch` 与 `previous` 状态。`instance-backup.test.ts` 覆盖 SQLite/PostgreSQL 备份、dry-run 与 apply。
2. **同步体检**：`node apps/server/dist/modules/syncLibrary/health-cli.js` 输出库/epoch/最新序号、未压缩日志、孤立或缺失 blob、过期绑定会话与未清理暂存；`health-cli.test.ts` 覆盖健康、缺失与损坏 blob、暂存与状态不一致。
3. **Blob 对账 dry-run**：`node apps/server/dist/blob/cli.js reconcile`（不带 `--apply`）只报告缺失/损坏/未迁移票据与 blob，修复需显式 `--apply`；`blob-storage.test.ts` 覆盖。
4. **投影一致性**：`node apps/server/dist/modules/syncLibrary/projection-cli.js --verify` 对合并状态与投影做一致性检查；`--apply` 才从合并状态与操作日志重建投影。`projection-maintenance.test.ts` 覆盖。
5. **同步一致性恢复**：恢复旧备份、游标超前或账号库代次变化后，设备端按错误矩阵处理（`CURSOR_AHEAD`/`LIBRARY_EPOCH_CHANGED` 本地领先时 fork 预览，否则快照引导并保留待发送修改；`PLAN_PURGED` 只清对应计划；`LIBRARY_PURGED` 清同步状态但保留本地业务数据）。演练后执行 `health-cli` 与 `projection-cli --verify`，并用两台设备确认收敛。
6. **回收站过期清理**：先执行 `npm run recycle-bin --workspace=@tripatlas/server -- sweep --dry-run` 核对将清除的过期计划；正式执行去掉 `--dry-run`。过期计划若仍存在未撤销冻结分享、草稿基线或已采纳版本引用会被跳过，告警日志事件 `plan.recycle_bin_skipped` 与 `plan.purge`（`result=failed`）审计记录阻塞计数，解除引用后下一轮自动清除；已绑定计划清除会提升库 epoch 并要求离线设备按错误矩阵重新引导。`recycle-bin-expiry.test.ts` 覆盖到期清除、保留天数配置、引用跳过/解除与已绑定计划 epoch 提升。
7. **单条数据合规清除**：先执行 `npm run compliance --workspace=@tripatlas/server -- purge --plan-id <planId> --kind <itinerary_version|expense|attachment> --id <entityId> --reason <原因> --dry-run` 核对目标是否已墓碑及阻塞引用；确认后去掉 `--dry-run`。仅已墓碑实体可清除，被生效指针、派生版本、草稿、冻结分享或其他账单引用的实体返回阻塞并写 `compliance.data.purge` 失败审计；已绑定计划清除会提升库 epoch 并压缩旧操作日志/快照，提交后回收无引用附件与 blob。`compliance-purge.test.ts` 覆盖引用阻塞、级联附件清理、绑定计划历史脱敏与审计元数据。
8. **账号注销到期清扫**：用户可在个人管理页自助申请注销（默认 7 天冷静期，可通过 `ACCOUNT_DELETION_COOLING_OFF_DAYS` 配置；`ACCOUNT_DELETION_SWEEP_INTERVAL_MS` 默认 1 小时，0 禁用后台定时清扫），名下有未处理计划（含回收站）或仍为超级管理员时申请被阻止并返回阻塞项；冷静期内可撤销。运维可先执行 `npm run account-deletion --workspace=@tripatlas/server -- sweep --dry-run`（可加 `--now <iso> --limit <n>`）核对到期账号，再去掉 `--dry-run` 执行。到期清扫再次校验前置条件，通过后吊销全部会话/设备凭证/MCP 令牌、解除成员账号链接并匿名化用户行（释放原邮箱），存在阻塞项时跳过并写告警日志与一次失败审计。`account-deletion.test.ts` 覆盖阻塞提示、冷静期、撤销、匿名化与到期清扫。
9. **MCP 与平台 AI 正式写回**：在已绑定计划上分别经 MCP `create_version` / `adopt_draft` 或平台 AI `POST /api/ai-generations/:jobId/adopt` 触发 `version.create` / `draft.adopt` 命令；核对 `plan.command.apply` 审计的 `actor_member_id` 为目标计划有效成员、`mcp.tool_call` 记录工具结果，以及同幂等键重放不新增操作/审计、`expected_active_version_id` 过期返回 `409 CONFLICT`。`mcp-ai-bound-writeback.test.ts` 覆盖。
10. **平台管理 break-glass 计划正文**：超管默认只读取计划元数据；需要查看正文时经 `POST /api/admin/plans/:planId/break-glass` 二次确认并填写原因取得限时授权（默认 15 分钟），再以 `GET /api/admin/plans/:planId/content?grant_id=...` 读取，结束后调用 `DELETE /api/admin/break-glass/:grantId` 撤销。核对 `platform.plan.break_glass.grant/revoke`、`platform.plan.content.view` 及 `_denied` 审计，确认正文读取审计只含授权 ID 与计数等元数据且不修改同步寄存器/库状态。`admin-break-glass.test.ts` 覆盖。
11. **已绑定计划跨账号所有权转移**：由当前 owner 在团队页发起转移（`POST /api/plans/:planId/transfer-ownership`），核对源库与目标库 `epoch` 各提升 1、绑定迁至目标账号计划库、源库快照不再包含计划并记录 `purgedPlanIds`、目标库保留基线操作日志且新快照包含计划、投影/成员角色/账号链接已更新、blob 引用与源/目标库配额已迁移、`plan.ownership.transfer` 审计仅含元数据；确认存在开放冲突、目标成员匿名/同账号或目标库配额不足时请求失败且原角色、绑定、同步状态与 blob 引用均回滚。`plan-ownership-transfer.test.ts` 覆盖。
12. **多人协作收尾与多设备权限收回**：成员主动退出（`POST /api/plans/:planId/leave`，未结清余额需 `confirm`）或 owner/admin 解绑账号链接（`POST /api/plans/:planId/members/:memberId/unlink`）后，核对已绑定计划分别写入 `member.leave` / `member.unlink` 命令与 `plan.member.leave` / `plan.member.unlink` 审计、`plan_member_accounts.user_id` 已清空；该账号的多台设备经 `/api/sync/v1/shared` 发现不再返回计划且快照返回 `403 shared_plan_not_member`，角色降级后旧的越权离线操作按操作返回 `rejected_permanent/FORBIDDEN`。设备端共享同步 pass 清理副本并记录 `removedPlans` 原因与 `roleChanges` 提示。`collab-wrapup.test.ts`、`sharedSync.test.ts` 覆盖。
13. **共享计划生命周期与冻结分享撤销**：共享/已绑定计划软删除后核对全部未撤销公开分享（含冻结分享）立即失效（`410 LINK_REVOKED`）、`plan.lifecycle.delete` 与 `plan.command.apply` 已审计，而同步绑定、账号成员保持不变；恢复后核对 `plan.lifecycle.restore` 审计且分享链接不自动重新生效。彻底删除前若存在未撤销冻结分享、草稿基线或已采纳版本引用，`POST /api/plans/:planId/purge`（或已绑定 `sync-commands/purge`）返回 `409 purge_references_unresolved` 并写 `plan.purge` 失败审计；解除引用后再次确认成功清除并写成功审计，未绑定计划同步删除投影与依赖行。核对 `plan.share_link.create/revoke` 审计不含令牌与密码。`share-lifecycle.test.ts` 覆盖。
14. **跨实例迁移包与运营单计划迁移**：导出与导入前分别激活维护窗口（`npm run sync-maintenance --workspace=@tripatlas/server -- begin --reason migration --owner <操作者>`），导出按 `npm run migration --workspace=@tripatlas/server -- export-account --account <id|email> --package-dir <dir> --reason <理由>` 执行，核对主账号会话/设备凭证/MCP 令牌已撤销且写 `instance.migration.export` 元数据审计；在目标实例维护窗口内执行 `npm run migration --workspace=@tripatlas/server -- import-account --package-dir <dir> --reason <理由>`，核对清单/文件哈希校验、ID 冲突返回 `409 CONFLICT` 且不落库、旧分享令牌失效且重建 URL 生效、附件/blob 可读、同步库与实例 `epoch` 提升 1、导入账号旧口令不可用且写 `instance.migration.import` 审计。运营单计划迁移使用 `npm run migration --workspace=@tripatlas/server -- migrate-plan --plan-id <id> --from-account <id|email> --to-account <id|email> --confirm-plan-id <id> --reason <理由>`，核对未绑定/已绑定计划归属与成员角色迁移、同步库 epoch/基线操作/blob 引用迁移及 `operator.plan.migrate` 元数据审计。`migration-package.test.ts` 覆盖。

## 4. 规模与性能验证

- SQLite 基线：`apps/server/test/sync-scale.test.ts` 在多设备副本下批量推送并校验落库/拉取计数与耗时上限，作为回归基线。
- PostgreSQL：设置 `TEST_DATABASE_URL=postgres://user:pass@host:5432/db` 后运行 `npm test --workspace=@tripatlas/server`，其中 `db-integration.test.ts`、`dual-driver-equivalence.test.ts` 与事务/实例锁测试会验证 PostgreSQL 方言、并发事务串行化与迁移等价。
- 大规模数据（大计划、多版本、大量账单、多设备并发）建议在预发布环境按与生产同量级的数据导入后执行上述测试与 `health-cli`/`projection-cli --verify`，关注推送/拉取耗时、检查点生成长度、库行锁等待与数据库增长；不要用生产真实内容做压测。
- 发现性能退化时先检查是否触发全量投影重建、未压缩日志过多或冲突候选膨胀，再决定调大检查点频率或优化查询，不通过关闭快照上限或审计绕过。

## 5. 维护窗口、历史回填与回滚

- 进入维护窗口（实例级停写，状态保存在 `sync_maintenance_window`）：先构建服务端产物，再执行 `npm run sync-maintenance --workspace=@tripatlas/server -- begin --reason backfill --owner <操作者>`，用 `status` 确认 `active=1`。窗口期间全部非 `GET`/`HEAD`/`OPTIONS` 请求返回 `503 MAINTENANCE_WINDOW`，读取与健康检查仍可访问；CLI 与服务端必须使用同一 `DATABASE_URL`。
- 历史回填只能在维护窗口内执行：`npm run backfill --workspace=@tripatlas/server -- --account <userId> [--plan <planId>]`。每个计划在单事务内生成确定性基线操作、迁移旧票据到 blob、校验哈希与投影并写入 `backfill_status='complete'`，可幂等续跑；检查报告中的失败计划与缺失/损坏文件。存在未完成回填记录时，绑定预览与确认返回 `409 BACKFILL_INCOMPLETE`。
- 回填完成后执行 `npm run sync-maintenance --workspace=@tripatlas/server -- end` 并用 `status` 确认 `active=false`。期间若无法继续切换，按下方回滚边界处理。
- 回滚窗口仅限新版本尚未接受任何同步或命令写入之前：`library_seq` 仍为切换前基线，且无新增 `sync_ops`、已确认绑定、命令回执或对应审计。满足时可停服并恢复切换前数据库备份与 blob 清单（保持或提升 `epoch`）后启动旧版本。
- 一旦接受过任何同步或命令写入，禁止旧镜像原地启动：只能前滚，或停写后通过 `node apps/server/dist/instance/recover-cli.js --backup <备份目录> --apply` 执行受控恢复（`epoch+1`、撤销全部会话/设备凭证/MCP 令牌、轮换分享令牌盐、写 `system.recovery_completed` 审计）。必须明确告知用户切换后的同步写入、命令层写入与冲突解决会丢失；客户端本地副本不会自动清空，再次同步时按 `LIBRARY_EPOCH_CHANGED` 走 fork 预览或快照引导重新收敛。恢复后运行体检与投影一致性校验。
