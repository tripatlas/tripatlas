# 同步回填维护窗口演练手册

本文记录“停写 → 历史回填 → 校验 → 恢复写入”的标准操作顺序，适用于启用同步首版前将符合资格的自有单人计划回填到账号计划库。维护窗口是实例级全局开关，状态保存在 `sync_maintenance_window` 单行表中。

## 1. 进入维护窗口（停写）

先构建服务端产物，再执行：

```powershell
npm run sync-maintenance --workspace=@tripatlas/server -- begin --reason backfill --owner ops
npm run sync-maintenance --workspace=@tripatlas/server -- status
```

- `begin` 需要 `--reason`，写入 `active=1`、原因、操作者、开始时间与更新时间；重复调用覆盖当前窗口信息。
- 窗口激活期间，`maintenanceWindowGuard` 拒绝全部非 `GET`/`HEAD`/`OPTIONS` 请求并返回 `503 MAINTENANCE_WINDOW`（`details` 包含 `reason`、`owner`、`started_at`），因此旧计划路由、登录、绑定、命令层与同步协议写入全部停写；读取与健康检查仍可访问。
- CLI 与服务端使用同一份 `DATABASE_URL` 配置，必须在服务端连接的目标库上执行。

## 2. 执行历史回填

```powershell
npm run backfill --workspace=@tripatlas/server -- --account <userId> [--plan <planId>]
```

- 回填仅允许在维护窗口激活时执行；窗口未激活时 CLI 直接失败并提示先运行 `sync-maintenance begin`。
- 只处理符合资格的自有单人计划：每计划在一个事务内生成确定性的基线操作、迁移旧票据到 blob、校验哈希、投影物化并写入 `plan_library_bindings.backfill_status='complete'`；已完成的计划可幂等续跑。
- 检查回填 JSON 报告中的 `verified`、失败计划与缺失/损坏文件列表；存在失败计划时先修复再继续。

## 3. 绑定前校验

- 已有回填记录的本地计划，绑定预览与确认都会检查回填状态：`backfill_status !== 'complete'` 时返回 `409 CONFLICT`，错误码与原因均为 `BACKFILL_INCOMPLETE`（`details` 带 `plan_id` 与 `backfill_status`）。
- 尚无回填记录的普通本地计划仍可按两阶段绑定流程进入同步库；已绑定计划的投影表与旧表由命令层和回填共享同一投影实现保持等价。
- 切换前用现有投影一致性校验与同步体检工具确认识别到的计划均为 `verified`、日志序号与配额一致。

## 4. 结束维护窗口（恢复写入）

```powershell
npm run sync-maintenance --workspace=@tripatlas/server -- end
npm run sync-maintenance --workspace=@tripatlas/server -- status
```

- `end` 写入 `active=0`、结束时间，幂等；`status` 确认 `active=false` 后写入路由恢复。
- 如果维护期间发生无法继续切换的问题，按 [sync-rollback.md](sync-rollback.md) 判断是否仍处于可回滚窗口；一旦已有同步或命令写入被接受，只能前滚或执行受控恢复。

## 5. 演练记录

- 自动化演练（2026-12-18，SQLite + 真实 Express 应用）：`apps/server/test/sync-maintenance-window.test.ts` 覆盖窗口未激活拒绝回填、窗口内 `POST /api/plans` / 绑定 / 登录全部 `503 MAINTENANCE_WINDOW` 而健康检查可读、窗口内回填完成并校验、结束后绑定恢复 `201`，以及存在未完成回填记录时绑定预览返回 `409 BACKFILL_INCOMPLETE`。
- 该记录为自动化演练，不代表生产环境演练。生产演练应额外记录：执行日期与操作者、服务端版本与数据库类型、备份/manifest 标识、回填报告摘要、体检与投影校验结果、窗口起止时间以及是否触发回滚。
