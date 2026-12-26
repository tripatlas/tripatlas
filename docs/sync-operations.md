# 同步运维、日志、审计与演练

本文汇总同步功能的服务端日志/审计边界、保留期与可执行运维检查；部署拓扑见 [sync-deployment.md](sync-deployment.md)，协议与备份恢复流程见 [sync-design.md](sync-design.md)。

## 1. 日志与可观测性

- 运行日志默认输出单行 JSON（`requestLogger`/`logger`；`LOG_FORMAT` 默认 `json`，只有显式设为 `pretty` 才输出便于人读的文本格式，建议仅本地排障使用；`LOG_LEVEL` 默认 `info`）：只包含时间、级别、事件名、`route`、`method`、`status`、`durationMs`、`requestId`、`actorId`、脱敏 `ip` 与错误码/脱敏原因等元数据。
- 禁止记录请求/响应正文、令牌、授权头、密码、模型 Key、计划标题、备注、文件名与完整邮箱；`logger.redact` 与 `errorHandler` 只输出白名单字段与截断后的结构化原因。未匹配路由统一记录为 `unmatched`，不记录原始路径。
- 可观测性指标只允许延迟、数量、字节数与错误码（如 `sync.push`/`sync.pull` 的周期计数、耗时、字节、`code`）；不记录计划内容、附件内容或令牌。
- 溯源：HTTP 日志与审计用 `requestId` 串联；配额拒绝写审计 `sync.quota.denied` 并只包含元数据。
- 移动端探针与日志：`console.log('[PROBE] ...')`/原生 `logcat` 不输出令牌、密钥、密码或授权头；`apps/mobile/scripts/check-release-secrets.mjs` 提供 `findSecretKinds`（发布产物）与 `findSensitiveLogLeaks`（探针/logcat），`device-smoke.mjs` 在设备冒烟时扫描 `logcat`，移动端测试静态扫描源码拦截敏感日志。

## 2. 审计覆盖清单

审计只能经 `apps/server/src/lib/audit.ts` 的 `writeAudit`/`writeDeniedAudit` 写入，表 `audit_log` 只增不改，应用不提供修改/删除 API。审计范围：

- 平台与账号：`platform.user.grant_superadmin`、`platform.user.revoke_superadmin`、`platform.user.ban`、`platform.user.unban`、`platform.user.password_reset`、`platform.user.password_sync`、`account.deletion.request`、`account.deletion.cancel`、`account.deletion.finalize`（到期执行成功记为 `result=success, reason=cooling_off_elapsed`，存在阻塞项时记为 `result=failed, reason=preconditions_unresolved` 且同一申请周期只记一次）、`auth.register`（注册成功时记录注册模式、是否通过邮箱验证、是否通过邀请链接，不记录密码 / 验证码 / 邀请令牌）、`auth.password_reset.request/confirm`（自助找回密码发码与重置成功，不记录验证码 / 新密码）、`platform.registration_policy.update`、`platform.mail_config.update`、`platform.mail_config.test`、`platform.invite_link.create`、`platform.invite_link.revoke`（仅记录有效期、名额与 token 末位提示等元数据，不记录 token 明文）、`auth.handoff_exchange`（登录移交码兑换设备凭证）、`platform.ai_config.create/update/enable/disable/delete/test`、`platform.ai_settings.update`、`platform.mcp_config.update`、`mcp.tool_call`（MCP 正式写回另写 `plan.command.apply`）；
- 平台只读与治理：`platform.plan.list/view/flag`、`platform.plan.break_glass.grant`（二次确认、原因必填、默认 15 分钟限时授权，`ADMIN_BREAK_GLASS_TTL_MINUTES` 可配置）、`platform.plan.break_glass.revoke`、`platform.plan.content.view`（仅记录授权 ID、到期时间与版本/账单/附件计数等元数据，不含正文）、上述 break-glass 动作的拒绝/失败尝试（`_denied` 或 `result=failed`）、`platform.expense.amount_update/payment_act`、`platform.share_link.delete`、`platform.user.list`、`audit_log.view`、`platform.access.denied`；治理动作不写入或修改同步寄存器/库状态；
- 计划协作与生命周期：`plan.member.invite/accept/role_change/remove/leave/unlink`（主动退出与解绑账号链接仅记录成员与角色元数据）、`plan.lifecycle.delete/restore`（共享计划软删除立即撤销公开/冻结分享并记录撤销数量，恢复不重新生效）、`plan.share_link.create/revoke`（在线显式开启/撤销公开分享，仅记录模式、有效期、是否设密、最大访问数等元数据，不记录令牌或密码）、`plan.ownership.transfer`（已绑定计划记录迁移前后 owner/成员、库与 epoch、基线操作数与迁移 blob 数等元数据）、`draft.create/geocode/adopt/reject/discard`；
- 同步域：`device.register/revoke/rotate`、`sync.bind.confirm`、`plan.command.apply`、`sync.quota.denied`、`sync.projection.rebuild`、`plan.purge`（含 owner 确认 `owner_purge`、回收站过期自动清除 `recycle_bin_expired` 及引用未解除跳过 `result=failed, reason=purge_references_unresolved`）、`compliance.data.purge`（后台单条数据物理清除：成功与阻塞均只记录实体类型/ID、引用阻塞计数、删除计数与库 epoch 等元数据，阻塞以 `result=failed`、`reason=entity_not_tombstoned|purge_references_unresolved` 记录）；
- 实例恢复与迁移：恢复完成写入 `system.recovery_completed` 审计（目标 `system`，记录恢复计划与代次提升）；跨实例离线迁移写入 `instance.migration.export` 与 `instance.migration.import`（导入 ID 冲突写 `result=failed, reason=id_conflict`，仅记录主账号、来源/目标实例 ID 与 epoch、各表计数与冲突表名，不记录正文或令牌）；运营单计划迁移写入 `operator.plan.migrate`（仅记录所有者/成员、库与 epoch、基线操作数与迁移 blob 数）；默认管理员种子与口令同步也写审计。

审计快照只记录摘要：敏感键名（password/secret/token/credential/contact/phone/email/note/cookie/authorization 等）打码为 `[redacted]`，数组只记录长度/标量摘要，字符串截断为 200 字符；不保存完整载荷。

### 保留期

- `audit_log` 在应用内只增不改，没有删除接口、后台自动清理任务或保留期配置项；保留期限由部署方通过外部归档与访问控制落实。
- 达到保留期的归档/清理由部署方在停机维护时完成：先按备份流程导出数据库，再对 `audit_log` 做受控归档；生产审计与业务备份分开存放，不删除未归档的近期审计。
- 审计随数据库备份保留；恢复较早备份会恢复备份时点的审计记录，不会恢复备份之后的事件，应在恢复演练中一并核对。

## 3. 运维检查与演练

1. **备份与恢复 dry-run**：按 [sync-design.md](sync-design.md) 使用 `createServerBackup`/`recoverInstance`（CLI：`node apps/server/dist/instance/recover-cli.js --backup <backupDir>`，不带 `--apply`）检查备份清单、缺失/损坏文件与计划提升的 epoch；核对 stdout 报告的 `nextEpoch` 与 `previous` 状态。
2. **同步体检**：`npm run health --workspace=@tripatlas/server` 输出库/epoch/最新序号、未压缩日志、孤立或缺失 blob、过期绑定会话与未清理暂存。
3. **票据对账 dry-run**：`node apps/server/dist/blob/cli.js reconcile`（不带 `--apply`）只报告缺失/损坏票据、哈希/大小异常与 `receipts_json` 投影偏差，修复需显式 `--apply`。
4. **投影一致性**：`npm run projection --workspace=@tripatlas/server -- --verify` 对合并状态与投影做一致性检查；`npm run projection --workspace=@tripatlas/server -- --apply` 才从合并状态与操作日志重建投影。
5. **同步一致性恢复**：恢复较早备份、游标超前或账号库代次变化后，设备端按错误矩阵处理（`CURSOR_AHEAD`/`LIBRARY_EPOCH_CHANGED` 本地领先时 fork 预览，否则快照引导并保留待发送修改；`PLAN_PURGED` 只清对应计划；`LIBRARY_PURGED` 清同步状态但保留本地业务数据）。演练后执行 `npm run health --workspace=@tripatlas/server` 与 `npm run projection --workspace=@tripatlas/server -- --verify`，并用两台设备确认收敛。
6. **回收站过期清理**：先执行 `npm run recycle-bin --workspace=@tripatlas/server -- sweep --dry-run` 核对将清除的过期计划；正式执行去掉 `--dry-run`。过期计划若仍存在未撤销冻结分享、草稿基线或已采纳版本引用会被跳过，告警日志事件 `plan.recycle_bin_skipped` 与 `plan.purge`（`result=failed`）审计记录阻塞计数，解除引用后下一轮自动清除；已绑定计划清除会提升库 epoch 并要求离线设备按错误矩阵重新引导。
7. **单条数据合规清除**：先执行 `npm run compliance --workspace=@tripatlas/server -- purge --plan-id <planId> --kind <itinerary_version|expense|attachment> --id <entityId> --reason <原因> --dry-run` 核对目标是否已墓碑及阻塞引用；确认后去掉 `--dry-run`。仅已墓碑实体可清除，被生效指针、派生版本、草稿、冻结分享或其他账单引用的实体返回阻塞并写 `compliance.data.purge` 失败审计；已绑定计划清除会提升库 epoch 并压缩操作日志与快照，提交后回收无引用附件与 blob。
8. **账号注销到期清扫**：用户可在个人管理页自助申请注销（默认 7 天冷静期，可通过 `ACCOUNT_DELETION_COOLING_OFF_DAYS` 配置；`ACCOUNT_DELETION_SWEEP_INTERVAL_MS` 默认 1 小时，0 禁用后台定时清扫），名下有未处理计划（含回收站）或仍为超级管理员时申请被阻止并返回阻塞项；冷静期内可撤销。运维可先执行 `npm run account-deletion --workspace=@tripatlas/server -- sweep --dry-run`（可加 `--now <iso> --limit <n>`）核对到期账号，再去掉 `--dry-run` 执行。到期清扫再次校验前置条件，通过后吊销全部会话/设备凭证/MCP 令牌、解除成员账号链接并匿名化用户行（释放原邮箱），存在阻塞项时跳过并写告警日志与一次失败审计。
9. **MCP 与平台 AI 正式写回**：超管需在平台 MCP 接入配置中显式开启 `allow_direct_write`（默认关闭，关闭 MCP 接入时自动收敛为关闭；`platform.mcp_config.update` 审计记录该开关）后，MCP 的 `create_version` / `adopt_draft` 才暴露并可调用；在已绑定计划上分别经 MCP `create_version` / `adopt_draft` 或平台 AI `POST /api/ai-generations/:jobId/adopt` 触发 `version.create` / `draft.adopt` 命令；核对 `plan.command.apply` 审计的 `actor_member_id` 为目标计划有效成员、`mcp.tool_call` 记录工具结果，以及同幂等键重放不新增操作/审计、`expected_active_version_id` 过期返回 `409 CONFLICT`。
10. **平台管理 break-glass 计划正文**：超管默认只读取计划元数据；需要查看正文时经 `POST /api/admin/plans/:planId/break-glass` 二次确认并填写原因取得限时授权（默认 15 分钟），再以 `GET /api/admin/plans/:planId/content?grant_id=...` 读取，结束后调用 `DELETE /api/admin/break-glass/:grantId` 撤销。核对 `platform.plan.break_glass.grant/revoke`、`platform.plan.content.view` 及 `_denied` 审计，确认正文读取审计只含授权 ID 与计数等元数据且不修改同步寄存器/库状态。
11. **已绑定计划跨账号所有权转移**：由当前 owner 在团队页发起转移（`POST /api/plans/:planId/transfer-ownership`），核对源库与目标库 `epoch` 各提升 1、绑定迁至目标账号计划库、源库快照不再包含计划并记录 `purgedPlanIds`、目标库保留基线操作日志且新快照包含计划、投影/成员角色/账号链接已更新、blob 引用与源/目标库配额已迁移、`plan.ownership.transfer` 审计仅含元数据；确认存在开放冲突、目标成员匿名/同账号或目标库配额不足时请求失败且原角色、绑定、同步状态与 blob 引用均回滚。
12. **多人协作收尾与多设备权限收回**：成员主动退出（`POST /api/plans/:planId/leave`，未结清余额需 `confirm`）或 owner/admin 解绑账号链接（`POST /api/plans/:planId/members/:memberId/unlink`）后，核对已绑定计划分别写入 `member.leave` / `member.unlink` 命令与 `plan.member.leave` / `plan.member.unlink` 审计、`plan_member_accounts.user_id` 已清空；该账号的多台设备经 `/api/sync/v1/shared` 发现不再返回计划且快照返回 `403 shared_plan_not_member`，权限收窄前产生的越权离线操作按操作返回 `rejected_permanent/FORBIDDEN`。设备端共享同步 pass 清理副本并记录 `removedPlans` 原因与 `roleChanges` 提示。
13. **共享计划生命周期、冻结分享与公开访问**：共享/已绑定计划软删除后核对全部未撤销公开分享（含冻结分享）立即失效（`410 LINK_REVOKED`）、写入 `plan.lifecycle.delete` 与 `plan.command.apply` 审计，而同步绑定、账号成员保持不变；恢复后核对 `plan.lifecycle.restore` 审计且分享链接不自动重新生效。公开分享 API 与 `/s/:token` 预渲染共用 frozen 版本、撤销/过期与最大访问次数/访问计数规则，`/s/:token` 按 IP 限流。彻底删除前若存在未撤销冻结分享、草稿基线或已采纳版本引用，`POST /api/plans/:planId/purge`（或已绑定 `sync-commands/purge`）返回 `409 purge_references_unresolved` 并写 `plan.purge` 失败审计；解除引用后再次确认成功清除并写成功审计，未绑定计划同步删除投影与依赖行。核对 `plan.share_link.create/revoke` 审计不含令牌与密码。
14. **跨实例迁移包与运营单计划迁移**：导出按 `npm run migration --workspace=@tripatlas/server -- export-account --account <id|email> --package-dir <dir> --reason <理由>` 执行，核对主账号会话/设备凭证/MCP 令牌已撤销且写 `instance.migration.export` 元数据审计；导入按 `npm run migration --workspace=@tripatlas/server -- import-account --package-dir <dir> --reason <理由>` 执行，核对清单/文件哈希校验、ID 冲突返回 `409 CONFLICT` 且不落库、原分享令牌失效且重建 URL 生效、附件/blob 可读、同步库与实例 `epoch` 提升 1、导入账号原口令不可用且写 `instance.migration.import` 审计。运营单计划迁移使用 `npm run migration --workspace=@tripatlas/server -- migrate-plan --plan-id <id> --from-account <id|email> --to-account <id|email> --confirm-plan-id <id> --reason <理由>`，核对未绑定/已绑定计划归属与成员角色迁移、同步库 epoch/基线操作/blob 引用迁移及 `operator.plan.migrate` 元数据审计。
15. **管理员重置密码与账号封禁**：管理员调用 `POST /api/admin/users/:userId/password-reset` 获取一次性 `reset_token`（只在本次响应返回，不写日志），由用户在公开端点 `POST /api/admin/password-reset/consume` 提交 `reset_token` 与至少 8 位的新密码完成重置，并撤销该账号全部会话、设备凭证与 MCP 令牌。临时封禁经 `POST /api/admin/users/:userId/ban` 设置 `banned_until`，到期后在登录、会话与设备鉴权时自动恢复为 `active`；永久封禁（`banned_until` 为空）不自动恢复，解封调用 `POST /api/admin/users/:userId/unban`。核对 `platform.user.password_reset` 与 `platform.user.ban/unban` 审计。
16. **注册策略、邮箱验证、邀请链接与邮件服务**：超管在平台管理页「访问控制」或经 `GET/PUT /api/admin/registration-policy` 维护 `open` / `invite_only` / `closed` 三态与邮箱验证开关；在 `GET/PUT /api/admin/mail-config` 配置 SMTP（密码只写不读，落库为密文）并用 `POST /api/admin/mail-config/test` 发送测试邮件，只有测试成功才允许开启邮箱验证；修改配置或测试失败会作废验证并自动关闭开关。`POST /api/admin/invite-links` 创建邀请链接（默认 7 天有效、可设置名额上限），完整 token 与 `/join/:token` 链接只在创建响应出现一次，列表仅显示状态（有效 / 已用完 / 已过期 / 已吊销 / 已暂停）与末位提示；禁止注册时链接只显示「已暂停」，恢复后继续有效；通过链接注册成功的账号可在 `GET /api/admin/invite-links/:id/users` 查看（邮箱脱敏），名额扣减与建用户同事务且并发不超卖，验证码失败不扣名额，账号注销不退还名额。开启邮箱验证后，注册前先调用 `POST /api/auth/register/email-code` 获取 6 位验证码（10 分钟有效、一次性、同码最多错 5 次、同邮箱 60 秒重发冷却、同邮箱每小时上限），验证码只存 HMAC 哈希；已注册邮箱申请注册验证码仍返回统一成功文案但邮件提示已有账号。忘记密码经 `POST /api/auth/password-reset/request` 与 `/confirm` 完成（仅邮件服务已验证后开放，未配置或未验证时登录页不展示该入口、服务端拒绝发码），未注册邮箱同样返回统一成功文案但不发信，重置成功后撤销该账号全部会话、设备凭证与 MCP 令牌。核对 `platform.registration_policy.update`、`platform.mail_config.update/test`、`platform.invite_link.create/revoke`、`auth.register`、`auth.password_reset.request/confirm` 审计：仅记录模式开关、验证状态、有效期、名额与计数等元数据（备注等敏感键按摘要规则打码），不含密码、验证码与令牌明文。
17. **当前内容、存档与编号版本分开核对**：日常就地编辑、切换页面或离开页面只产生或更新 `kind=snapshot`、`version_no IS NULL` 的当前生效行并移动 `active_version_id`，不占版本号、不新增存档、不出现在历史版本列表；显式保存命名存档生成带 `archive_kind=named` 的不可变行（对成员可见、不影响当前行程），应用草稿 / 恢复存档 / 导入覆盖 / AI 或 MCP 批量改写前按需生成 `archive_kind=auto` 的自动存档行并保留最近 10 条、最长 30 天；导入、恢复、阶段更新以及旧编号版本入口仍生成编号版本，内容无变化时不新增行。核对数据库约束（编号版本必须有非空唯一 `version_no`、快照与存档行必须为 `NULL`）、存档恢复/提升/删除权限（恢复需写权限，删除仅创建者或 plan owner/admin）和快照回收：生效快照、被草稿/冻结分享/派生版本引用的快照、存档行与最近一条未引用快照保留，其余写 `deleted_at` 墓碑；未绑定计划路由、已绑定命令层（含 bound 计划存档路由白名单）与 Web/移动本地投影三处语义一致。

## 4. 规模与性能验证

- SQLite 基线：在多设备副本下批量推送并校验落库/拉取计数与耗时上限，作为回归基线。
- PostgreSQL：设置 `TEST_DATABASE_URL=postgres://user:pass@host:5432/db` 后运行 `npm test --workspace=@tripatlas/server`，验证 PostgreSQL 方言、并发事务串行化与迁移等价。
- 大规模数据（大计划、多版本、大量账单、多设备并发）建议在预发布环境按与生产同量级的数据导入后执行上述测试与 `health-cli`/`projection-cli --verify`，关注推送/拉取耗时、检查点生成长度、库行锁等待与数据库增长；不要用生产真实内容做压测。
- 发现性能退化时先检查是否触发全量投影重建、未压缩日志过多或冲突候选膨胀，再决定调大检查点频率或优化查询，不通过关闭快照上限或审计绕过。
