# 统一 blob 存储、上传暂存与旧票据迁移

> 实现状态：内容寻址 blob 存储、上传暂存模块、旧票据对账/迁移 CLI 与本地旧附件哈希回填已实现；暂存模块当前用于绑定流程，Web 会话态 blob 上传端点与命令层附件登记 Web 调用链路仍待接入（见 [TODO.md](../TODO.md)）。

## 1. 内容寻址 blob 存储（`apps/server/src/blob/store.ts`）

- 内容键：小写 64 位十六进制 SHA-256（也接受 `sha256:` 前缀并规范化）；路径 `DATA_DIR/blobs/<前2位>/<完整哈希>`。
- 写入 `writeBlobBytes`：
  1. 校验 `maxBytes`、`expectedSize`、`expectedSha256`（不匹配抛 `BlobStoreError`：`BLOB_TOO_LARGE` / `BLOB_CORRUPT`）；
  2. 已存在同哈希目标时读取校验：大小与哈希一致则去重返回；损坏（大小或哈希不符）则走临时文件原子替换修复；
  3. 临时文件 `DATA_DIR/blobs/tmp/...` 以 `wx` 创建 → 写完整内容 → `fsync` → 同文件系统 `rename` 原子发布；
  4. 失败清理临时文件，不留下半成品；`verifyBlob` 可校验存在性/大小/哈希，`writeBlobFromFile` 从旧文件复制（不改源文件）。
- 在线票据上传路由（`modules/receipts/routes.ts`）改用 `writeBlobBytes` 落盘，`receipts.storage_path` 为内容寻址路径、`sha256` 为内容哈希；数据库提交仍是可见性唯一切换点。
- 下载 `GET /api/receipts/:id` 通过 `resolveReceiptFilePath` 解析：`storage_path` 不存在时按 `sha256` 回退内容寻址路径，兼容旧 `/api/receipts/:id` URL。
- 上传失败清理 `cleanupUploadedReceiptFiles`：仅当没有 `receipts` 行引用该路径或哈希时才删除文件，避免误删内容去重共享的 blob。
- `createNodeBlobWriter`（`@tripatlas/local-data/node`）为本地旧附件迁移提供同样的临时文件 `fsync` + 原子 rename 写入器。

## 2. 上传暂存与配额预留（`apps/server/src/blob/staging.ts`）

每次上传在 `DATA_DIR/blob-staging/` 建立暂存会话（JSON 元数据 + `.data` 暂存内容）：

- 绑定 `libraryId`（账号计划库）、`planId`、`uploaderUserId`、`fileName`、`mimeType`、`byteSize`、可选预期 `sha256`、`createdAt`、`expiresAt`、`reservationBytes`。
- `createUploadStagingSession`：校验必填字段与字节数，清理过期会话，按 `quotaBytes` 检查所有未过期 `staged` 会话预留之和，不足抛 `QUOTA_EXCEEDED`；会话 ID 高熵随机并做路径格式校验。
- `stageUploadBytes`：校验会话 `staged` 且未过期，校验大小与（提供的）SHA-256，把暂存内容写入 `.data`（原子写）；不进入正式 blob 存储，不对外可见。
- `commitUploadStaging`：校验暂存内容大小/哈希 → `writeBlobBytes` 原子写入内容寻址 blob（含大小/哈希预期再次校验）→ 会话标记 `committed`、记录 `blobPath`、清理 `.data`、释放预留；对已 `committed` 会话幂等返回同一 blob。
- `abortUploadStaging` / `reapExpiredStaging`：取消或过期标记 `aborted` / `expired`，清理暂存内容并释放配额。
- 绑定流程已使用本暂存模块完成“上传暂存 → 数据库事务提交（唯一切换点）→ commit/清理”；后续 Web 会话态上传接口与命令层附件登记沿用同一流程。旧在线票据路由当前直接以内容寻址 blob + 数据库提交作为切换点，行为与之一致。

## 3. 旧票据对账与迁移（`apps/server/src/blob/reconcile.ts` + `cli.ts`）

`reconcileReceipts(db, { dataDir, apply })` 对账：

- **文件**：`receipts.storage_path` 丢失时尝试按 `sha256` 回退到 blob；仍不存在报 `FILE_MISSING`；哈希与 `sha256` 不符报 `HASH_MISMATCH`；大小不符报 `SIZE_MISMATCH`；缺少哈希报 `HASH_MISSING`。
- **旧路径迁移**：非 blob 路径（如旧 `DATA_DIR/uploads/...` 绝对路径）报 `LEGACY_PATH`；`apply` 时把文件内容**复制**到内容寻址 blob（不原地覆盖/删除旧文件），并原子更新 `storage_path` / `sha256` / `size_bytes`。
- **投影对账**：以活跃 `receipts` 行为准重建 `expenses.receipts_json`：剔除悬空 / 墓碑 / 不归属该账单的 ID（`PROJECTION_DANGLING_ID`），补齐缺失的活跃票据 ID（`PROJECTION_MISSING_ID`），保留原顺序；`apply` 时更新投影并递增账单 `revision`。
- **关联异常**：`receipt.expense_id` 指向不存在或非同计划账单报 `RECEIPT_EXPENSE_MISSING`（不可自动修复，未解决）。
- 默认 dry-run 只输出报告，不改库、不复制文件；`apply: true` 修复可修复项，文件缺失 / 内容损坏保持未解决并上报。报告格式 `tripatlas-receipt-reconcile` v1，包含 summary（`issues/fixable/fixed/unresolved/missingFiles/corruptedFiles/projectionsRepaired`）与逐项 issues。

CLI（已加入服务端构建入口）：

```
DATA_DIR=./data DATABASE_URL=file:./data/trip.db node apps/server/dist/blob/cli.js reconcile          # dry-run
DATA_DIR=./data DATABASE_URL=file:./data/trip.db node apps/server/dist/blob/cli.js reconcile --apply  # 迁移/修复
```

## 4. 本地旧附件哈希回填（`packages/local-data/src/blobMigration.ts`）

`scanLegacyAttachmentHashes({ driver, filesStore, blobWriter?, limit?, afterId? })`：

- 只读旧附件文件内容（不改写/不覆盖旧文件），计算 SHA-256（共享纯 TS 实现 `@tripatlas/core/contract` 的 `sha256Bytes`），逐行在事务中写回 `attachments.sha256`；
- 可选注入 `blobWriter`（Node 侧用 `createNodeBlobWriter(rootDir)`）先原子写入内容寻址副本（临时文件 fsync + rename），再提交数据库哈希，崩溃可重跑；
- 分批处理、按 `id ASC` 游标（`afterId` / `nextAfterId` / `hasMore`）续跑；缺失文件报 `FILE_MISSING`、大小与元数据不符报 `SIZE_MISMATCH`，保持 `sha256` 为空并上报，不污染数据；
- 已墓碑附件不参与回填。

## 5. 测试

- `apps/server/test/blob-storage.test.ts`：blob 原子写 / 去重 / 损坏修复 / 预期校验；暂存绑定、配额预留与释放、过期、幂等提交；票据对账 dry-run 与 apply（旧路径迁移、哈希/大小回填、投影修复、缺失/损坏保留）。
- `packages/local-data/test/blobMigration.test.ts`：本地旧附件分批准确回填、源文件不变、缺失/大小不符报告、墓碑排除。
