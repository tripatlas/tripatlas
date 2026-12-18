# 统一数据模型迁移说明

> 实现状态：已完成并合入。本文件记录本地与服务端为同步基线准备的结构迁移及旧数据的明确映射 / 拒绝规则；同步首版完成后评估合并进 `docs/sync-design.md`。

本文件记录本地与服务端为同步基线准备的第一批结构迁移，以及旧数据的明确映射 / 拒绝规则。

## 迁移位置

| 端 | 迁移 | 说明 |
|---|---|---|
| 服务端 | `apps/server/src/db/migrations/005_unified_model.sql` | 单一标准 SQL 文件，SQLite 与 PostgreSQL 共用；SQLite 由迁移器关闭外键、提交前执行 `foreign_key_check`，PostgreSQL 在事务内重建。 |
| 本地 | `packages/local-data/src/localSchema.ts` 的 `LOCAL_MIGRATIONS` 版本 2 `unified_sync_model` | 只追加迁移版本；SQLite 表重建在单事务内完成，失败整体回滚且 `user_version` 不变。 |

## 结构变化

1. **行程版本**
   - 解除 `(plan_id, version_no)` 唯一约束；`version_no` 保留用于展示与兼容，不再保证唯一。
   - 新增 `display_order`（回填为原 `version_no`）、`derived_from_version_id`、`deleted_at`（墓碑）。
   - 移除 `is_active`；生效版本只由 `plans.active_version_id` 单一指针表示；旧数据在指针为空时按原 `is_active = 1` 回填（多行时取 `version_no` 最大、`id` 最小的一行）。
   - 服务端本地/服务端读取层按 `plans.active_version_id` 计算 `is_active` 返回给现有 HTTP / UI 调用方。
   - 删除版本改为写 `deleted_at` 墓碑；墓碑不参与常规列表与查询，但 `version_no` 分配仍计入墓碑，避免复用。
2. **成员**
   - `plan_members` 只保留同步档案：`plan_id, member_id, role, display_name, avatar_url, joined_at, seq, status`。
   - 账号链接拆分到 `plan_member_accounts`：`plan_id, member_id, user_id, contact_type, contact_value`（主键 `(plan_id, member_id)`，级联随成员删除）。
   - 本地备份导出包含两张表；备份恢复会剥离账号链接（`user_id = NULL`、`contact_type = 'none'`、`contact_value = NULL`），`plans.owner_user_id` 归一为 `local-owner`。
3. **票据 / 附件**
   - 服务端 `receipts` 补充 `file_name`（旧数据回填为 `id`）、`sha256`、`deleted_at`；`expense_id` 保留以兼容旧读模型与在线路径，已绑定计划的附件登记与删除由命令层 `attachment.add` / `attachment.delete` 完成，并通过 `sync_blob_refs` 记录引用。
   - `expenses.receipts_json` 是账单的附件 ID 投影列，由投影物化与旧在线上传路径在事务内按活跃 `receipts` 重建；命令层写入不直接修改该列或账单 `revision`。
   - 本地 `attachments` 补充 `sha256` 与 `deleted_at`；新增/已有附件按内容计算 SHA-256（64 位小写十六进制），移除附件写墓碑并删除私有文件。

## 旧 `importLevel` 字段映射 / 拒绝规则

规范寄存器 `itineraryVersion/<id>/content` 要求 `importLevel` 必须显式提供且为 `L0`–`L3` 之一，不设默认值；该约束仅作用于同步命令层 / 寄存器写入层。对历史数据库行与旧备份：

- `NULL`、空字符串或纯空白：迁移映射为 `L0`（历史版本视为完整结构化数据，不拒收）。
- `L0` / `L1` / `L2` / `L3`（修剪首尾空白后）：保留原值。
- 其它任何非空值：不静默归一；迁移通过 `CASE ... ELSE NULL` 触发 `NOT NULL` / `CHECK` 约束失败并回滚整份迁移（服务端记录迁移失败状态；本地 `user_version` 保持在迁移前版本）。旧备份导入遇到该值直接拒绝并报错。
- 迁移完成后 `import_level` 列为 `NOT NULL CHECK (import_level IN ('L0','L1','L2','L3'))`。

## 测试覆盖

- 服务端：`apps/server/test/driver-isolation.test.ts`（双驱动迁移文件选择与表清单）、`apps/server/test/api-contract.test.ts`、`apps/server/test/race-hardening.test.ts`、`apps/server/test/receipts-share.test.ts`、`apps/server/test/db-integration.test.ts`。
- 本地：`packages/local-data/test/unifiedModel.test.ts`（v1 → v2 迁移、脏 `importLevel` 回滚、单一指针与墓碑、附件哈希/墓碑、旧版备份导入与账号链接剥离）。
