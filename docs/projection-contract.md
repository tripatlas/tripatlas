# 服务端投影契约（TODO 4.2）

共享实现位于 `@tripatlas/sync` 的 `projection.ts`：输入 `PlanProjection`（共享合并引擎输出）与账号链接表，输出旧表投影列与只读读模型。所有函数不读时钟、随机数或平台 API，保证服务端、Web 与移动端对同一操作日志得到逐字节一致的派生结果。

## 1. 计划投影列（`derivePlanProjectionColumns`）

| 旧列 | 来源寄存器 / 规则 | 缺失 | 冲突 |
|---|---|---|---|
| `name` | `plan/title`（字符串） | `null` | `null` |
| `origin` | `plan/origin`（字符串或 `null`） | `null` | `null` |
| `destinations_json` | `plan/destinations` 的稳定 JSON | `[]` | `[]` |
| `start_date` / `end_date` | `plan/dates.from` / `.to` | `null` | `null` |
| `headcount` | `plan/travelers`（非负安全整数） | `null` | `null` |
| `budget_low_cents` / `budget_high_cents` | `plan/budget.minYuan` / `.maxYuan` × 100（安全整数） | `null` | `null` |
| `roles_json` | `plan/memberRoles` 字符串数组 JSON | `[]` | `[]` |
| `preferences_json` | `plan/preferences` 规范 JSON（键按 UTF-8 字节序） | `{}` | `{}` |
| `accommodation_standard` | `plan/accommodationStandard` | `null` | `null` |
| `notes` | `plan/notes` | `null` | `null` |
| `active_version_id` | 共享投影 `activeVersionId`（由 `plan/activeVersionId` 与版本生命周期派生；冲突时 `null`，状态见 `active_version_status`） | `null` | `null` |
| `active_version_status`（非持久列） | `active / none / conflict / tombstoned / missing / content_conflict` | — | — |
| `status` / `deleted_at` | `plan/lifecycle`：`deleted = true` → `archived` + `deletedAt`，否则 `active` + `null` | `active` / `null` | 保守按未删除（`active` / `null`），`lifecycle` 字段保留 `conflict` 供上层显式处理 |
| `owner_user_id` | 见 §2 | `null` | `null` |
| `public_roster_json` | 见 §3 | `[]` | 见 §3 |
| `search_text` | 见 §4 | `""` | 冲突字段不参与 |
| `revision` | 见 §5 | — | — |
| `projection_etag`（非持久列） | 见 §5，`sha256:<hex>` | — | — |

`created_at` / `updated_at` / `subtitle` / `currency` / `must_visit_json` / `avoid_json` / `special_needs` / `days` / `headcount_pending` 属于历史在线字段或服务端元数据，不属于同步寄存器，也不由共享投影派生；新命令层不把它们当作可同步事实。

## 2. `owner_user_id`

账号链接不在同步寄存器中，由服务端维护的 `memberId → userId` 映射提供：

- 恰好存在一个成员：角色寄存器 resolved 为 `owner` 且生命周期寄存器 resolved 为 `active`；
- 且该成员在账号链接中存在非空 `userId`；
- 满足以上条件输出该 `userId`，否则输出 `null`（无 owner、多个 owner、owner 生命周期冲突、owner 未绑定账号均返回 `null`，由资格校验或命令层拒绝，不猜测）。

## 3. `public_roster_json`

- 仅包含生命周期寄存器 resolved 为 `active` 的成员（`left`、生命周期冲突或缺失的成员不进入花名册）；
- 排序键：`seq ASC`（`seq` 冲突或缺失视为 `Number.MAX_SAFE_INTEGER`），并列时按 `memberId` UTF-8 字节序升序；
- 每项固定为 `{ "display_name": string }`（与分享域零账单字段契约一致）；
- `profile` 冲突时显示名使用占位 `（冲突待解决）`；`profile` 缺失或空串使用占位 `（未命名成员）`；
- 输出为稳定 JSON 文本；服务端在线成员写入路径（创建计划、邀请接受、角色变更、移除成员）与计划创建已改为调用同一 `derivePublicRosterJson`，不再手写排序与 JSON。

## 4. `search_text` 完整公式

`derivePlanSearchText({ title, origin, destinations, notes })`：

1. 取 `[title, origin, ...destinations, notes]`，丢弃非字符串与空串；
2. 每段做 Unicode NFC、连续空白折叠为单个 ASCII 空格并去除首尾空白；
3. 丢弃处理后为空的段；
4. 以单个 ASCII 空格连接；
5. 整体 `.toLowerCase()`（不依赖区域设置）。

它等价于：`normalize(parts).join(' ').toLowerCase()`。

- 只有 resolved 的 `plan/title`、`plan/origin`、`plan/destinations`、`plan/notes` 进入公式；冲突 / 缺失字段整体省略，不挑选候选。
- 服务端在线写入路径已统一调用该函数：创建计划写入完整公式；`PATCH /api/plans/:id` 在 `name` / `origin` / `destinations` / `notes` 任一变化时读取当前行并合并出完整新值重算 `search_text`（修复旧实现只在改 `name` 时用不完整字段重算、且 SQL 过滤掉 `search_text` 列的问题）。
- 管理员搜索 `p.search_text LIKE ?` 使用 `query.q` 的小写子串，保持既有查询兼容。

## 5. 确定性 `revision` 与 `projection_etag`

`projectionCanonicalSnapshot(projection)` 由以下内容构成规范 JSON：

- `planId`、`lifecycle`、`deleted`、`activeVersionId`、`activeVersionStatus`；
- 所有寄存器路径按字节序排序，每项包含 `register`、`status`、resolved 时的 `valueHash`、以及按 `opId` 字节序排序的候选 `{ opId, valueHash }` 列表。

- `revision = parseInt(sha256(domain + canonicalJson(snapshot)).slice(0, 13), 16)`，domain 为 `tripatlas.sync.projection-revision.v1\n`，结果为 52 位安全整数；投影内容、候选集合或生效指针任一变化都会改变 revision，同一投影在任意端得到同一整数。
- `projection_etag = 'sha256:' + sha256('tripatlas.sync.projection-etag.v1\n' + canonicalJson(snapshot))`。
- 在命令层接管之前，旧在线 CRUD 仍沿用 `plans.revision` 的乐观锁自增计数器；命令层物化后以共享投影派生值为准，禁止再把自增计数器当作跨端可同步事实。

## 6. 分享缓存失效

`computePlanShareCacheTag(input)` 位于同一共享模块，domain 为 `tripatlas.sync.share-cache-tag.v1\n`，对以下字段做规范 JSON 哈希：

- `planRevision`、`name`、`subtitle`、`origin`、`destinationsJson`、`headcount`、`startDate`、`endDate`、`days`、`publicRosterJson`、`deletedAt`；
- `itineraryVersionId`、`itineraryFingerprint`。

`modules/share/service.ts` 的公开分享缓存键改为 `${SHARE_CACHE_PREFIX}${tokenHash}:${cacheTag}`（替换旧的 `${tokenHash}:${versionId}`）。于是：

- 行程版本切换：`itineraryVersionId` / 指纹变化 → 新键；
- 计划资料（名称、副标题、出发地、目的地、人数、日期、天数、删除状态）修改或成员/花名册变化 → 字段或 `publicRosterJson` / `planRevision` 变化 → 新键；
- 冻结分享：仍按冻结版本 ID 读取，同时标签包含计划当前公开字段与花名册变化，计划资料修改后冻结页也立即反映最新计划资料；
- 链接撤销仍清空整个 `share:pub:` 前缀，保留原失效路径。

`ShareRepository.findPublicPlan` 补充读取 `revision`，行程版本读取补充 `fingerprint`，未新增对成员 / 记账表的访问，分享域物理隔离不变。

## 7. 管理员读模型（`deriveAdminPlanReadModel`）

| 字段 | 派生规则 |
|---|---|
| `plan_id` / `name` / `origin` / `destinations` / `start_date` / `end_date` / `owner_user_id` | 同 §1–§2 |
| `lifecycle` / `status` / `deleted` | 同 §1（`plan/lifecycle`） |
| `active_version_id` / `active_version_status` | 同 §1 |
| `member_count` | 生命周期 resolved 为 `active` 的成员数 |
| `itinerary_version_count` | 存在 `content` 寄存器且未因 `lifecycle.deleted = true` 墓碑的版本数（内容冲突版本仍计入可见条目） |
| `has_expenses` | 至少一个账单：`revision` 寄存器 resolved 且未被 `lifecycle.deleted = true` 墓碑 |
| `revision` / `projection_etag` | 同 §5 |

`created_at`、`updated_at`、`last_login_at` 等时间与账号状态属于服务端元数据，不进入投影派生。在线管理员 SQL 读模型在命令层接管前仍读取旧表；命令层落地后统一读取此派生模型（或由其物化的读模型列），两处结果须由投影一致性测试校验。

## 8. `expenses.receipts_json` 派生

`deriveExpenseAttachmentIds(projection, expenseId)`：

- 读取 `expense/<id>/revision` resolved 值中的 `attachmentIds`，保持修订内顺序；
- 仅保留 `attachment/<id>/meta` resolved 且 `lifecycle` 非冲突、非 `deleted = true` 的附件 ID；
- 元数据冲突 / 缺失、生命周期冲突 / 墓碑的附件不挂到账单投影；URL 层面附件 ID 不变，兼容旧 `/api/receipts/:id` 映射。

## 9. 测试

- 共享内核：`packages/sync/test/projection.test.ts`（搜索文本公式、花名册占位与排序、owner 派生、全部投影列、revision/etag 冲突变化、分享标签、管理员读模型、账单附件投影）。
- 服务端：`apps/server/test/projection-contract.test.ts`（在线 `search_text` 全字段更新、花名册公式、分享缓存随计划资料/成员变化失效）。
