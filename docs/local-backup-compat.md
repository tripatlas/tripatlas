# 本地备份兼容与 v2 格式

> 实现状态：已完成并合入；v1/v2 导入兼容规则长期保留，同步首版完成后评估合并进 `docs/sync-design.md`。

共享类型见 `@tripatlas/core` 的 `WorkspaceSnapshot` / `RestoreResult`；实现见 `packages/local-data/src/workspaceStore.ts` 的 `createSqliteBackupPort`。

## 导出（formatVersion 2）

- 仍导出业务白名单表快照（`BACKUP_TABLES`，不含同步元数据表 `SYNC_TABLES`）与内嵌 Base64 附件内容 `files`。
- 新增 `missingFiles: string[]`：活跃附件元数据存在、但当前文件存储没有内容（按需下载尚未取回 / 文件缺失）的附件 ID 排序列表。
  - **不再默认抛错**；有内容可取的附件照常写入 `files`，其余显式记为 `missingFiles`。
  - 导出使用 `missingFiles` 显式记录“元数据有、内容未下载”，恢复时允许仅有元数据，读取该附件内容返回 `NOT_FOUND`（等待按需下载）。
- 格式版本：`format: 'tripatlas-local-backup'`，`formatVersion: 2`。

## 导入（v1 与 v2 长期兼容）

- 接受 `formatVersion: 1` 与 `formatVersion: 2`；其它版本拒绝。
- **旧 v1 结构归一**（按行列特征识别，长期保留）：
  - `plan_members` 扁平列（`user_id` / `contact_type` / `contact_value`）拆分为 `plan_members` + `plan_member_accounts`，并剥离账号链接（`user_id = NULL`、`contact_type = 'none'`、`contact_value = NULL`）；
  - `itinerary_versions.is_active` 转换为 `plans.active_version_id`（同计划取 `version_no` 最大、`id` 最小的 active 版本），并回填 `display_order = version_no`、`derived_from_version_id = NULL`、`deleted_at = NULL`；`import_level` 空值映射 `L0`，非法非空值拒绝；
  - `attachments` 补齐 `sha256` / `deleted_at` 列；`plans.owner_user_id` 归一为 `local-owner`。
- **附件校验**：
  - 每一项内容 Base64 解码后校验字节数不超过 5 MiB、与 `byte_size` 相等，并**计算 SHA-256**；
  - 备份行已有 `sha256` 且与计算值不一致 → 拒绝（`备份中附件哈希不一致`）；旧 v1 行缺少哈希（或为空）时导入即回填计算值；
  - v2 `missingFiles` 中声明的 ID 不要求提供内容，保持仅元数据恢复；
  - 同一附件同时出现在 `files` 与 `missingFiles`、未在两者中声明、多余文件、列表重复/未知 ID 均拒绝；
  - v1 备份不支持 `missingFiles` 标记（出现即拒绝）；无 `files` 字段且存在活跃附件元数据仍按旧规则拒绝。
- **清同步状态**：恢复在单个数据库事务内先按 `RESET_TABLES` 逆序清空（业务表 + `SYNC_TABLES` 同步元数据表），再仅从 `BACKUP_TABLES` 回填业务表；因此从备份恢复得到的是未绑定/无同步状态的本地空间。`WorkspaceStore.clearAll()` 使用同一 `RESET_TABLES`。
- 三套清单已从 `localSchema.ts` 导出：
  - `BACKUP_TABLES`：备份导出/导入白名单（当前等于业务表）；
  - `SYNC_TABLES`：同步元数据表（`packages/local-data` 迁移 v3–v6 创建：`sync_binding` / `sync_member_links` / `sync_maintenance` / `sync_replica` / `sync_cursor` / `sync_outbox` / `sync_applied_ops` / `sync_ack_receipts` / `sync_conflicts` / `sync_blob_cache` / `sync_snapshot_meta` / `sync_merge_state`；永不出现在备份中）；
  - `RESET_TABLES = [...SYNC_TABLES, ...LOCAL_TABLES]`：清空/恢复一起清理的范围。
- 备份导出同样剥离账号 ID：`plans.owner_user_id` 归一为 `local-owner`，`plan_member_accounts` 的 `user_id = NULL`、`contact_type = 'none'`、`contact_value = NULL`；本地 `itinerary_versions.created_by` 统一写计划内 owner 成员 ID。
- 失败回滚：文件写入失败或数据库插入失败时，恢复原数据库事务与旧附件文件集合；结果返回 `attachments`（恢复的活跃附件元数据数）与 `missingAttachments`（仅元数据、无内容数）。

## 测试

- `packages/local-data/test/workspaceApp.test.ts`：原有备份/恢复/缺文件/大小不一致/回滚/旧无 files 备份场景。
- `packages/local-data/test/unifiedModel.test.ts`：v1 旧列导入、哈希计算与账号剥离；v2 `missingFiles` 导出/恢复；篡改内容哈希不一致拒绝；矛盾标记拒绝。
