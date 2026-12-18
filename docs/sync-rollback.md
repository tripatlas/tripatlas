# 同步首版回滚规则

本文约束同步首版切换与回滚操作边界，适用于已绑定账号计划库的计划与新同步协议启用场景。

## 可回滚窗口

仅在新版本尚未接受任何同步请求（`/api/sync/v1/*` 写入、绑定发布）或命令层写入（`/api/plans/:planId/sync-commands`）之前，允许回滚到切换前镜像或旧版本。

判定依据：

- `plan_libraries.library_seq` 与 `sync_library_states.library_seq` 仍为切换前基线值；
- 无 `sync_ops`、`sync_bindings_sessions` 已确认记录或 `sync_command_receipts` 新增记录；
- 无新的命令层审计 `plan.command.apply`、`sync.bind.confirm`、`plan.backfill.complete`。

满足条件时可按常规流程停止服务、恢复切换前数据库备份与 blob 清单、保持或提升实例 `epoch`，随后启动旧版本，客户端仍按未绑定空间工作。

## 已接受写入后的禁止事项

一旦接受过任何同步或命令写入：

- 禁止旧镜像原地启动（旧版本无法识别新表、新 epoch 与操作日志，会破坏数据或产生分叉写入）；
- 只能选择前滚到新版本修复；
- 或执行受控恢复：停止写入 → 恢复切换前备份 → 提升 `epoch`（`epoch = max(控制文件, DB 镜像, 备份) + 1`）→ 撤销全部会话、设备凭证与 MCP 令牌 → 轮换分享令牌盐 → 写审计 → 启动。

受控恢复后必须明确告知用户：切换后产生的同步写入、命令层写入与冲突解决将丢失；客户端本地副本不会自动清空，设备再次同步时按 `LIBRARY_EPOCH_CHANGED` 走 fork 预览或快照引导重新收敛。离线设备、已解绑设备、导出文件与历史备份中的副本不受服务端恢复影响。

## 恢复演练与审计

- 历史回填必须在维护窗口内执行：通过 `npm run sync-maintenance --workspace=@tripatlas/server -- begin --reason backfill --owner <操作者>` 激活窗口后再运行回填，完成后 `end`；窗口期间写请求返回 `503 MAINTENANCE_WINDOW`。具体步骤见 [sync-backfill-runbook.md](sync-backfill-runbook.md)。
- 恢复操作统一通过 `instance/recover-cli` 执行并保留 `system.recovery_completed` 审计记录（仅元数据）。
- 恢复前使用备份校验与 dry-run 检查数据库、blob 与 manifest 的缺失或损坏。
- 每次回滚或受控恢复后运行投影一致性与同步体检工具，确认 `library_seq`、`epoch`、投影与 blob 引用一致。
- 自动化演练：`apps/server/test/instance-backup.test.ts` 覆盖“备份 → 同步写入（计划改名、创建计划库）→ dry-run 不改现场 → 受控恢复还原旧状态、epoch+1、撤销设备并写审计”；`sync-maintenance-window.test.ts` 覆盖维护窗口停写→回填→恢复写入。以上为测试环境演练，不作为生产演练记录。
