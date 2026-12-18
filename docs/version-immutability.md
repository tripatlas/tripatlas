# 版本不可变与 version_id 改造

> 实现状态：已完成并合入。本文件记录改造规则与兼容约束，后续命令层与 Web 写路径改造继续遵守；同步首版完成后评估合并进 `docs/sync-design.md`。

## 1. 阶段更新 = 新派生版本

- `PUT /api/plans/:planId/phases` 不再原地更新 `itinerary_versions.phases_json`。
- 服务端 `setPhases`（`apps/server/src/modules/itinerary/service.ts`）在一个事务内：
  1. 锁定计划行（`lockPlan`）并读取当前生效版本（`plans.active_version_id`）；
  2. 按 `revision` 乐观锁自增计划 `revision`（不匹配返回 409，且不产生任何版本）；
  3. 分配 `MAX(version_no) + 1`（含墓碑，版本号不复用）；
  4. 插入一条**新版本**：复制旧生效版本的 `data_json`、`fingerprint`、合同/渲染版本、`source`、`import_level`、`import_report_json`，使用新的 `phases_json`，`derived_from_version_id` 指向旧生效版本 id，`created_by` 记录当前用户；
  5. 仅通过 `plans.active_version_id` 切换到新版本。
- 旧版本行保持不变；`ItineraryRepository.updatePhases` 已删除，不存在原地修改阶段的服务端写入路径（除非直接改库）。

## 2. version_id 成为唯一版本标识

数字 `version_no` 仅作展示与旧客户端兼容映射；跨模块写入/基准比较一律以版本 ID 为准。

### 草稿（`modules/drafts/**`）

- 迁移 `006_version_pointers.sql` 为 `drafts` 增加 `base_version_id`，并按 `(plan_id, base_version_no)` 回填（同号多版本时优先未删除、再按 id 排序）。
- 创建草稿：
  - 优先接受 `base_version_id`（必须属于该计划且未删除；不存在/已删除返回 409；同时提供的 `base_version_no` 不一致返回 400）；
  - 旧客户端仅传 `base_version_no` 时按兼容映射查找版本并写入对应 `base_version_id`（旧版本已物理不存在时保留旧数字行为，`base_version_id = null`）；
  - 响应与详情新增 `base_version_id`，保留 `base_version_no`。
- 冲突与 diff：基准版本按 `base_version_id` 读取（含墓碑版本内容，用于历史 diff）；基准是否为当前生效版本以版本 ID 判断，同时保留数字 `base_version_no < current_version_no` 兼容判定；冲突响应结构仍为 `{ base_version_no, current_version_no }`（兼容旧 UI）。
- 采纳：落成版本的 `derived_from_version_id = 草稿基准版本 ID`；`adopted_version_id` 记录落成版本 ID。

### AI 生成（`modules/ai/generationService.ts` / `generationRoutes.ts`）

- 编辑模式接受 `base_version_id`（优先）与 `base_version_no`（兼容）。`base_version_id` 不等于当前生效版本 ID 返回 409 `version_mismatch`（details 带 `current_version_id`）；数字不匹配同样拒绝。
- 任务 `request_json` 快照记录 `base_version_id` 与 `base_version_no`；生成草稿同时传递 `base_version_id`（优先）与兼容数字。
- 旧任务快照没有 `base_version_id` 时仍按 `base_version_no` 兼容创建草稿。

### MCP（`modules/ai/mcp.ts`）

- `list_trips` 返回 `version_id`（当前生效版本 ID）与兼容 `version_no`。
- `get_trip` 返回 `version_id` + `version_no`（空计划 `version_id: null`、`version_no: 0`）。
- `create_draft` 输入 schema 新增 `base_version_id`（推荐），保留 `base_version_no` 兼容；返回 `base_version_id`。
- `check_draft` 返回 `base_version_id`。

### 版本创建路由（`itinerary/routes.ts` / `service.ts`）

- `POST /api/plans/:planId/itinerary/versions` 新增可选：
  - `base_version_id`：写入新版本 `derived_from_version_id`（基准版本不存在返回 409）；
  - `expected_active_version_id`：仅当当前 `plans.active_version_id` 等于该值时才允许创建，否则 409 `active_version_mismatch`。
- 旧字段保持兼容。

### 分享（`modules/share/**`）

- 生效版本由 `plans.active_version_id` 解析；`mode = 'frozen'` 创建时把生效版本 ID 写入 `share_links.frozen_version_id`。
- 冻结分享读取按 `(plan_id, frozen_version_id)` 精确取版本，**包含已墓碑版本**（`deleted_at IS NOT NULL` 仍可读）；阶段更新产生新版本不会改变旧冻结分享内容。
- 删除版本只写 `deleted_at` 墓碑，不物理删除；冻结分享继续可读。

## 3. 彻底清除前的引用预检

`apps/server/src/modules/plans/purgePreflight.ts` 的 `collectPlanPurgeReferences(db, planId)` 只读盘点：

- 未撤销冻结分享：`share_links.mode = 'frozen' AND revoked = 0`（含 `frozen_version_id`）；
- 未采纳草稿的基准版本引用（`base_version_id` 非空或兼容 `base_version_no > 0`，且 `adopted_version_id` 为空）；
- 已采纳草稿的落成版本引用（`adopted_version_id` 非空）。

物理清除计划/版本/附件的命令层在删除前必须处理上述引用（撤销或转为独立快照、归档/清理草稿），并写审计；不能直接删除仍被引用的版本行。

## 4. 测试

- `apps/server/test/version-immutability.test.ts`：`setPhases` 派生新版本且旧版本不变、指针切换；冻结分享跨阶段更新与版本删除仍可读；草稿以 `base_version_id` 创建/冲突/采纳并记录 `derived_from_version_id`；AI 与版本创建路由按 `base_version_id`/`expected_active_version_id` 拒绝不一致；清除前引用预检。
- 既有 `itinerary-versions.test.ts`、`drafts.test.ts`、`race-hardening.test.ts` 保持通过（数字字段兼容映射）。
