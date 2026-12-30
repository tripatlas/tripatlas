# 账号计划库与跨设备同步设计基线

本文是账号计划库与跨设备同步的设计基线与实现契约。实现以本文术语、字段、不变量与错误码为准；尚未完成的事项以 [TODO.md](../TODO.md) 为准。

## 0. 术语与基本原则

| 术语 | 含义 |
| --- | --- |
| 本地空间 | 设备上独立的 SQLite 工作空间（独立数据库、附件命名空间、备份与维护锁），拥有仅存本机的 `spaceId`；设备级注册表维护空间列表与当前活动空间 |
| 账号计划库 | 服务端按账号划分的计划库，由 `libraryId` 标识，包含操作日志、快照、blob 与设备记录 |
| 绑定 | 本地空间与账号计划库之间的显式关联；绑定后本地空间成为该库的完整离线副本 |
| 可同步计划 | 账号自有且未删除、默认进入账号计划库并成为同步计划（见 §1.2）的计划 |
| 寄存器 | 计划内最小可写事实单元，由寄存器路径标识 |
| 候选 | 某寄存器当前活跃的一次写入，身份为 `(register, opId)`，来源为 `(replicaId, replicaSeq)`，载荷含 `value` 与 `valueHash` |
| 副本 | 一次安装或一次化身（incarnation）的写入序列，由 `replicaId` 标识 |

基本原则：

- 离线优先：未登录、无服务端地址时本地 App 功能完整。
- 显式绑定：登录或连接服务端不改变本地空间，只有用户确认“合并此空间并开启同步”才建立同步关系。
- 候选不丢：合并只追加与覆盖，不静默删除候选；并发冲突保留全部候选并允许显式解决。
- 确定性：合并、校验、哈希与冲突标识不依赖时钟、随机数或区域排序。
- 单一入口：已绑定计划的写入只能经服务端命令层进入操作日志，再由共享合并引擎物化投影。

## 1. 目标、范围与三状态

### 1.1 目标

- 本地 App 不登录、不配置服务端地址也能完整离线使用。
- Web 端登录自托管服务端后直接使用账号计划库（在线模式）。
- 本地登录后仅显示连接状态；只有用户显式确认“合并此空间并开启同步”，本地空间才成为账号计划库的完整离线副本。
- 绑定后，Web、绑定设备与新手机围绕同一账号计划库收敛：离线修改联网后补齐，并发冲突保留候选并可显式解决。

### 1.2 同步范围

账号自有计划默认属于个人账号计划库的可同步范围：

- 计划属于当前账号（`owner_user_id` 为当前账号），存在且仅存在一个状态为 active 的 owner 成员并与账号绑定；
- 计划未删除才能作为活跃计划自动进入账号库（回收站状态不自动入库）；本地回收站计划在首次绑定时仍按 fork 规则上传并保留，与账号库同 ID 存活计划形成生命周期冲突；
- 匿名旅行同伴允许存在。

账号协作者、未完成邀请与公开分享链接不再阻止入库，也不再存在“在线专用计划”这一计划类型：账号自有的活跃计划默认进入个人账号计划库成为同步计划；其他账号成员通过 §13 的共享计划离线副本参与协作，不进入其个人账号计划库。公开分享生命周期与在线协作/共享按 §10、§13 规则执行，并与同步归属解耦。

草稿（AI 生成、AI 编辑、手动整理与导入预存产生的待确认方案）不属于计划寄存器，也不属于共享计划副本：草稿只属于「计划 × 作者账号」，只有作者本人及其同账号设备可见，其他协作者（含 owner/admin）、共享副本、公开分享、计划导出与版本历史都看不到草稿；采纳后生成的正式版本才进入计划寄存器供其他成员可见。草稿通过独立的私有草稿通道随账号同步（§13.4）：本地空间只有在已绑定账号计划库或存在共享副本且凭证有效时才同步，否则仅保存在本机。

### 1.3 明文与端到端加密

当前不做端到端加密。服务端需要读取明文数据以支撑 Web、分享与投影，备份同样为明文。绑定确认文案必须明确说明：上传整个本地空间内容、服务端与备份对数据明文可读、无 E2EE、将下载账号库全部可同步计划。私有草稿同样为明文存储：服务端与备份可读，草稿只对其他协作者不可见，不构成端到端加密。

### 1.4 首次合并与绑定后语义

- 首次合并按计划 ID 取并集：本地独有计划上传，账号库独有计划下载，同 ID 计划按 fork 合并规则处理；同名不同 ID 保留两份。不按名称匹配，缺失不等于删除。
- 绑定后的计划是账号库的完整离线副本；Web、其他绑定设备与新手机对新计划的修改最终收敛。
- 冲突保留候选，不自动选值，只能显式解决。

### 1.5 三状态

| 状态 | 进入条件 | 本地数据 | 网络行为 | 离开方式 |
| --- | --- | --- | --- | --- |
| 未绑定本地空间 | 默认状态 | 完整本地空间 | 不同步 | — |
| 已连接未绑定 | 本地登录成功并连接服务端 | 不变，不因登录增删 | 不上传、不下载、不合并 | 退出登录 |
| 已绑定离线副本 | 显式确认“合并此空间并开启同步” | 账号计划库离线副本 | 推送发件箱、拉取变更 | 解绑并保留本地为独立空间 |

状态约束：

- 登录不触发上传、下载或本地空间变更；登录仅换取设备凭证供后续绑定与同步使用。
- 退出登录只暂停同步、撤销并删除本机设备凭证，保留绑定关系、游标、冲突与发件箱。
- 切换账号阻断同步；账号 A 的发件箱不得用账号 B 的凭证发送。重新以同账号登录后可恢复同步。
- 设备被远端撤销或账号被封禁不自动清空本机；提供独立的“移除本机副本”操作，由用户确认后清除。
- 解绑保留本地数据，远端计划库保留；本地删除与删除远端是分开的确认操作。
- 一个本地空间最多绑定一个账号计划库；一个账号计划库在一台设备上最多对应一个本地空间；同一设备实例上同一账号同一时刻只允许一个本地空间处于绑定态（设备级 `device_space_bindings` 唯一约束与同步端口绑定前校验共同保证，解绑/移除本机副本后释放）。
- 备份不包含绑定关系、设备身份、凭证、游标、发件箱、已应用回执、冲突缓存与真实账号 ID；从备份恢复得到未绑定的本地独立空间。
- 备份来源不是恢复目标。恢复仅替换确认时打开的本地空间，不覆盖其他空间或远端库；如需继续同步，须重新确认绑定。附件记录数、内嵌文件数、缺失文件数分别核对；缺件可回来源空间补齐后重新导出，直接恢复不能从此备份取回缺失文件。
- 恢复或清空以本地数据库事务提交为界。提交前失败保留原数据和绑定，按日志回滚附件；提交后数据已经替换或清空，附件或原绑定清理未完成时不要重复导入。重新打开应用后先按原空间续做，再进入附件清理和同步启动，不得清除其他空间或新绑定的凭证。
- 未绑定或已连接未绑定时本地草稿仅保存在本机；绑定后无归属的本地草稿认领给当前账号并开始同步，属于其他账号的草稿不上传、不删除。

## 2. 身份、凭证与不变量

### 2.1 标识

- `spaceId`（本地空间 ID）仅属于本机，永不上传；多个本地空间使用设备级注册表（`device_spaces`、`device_space_meta`、`device_space_bindings`）隔离，每个空间拥有独立 SQLite 数据库、附件目录命名空间、迁移备份前缀与维护锁。
- 计划 ID 与实体 ID 全局唯一且创建后稳定不变；新 ID 使用 UUIDv7/ULID，随机源使用 `crypto.getRandomValues`，不依赖安全上下文 `randomUUID`。
- 同一账号库内出现同 ID 计划或同 ID 实体时按 fork 合并处理；不同账号或不同实体类型的 ID 冲突直接拒绝。已分配 ID 原样保留，不重写。
- `replicaId` 按安装与化身生成，不进入备份，不上传到备份可恢复的字段；永久拒绝后必须换新 `replicaId`。

### 2.2 设备凭证

- 设备凭证独立于 Web 会话：高熵随机令牌，仅在签发时返回一次，服务端只存哈希，可列出、撤销与轮换，每账号有设备数量上限。
- 用户在 Web 登录后可用当前会话一次性换取设备凭证；同步端点只接受设备凭证。
- 设备凭证可自行调用 `POST /api/auth/device-logout` 撤销当前设备。退出登录、断开同步、解绑与移除本机副本前都会尽力调用该接口并注销已存会话；离线或服务端错误不阻塞本地清理，旧凭证留到之后在设备列表手动撤销或由改密等操作联动吊销。
- 普通账号会话过期（401）时，移动端在线扩展用设备凭证调用 `POST /api/auth/device-session` 自动续期并重试一次，并发请求共用同一次续期；设备凭证被撤销或账号被封禁导致续期失败时回退本地能力档案。同步协议使用设备凭证，不依赖普通会话有效期。
- 改密、管理员重置密码、封禁、恢复备份会撤销全部会话、设备凭证与 MCP 令牌；Web 退出只撤销当前会话。

### 2.3 账号链接与计划内身份

- 账号链接（`user_id`、owner 角色、账号成员状态、联系方式）只存在于服务端，不是同步寄存器。
- 进入同步寄存器的是计划内成员档案：显示名、顺序、角色与生命周期。操作信封只携带计划内 `actorMemberId`；服务端根据设备凭证与库绑定关系推导账号身份，不信任客户端声明的账号 ID。
- 未绑定空间的本地操作者上下文为本地 owner 成员；`local-owner` 只作为 `user_id` 与 `owner_user_id` 的占位值，不上传为真实账号。

### 2.4 绑定会话与绑定代次

- 绑定会话 ID 由服务端签发，每次预览尝试唯一；过期或基线变化后必须开启新会话。
- 本地维护绑定代次（binding generation），用于拒绝写入期间已失效的绑定状态；同步响应落地前校验代次。

### 2.5 必须成立的不变量

1. 登录、连接服务端不改变本地空间；只有显式绑定建立同步关系。
2. 本地空间 ID 不上传；备份恢复得到未绑定空间；备份不含账号 ID。
3. 退出、切账号、解绑、设备撤销、封禁、清空与恢复都不会误传或静默丢弃已确认修改。
4. 一个本地空间至多绑定一个账号库；一个账号库在同一设备至多一个本地空间。
5. 待发操作与冲突候选属于本地读模型的一部分，不被拉取或快照静默覆盖。
6. 任何已被服务端确认的写入，不因日志回退或较早快照静默消失。
7. 草稿只属于作者账号，不进入寄存器、操作日志、快照、冲突与版本历史；草稿的多端并发写入按确定性 LWW 收敛，不弹冲突框。

### 2.6 生命周期操作语义

| 操作 | 本地数据 | 绑定与同步元数据 | 凭证 | 远端 |
| --- | --- | --- | --- | --- |
| 本地登录（已有连接） | 不变 | 不变，不建立绑定 | 换取并保存本机设备凭证 | 不变 |
| 退出登录 | 保持可读写 | 保留绑定、游标、冲突与发件箱 | 撤销并删除本机设备凭证 | 不变 |
| 切换账号 | 保持 | 阻断同步；原账号发件箱冻结 | 清除原账号凭证，保存新账号凭证 | 不变 |
| 解绑（在线优先） | 保留为独立本地空间 | 清空绑定、游标、快照、冲突、发件箱与同步表 | 撤销并删除本机设备凭证 | 账号库保留 |
| 解绑后重绑新账号 | 整个本地空间将上传给新账号，需明确警告并重新预览 | 新绑定会话 | 新凭证 | 新账号库按 fork 合并 |
| 设备被远端撤销 | 不自动清除 | 保留绑定与发件箱 | 标记失效，暂停同步 | 不变 |
| 移除本机副本 | 清除业务数据、附件、同步表与同步凭证（单独确认） | 清除 | 撤销并删除 | 不变 |

补充规则：

- 重新以同一账号登录时，通过已登录会话签发新设备凭证，绑定与发件箱恢复推送；离线期间产生的操作保留原 `replicaId` 与序号，仅在出现永久拒绝时才更换 `replicaId`。
- 离线状态下不允许执行解绑确认；提示需要联网完成，或明确告知未发送操作将在本地解绑时被清除（作为独立确认项）。
- 设备数量达到上限时，新设备注册需先在已有设备或 Web 上撤销一台，或由服务端按策略清理已长期失效的记录。
- 解绑清除草稿同步账本与游标，保留本地草稿及其作者归属；重绑新账号只认领无归属的本地草稿，旧账号归属的草稿不上传也不删除。

## 3. 规范实体与寄存器

### 3.1 寄存器清单

每个计划由一组寄存器组成；路径前缀为计划内相对路径。

下表的寄存器路径与值形状与内核 `validateRegisterValue` 的校验一一对应；固定形状的寄存器对象执行精确键校验（缺少必填键或出现未知键均拒绝），开放形状字段按各寄存器规则校验，未列出的派生字段不得作为寄存器出现。

| 实体 | 寄存器 | 值形状 |
| --- | --- | --- |
| 计划 | `plan/title`、`plan/origin` | 字符串（可为空字符串） |
| 计划 | `plan/destinations`、`plan/memberRoles` | 字符串数组（元素可为空字符串） |
| 计划 | `plan/dates` | 精确键 `{from, to}`；各为 `YYYY-MM-DD` 或 `null` |
| 计划 | `plan/travelers` | 非负安全整数 |
| 计划 | `plan/budget` | 精确键 `{minYuan, maxYuan}`；各为安全整数或 `null` |
| 计划 | `plan/preferences` | 普通对象（内部为规范值） |
| 计划 | `plan/accommodationStandard` | 非空字符串或 `null` |
| 计划 | `plan/notes` | 字符串（可为空字符串）或 `null` |
| 计划 | `plan/originCoords` | `null` 或精确键 `{lat, lng, crs, precision?}`；lat 范围 [-90,90]、lng 范围 [-180,180]、crs 固定 `gcj02`、precision 为 `exact` 或 `approximate` |
| 计划 | `plan/lifecycle` | 精确键 `{deleted: boolean, deletedAt: 非空字符串或 null}`；软删除与恢复（回收站状态） |
| 计划 | `plan/activeVersionId` | 非空字符串或 `null`；唯一生效行程版本指针 |
| 成员 | `member/<id>/profile` | 精确键 `{displayName: 字符串, seq: 非负安全整数}` |
| 成员 | `member/<id>/role` | `owner` / `admin` / `participant` |
| 成员 | `member/<id>/lifecycle` | 精确键 `{status: active 或 left}` |
| 行程版本 | `itineraryVersion/<id>/content` | 不可变版本内容，字段见 3.1.1 |
| 行程版本 | `itineraryVersion/<id>/lifecycle` | 与 `plan/lifecycle` 同形的墓碑与恢复 |
| 账单 | `expense/<id>/revision` | 固定整体修订，字段见 3.1.2 |
| 账单 | `expense/<id>/lifecycle` | 与 `plan/lifecycle` 同形的软删除与恢复 |
| 附件 | `attachment/<id>/meta` | 附件元数据，字段见 3.1.3 |
| 附件 | `attachment/<id>/lifecycle` | 与 `plan/lifecycle` 同形的墓碑与恢复 |

#### 3.1.1 行程版本内容

`itineraryVersion/<id>/content` 为精确键对象，不含 `versionNo` 与 `isActive`。

- 必填键：
  - `title`：字符串（可为空字符串）。
  - `dayCount`：非负安全整数。
  - `data`：普通对象。
  - `phases`：普通对象数组。
  - `fingerprint`：`sha256:` 后接 64 位小写十六进制。
  - `contractVersion`、`rendererVersion`：非空字符串。
  - `source`：`manual` / `import` / `ai` / `restore`。
  - `importLevel`：`L0` / `L1` / `L2` / `L3`；必填，不设默认值，缺失即拒绝。
  - `note`：字符串（可为空字符串）或 `null`。
  - `createdByMemberId`：非空字符串或 `null`。
- 可选键：
  - `importReport`：缺省时不写入，出现时必须为 `null` 或普通对象。
  - `kind`：`version`（缺省，编号版本）或 `snapshot`（不占版本号的当前内容行 / 存档行）。
  - `derivedFromVersionId`：非空字符串或 `null`；普通快照必须提供非空字符串，指向其基线编号版本；存档行可不带基线。
  - `archiveKind`：`named`（用户保存的命名存档）或 `auto`（系统自动存档）；出现时该行 `kind` 为 `snapshot`，对成员可见但不出现在历史版本列表。
  - `archiveName`：非空字符串；命名存档的显示名称。
  - `archiveTrigger`：`draft_apply` / `archive_restore` / `import_overwrite` / `ai_direct_write` / `mcp_direct_write`；仅自动存档携带，说明自动存档的触发场景。
- 存档与当前内容：命名存档由用户显式保存，长期保留直到被有权限者删除；自动存档仅在应用草稿、恢复存档、导入覆盖、AI / MCP 批量直接改写前生成，同一计划保留最近 10 条且最长 30 天，可提升为命名存档；日常就地编辑只更新当前生效的 `snapshot` 行，不产生存档或编号版本。恢复存档前会先自动存档当前内容，再以恢复内容成为当前生效行。

#### 3.1.2 账单修订

`expense/<id>/revision` 为精确键对象，不含 `receipts_json`、整数 `revision`、`deleted_at` 与 `expenseId`。

- 时间与分类：`occurredOn`（`YYYY-MM-DD`）；`phaseId`（非空字符串或 `null`）；`phaseAuto`（布尔）；`category`（`城际交通`、`住宿`、`当地交通`、`门票`、`餐饮`、`购物`、`娱乐`、`其他`）；`paymentMethod`（`未指定`、`现金`、`微信`、`支付宝`、`银行卡`、`信用卡`、`平台代付`）；`createdAt`（非空字符串）。
- 金额与口径：`payerId`（非空字符串）；`amountCents`、`amountCnyCents`（安全整数，单位分）；`currency`（非空字符串）；`fxRate`（非负、无指数十进制字符串，或 `null`）；`unitBasis`（`per_person` / `per_group` / `per_item`）；`unitPriceCents`（安全整数或 `null`）；`quantity`（非负、无指数十进制字符串，或 `null`）。
- 分摊与附件：`splitMode`（`equal` / `by_amount` / `by_ratio` / `exclude_all`）；`participants`（非空字符串数组）；`shares`（普通对象，键为非空成员 ID，值为该成员承担的人民币分摊额，安全整数分，与 `amountCnyCents` 同口径；非 `exclude_all` 时各值之和等于 `amountCnyCents`，`exclude_all` 为全 0）；`attachmentIds`（非空字符串数组）。
- 关联与备注：`note`（非空字符串或 `null`）；`relatedExpenseId`、`budgetItemId`、`nodeKey`（各为非空字符串或 `null`）。

#### 3.1.3 附件元数据

`attachment/<id>/meta` 为精确键对象，不含 `expenseId`：`fileName`、`mimeType`、`createdAt` 为非空字符串；`byteSize` 为非负安全整数；`sha256` 为 64 位小写十六进制或带 `sha256:` 前缀的 64 位小写十六进制。

### 3.2 派生字段与单一事实

以下字段不是寄存器，由服务端或投影派生：`owner_user_id`、账号链接与联系方式、`is_active`、整数 `revision`、`receipts_json`、`search_text`、`public_roster_json`、数字 `version_no`。

`version_no` 与 `display_order` 由物化器根据投影中的版本内容寄存器统一派生：编号版本按来源操作（UUIDv7 时间前缀、副本 ID、副本序号、操作 ID、版本 ID）稳定排序后分配连续正整数；快照不占号，删除墓碑仍参与排序，因此所有端对同一投影得到一致编号且不复用。

- 一个事实只有一个可写寄存器。
- `plans.active_version_id` 是唯一生效指针；版本内容不可变，`setPhases` 等阶段更新创建派生新版本并写入指针操作。
- 附件归属只存在于账单修订的 `attachmentIds`；`receipts_json` 由投影从账单修订与附件寄存器派生。
- 账单按整体修订合并，候选修订身份为创建操作 ID；禁止跨修订拼接字段，物化时不重算分摊。

### 3.3 路径文法

- 寄存器路径由 `/` 分隔的非空段组成，固定为 `plan/<field>`、`member/<id>/{profile|role|lifecycle}`、`itineraryVersion/<id>/{content|lifecycle}`、`expense/<id>/{revision|lifecycle}`、`attachment/<id>/{meta|lifecycle}`；未知类别、未知字段与派生字段作为路径出现时按 `INVALID_REGISTER_PATH` 拒绝。
- 段内 `~` 转义为 `~0`，`/` 转义为 `~1`；非法转义序列或段内未转义斜杠拒绝。整条路径与解码后的每个段都必须是非空 NFC 字符串并拒绝孤立代理项，不做隐式规范化。
- 新 ID 使用 NFC 安全的 ASCII（UUIDv7 或带前缀同步 ID）。既有 ID 为 NFC 时原样保留并转义；非 NFC 时在绑定预览中显式报错，不静默改写 ID。

### 3.4 规范 JSON 与哈希

- 规范 JSON：对象键按 UTF-8 字节序排序；字符串 NFC；显式 `null` 与缺省字段区分；只允许 `null`、布尔、安全整数、字符串、数组与普通对象；`fxRate` 与 `quantity` 用非负、无指数十进制字符串；拒绝 `undefined`、非有限数、非整数浮点、`-0`、超出安全范围的整数、稀疏数组、非普通对象与孤立代理项。
- 哈希使用领域分离的 SHA-256：输入为领域字符串加规范 JSON，值哈希同样使用独立领域。内核领域常量与输出格式如下，服务端、客户端与文档文案统一引用：

| 领域字符串 | 用途 | 输出格式 |
| --- | --- | --- |
| `tripatlas.sync.value.v1\n` | 寄存器值哈希 `valueHash` | `sha256:<hex>` |
| `tripatlas.sync.payload.v1\n` | 操作载荷哈希 `payloadHash`（对去掉 `payloadHash` 的规范信封计算） | `sha256:<hex>` |
| `tripatlas.sync.conflict.v1\n` | 冲突 ID（输入 `{planId, register, opIds}`，`opIds` 内部按字节序排序） | `cf_<hex>` |
| `tripatlas.sync.baseline-op.v1\n` | fork 基线操作 ID（输入协议与合并规则版本、`libraryId`、`bindingSessionId`、`planId`、`register`） | `bo_<hex>` |
| `tripatlas.sync.preview.v1\n` | 绑定预览哈希 `previewHash` | `sha256:<hex>` |

- 合并、校验与哈希内部禁止 `Date.now()`、随机数与区域相关排序；时间戳只作展示字段。规范 JSON 与哈希实现不得依赖 `TextEncoder`、`crypto.subtle` 等平台 API，保证浏览器、Node 与移动端 WebView 逐字节一致。

## 4. 操作信封、因果模型与排序

### 4.1 操作信封

| 字段 | 说明 |
| --- | --- |
| `protocolVersion` | 同步协议版本；不支持的版本显式拒绝 |
| `mergeRulesVersion` | 合并规则版本；不支持的版本显式拒绝 |
| `libraryId` | 账号计划库 ID |
| `planId` | 计划 ID |
| `opId` | 操作 ID，全局唯一 |
| `replicaId` | 作者副本 ID |
| `replicaSeq` | 副本内从 1 递增的序号，同一化身内串行编著 |
| `causalContext` | 点状因果上下文 `{frontier, sparse}` |
| `lamport` | Lamport 深度，`>= 1 + max(上下文依赖操作的 lamport)` |
| `actorMemberId` | 计划内操作者成员 ID；服务端据此派生账号身份 |
| `writes` | 非空写入集合：每项仅含 `{register, value}`，路径唯一且按 UTF-8 字节序严格升序；重复写入同一寄存器或未排序均拒绝；可含多寄存器（原子） |
| `resolution` | 可选解决载荷，见第 5 节；不解决时省略该键 |
| `payloadHash` | 对去掉 `payloadHash` 后的规范信封计算的领域分离哈希（`sha256:<hex>`） |

信封执行精确键校验：除上表字段外出现其他键即拒绝。`replicaSeq` 与 `lamport` 为不小于 1 的安全整数；`libraryId`、`planId`、`opId`、`replicaId`、`actorMemberId` 必须是非空 NFC 字符串，且 `libraryId` 必须与当前合并状态一致。`protocolVersion` 与 `mergeRulesVersion` 优先判定，不支持时分别返回 `UNSUPPORTED_PROTOCOL_VERSION` 与 `UNSUPPORTED_MERGE_RULES_VERSION`。

### 4.2 点状因果上下文

- 结构 `{frontier: Record<replicaId, number>, sparse: Array<{replicaId, replicaSeq}>}`。
- 点 `(replicaId, replicaSeq)` 已知，当且仅当 `replicaSeq <= frontier[replicaId]` 或 `(replicaId, replicaSeq)` 位于 `sparse`。
- 操作自身的点不包含在自身上下文中：`frontier[ownReplica] = replicaSeq - 1`，且 `sparse` 不含自己的点。
- 同一副本的化身内编著严格串行；新 `replicaId` 的上下文从已知集合重新构造。

### 4.3 编著与拒绝

- 同 `(replicaId, replicaSeq)` 必须始终映射到同一 `opId` 与 `payloadHash`；同 `opId` 不同哈希或不同来源视为无效。
- 某序号被永久拒绝，或依赖被阻塞无法满足时，客户端停止使用该 `replicaId`，用新 `replicaId` 重新编著受影响操作，其上下文排除被拒序号；绝不声称为未被接受的序号。
- 未支持的协议或合并规则版本显式拒绝，不降级猜测。

### 4.4 应用条件与覆盖

- 仅当操作因果就绪（上下文蕴含的全部点均已知）时应用；未就绪进入延迟队列，永不跳过或提前应用。
- 覆盖移除只作用于操作实际写入的寄存器：先移除来源被操作上下文覆盖的候选，再加入本操作候选。
- 多寄存器操作原子应用：要么全部生效，要么仍为未就绪。
- 幂等判定先于 purge 判定：与当前状态已应用操作完全相同的重放（同 `opId`、同来源点、同 `payloadHash`）返回 `duplicate`。其后若操作属于已彻底清除的计划，未应用过的操作以及从快照恢复的状态上的重放返回 `orphaned` / `ORPHANED_BY_PURGE`，不复活数据。
- 覆盖限定在已写寄存器的意义：某操作读到 `plan/notes` 的候选 A、但本次只写 `plan/title`，则 A 仍保留在 `plan/notes`。

### 4.5 `library_seq` 与确定性线性化

- 服务端在账号计划库行锁下为每个接受的操作分配严格递增的 `library_seq`；每个账号计划库只有一条游标序列；每操作独立事务并写入幂等回执。
- 投影与检查点使用确定性拓扑线性化：对操作日志做 Kahn 拓扑排序，就绪集每次取 `(lamport, opId)` 字节序最小者。该线性化只用于确定性物化，不用于判定因果正确性。
- 操作接受后，活跃候选、冲突与快照结果必须与投递顺序无关，只由因果与线性化决定。

### 4.6 覆盖与延迟示例

- 设备 A 编著 `op1` 写 `plan/notes = "x"`（副本 A 的 `replicaSeq = 1`）。设备 B 在拉取前编著 `op2` 写 `plan/title = "T"`（副本 B 的 `replicaSeq = 1`，上下文不含 A:1）。合并后两个寄存器各只有一个候选，互不覆盖。
- 设备 A 随后编著 `op3`（上下文含 A:1 与 B:1）只写 `plan/title`，则 `plan/title` 上 `op2` 因被上下文覆盖而移除、`op3` 成为唯一候选；`plan/notes` 未被 `op3` 写入，`op1` 保持不动。
- 设备 C 编著 `op4` 上下文含 A:1 但不含 B:1，只写 `plan/title`。服务端先收到 `op4` 时因其依赖 A:1 已满足可接受；若 A:1 尚未到达则 `op4` 进入延迟队列，待 A:1 到达后应用。应用后 `plan/title` 上 B:1（不被覆盖）与 C:1 并存，形成冲突。
- 若 `op4` 依赖的操作被永久拒绝，`op4` 进入隔离区；客户端换新 `replicaId` 重新编著，不在原副本序号上重试。

## 5. 合并、冲突与解决

### 5.1 候选与投影

- 每个寄存器维护活跃候选集合，候选为 `{opId, origin: {replicaId, replicaSeq}, value, valueHash}`；候选身份为 `(register, opId)`。
- 寄存器状态：0 个候选为缺失，1 个为已定值，2 个及以上为冲突。
- 两个并发操作写入相同的规范化值仍然构成冲突，绝不自动合并相同值。
- 冲突寄存器的投影不选值：有效值视为冲突（`null`/冲突态），对外暴露按 `opId` 排序的全部候选。

### 5.2 冲突标识

- 冲突键为 `hash(planId + register + 按 opId 排序的候选 opId 列表)`，冲突 ID 为 `cf_<hex>`。
- 冲突按候选集合而不是按候选值定义。

### 5.3 解决操作

- 解决操作是普通操作信封，`writes` 恰好写入一个寄存器，并携带 `resolution = {register, resolvedCandidateIds, chosen}`；`chosen` 为 `{candidateId}` 或显式 `{value}`。
- 编著前提：`resolution.register` 是合法寄存器路径且与唯一写入的寄存器一致；声明被解决的 `resolvedCandidateIds` 与作者所见该寄存器的当前活跃候选集精确一致（排序后逐项相等）；只能二选一提供选定候选或显式值。
- 摄入校验：
  - `resolvedCandidateIds` 非空、无重复；每个 ID 必须存在于当前合并状态的 `appliedOps`、属于同一 `planId` 且包含目标寄存器的写入（否则 `UNKNOWN_RESOLVED_CANDIDATE`），并已被解决操作的因果上下文覆盖（否则 `RESOLUTION_NOT_COVERED`）；
  - `chosen.candidateId` 若存在必须属于被解决集合，且该候选在目标寄存器上的写入值哈希与本次写入值哈希一致；显式 `{value}` 必须为规范值且其哈希与写入值哈希一致（否则 `CHOSEN_VALUE_MISMATCH`）。
- 不因存在第三个并发候选而拒绝解决：解决按普通写入应用，第三个候选与解决候选之间仍保留冲突。
- 两次并发解决（即使值相同）仍为冲突；解决后又被编辑会重新冲突。解决产生的新候选使用新的 `opId`。
- 仅存在于内核快照中的候选没有 `appliedOps` 元信息，不能直接作为解决操作的引用对象，见 7.1 的已知限制。

### 5.4 跨寄存器语义

- 生命周期与数据字段组、账单修订是不同寄存器：删除与编辑并发不构成冲突，双方保留（已进回收站的实体仍保存新值，恢复后可见）。
- 版本墓碑与 `plan/activeVersionId` 是不同寄存器：删除版本与并发激活不构成跨寄存器冲突；投影保留指针原值，同时把生效状态标为 `tombstoned` 或 `content_conflict`，界面提示重新选择。
- 投影状态枚举：`active`、`none`、`conflict`、`tombstoned`、`missing`、`content_conflict`。

### 5.5 投影状态与只读解析

| 实体/字段 | 冲突投影 | 界面与下游行为 |
| --- | --- | --- |
| 计划字段组（如 `plan/title`） | 字段有效值为冲突态，候选按 `opId` 列出 | 展示冲突条目，允许解决；未解决前不参与搜索文本与导出等派生结果，或使用明确的占位 |
| 成员 profile/role | 该成员对应字段冲突 | 成员列表仍展示成员，冲突字段进入冲突列表 |
| 版本内容 | 寄存器冲突为 `content_conflict` | 版本条目仍可见，内容不可用于渲染，提示解决 |
| 版本生命周期 + 指针 | 指针保留原值，生效状态为 `tombstoned` 或 `content_conflict` | 计划提示重新选择生效版本，不自动切换 |
| 账单修订 | 账单不产出可结算修订，候选保留 | 账单列表标记冲突；结算排除未解决账单，不按候选之一计算 |
| 附件元数据 | 元数据冲突进入冲突列表 | blob 仍可按哈希下载，但不挂到任何账单修订 |
| 生命周期 | 删除与恢复并发时两者均作为候选 | 回收站状态以显式解决为准 |

投影一致性要求：

- 同一操作日志在任何设备上经相同线性化得到相同投影；投影结果可全量重建并校验。
- 投影不得为满足本地唯一约束、界面规则或“不能删除当前版本”而丢弃任何合法操作，冲突应显式呈现。
- 已解决寄存器产生新候选；解决本身不删除被解决候选的历史记录，但历史候选不再活跃。

**账单投影与结算口径。** 下表按人民币整数分计算，示例按元展示。外币账单使用账单保存的人民币折算额，不直接相加原币金额。`owner` / `admin` 可看团队明细和汇总；`participant` 只看本人付款或参与的记录和本人余额，能看到汇总不代表有权查看他人的整笔明细。

| 名称 | 取值范围与计算方式 |
| --- | --- |
| 整笔金额 | 一条账单的全部金额，不按查看者的份额缩减。计划卡按角色可见范围加总，含个人支出；个人支出只与付款人相关。 |
| 个人承担 | 成员在共同支出中的分摊份额之和。参与不一定产生正份额。 |
| 个人已付 | 该成员作为付款人支付的共同支出总额，即使本人不分摊也计入。 |
| 净额 | 个人已付减去个人承担，正数应收、负数应付。暂计为零不代表已结清。 |
| 参与结算金额 | 团队快照中每笔共同支出只计一次，不是查看者可见的整笔金额之和，也不是转账额之和。 |

后四项按完整账本计算后再按角色裁剪，不随列表筛选变化。个人支出（`exclude_all`）的付款和份额均不计入。修订或生命周期冲突的账单按 ID 整笔隔离，不从候选中挑一个金额补入汇总。快照不完整、逐笔金额未对平或冲突状态无法确认时，不给出最终转账或结清结论。转账建议按余额排序配对，不保证全局最少笔数。

- 120 元只由 A、B 均分，两人各承担 60 元，C 不参与；改为个人支出则三人均不承担。
- A 替 B 垫付 100 元且全部由 B 承担，A 净额为 +100 元。另例：A 自用 120 元，另付 60 元与 B 均分，全部记录共 180 元，参与结算仅 60 元，A 应收 30 元。
- A 付 300 元，A、B、C 均分。B 的相关账单总额为 300 元，个人承担 100 元、已付 0 元、净额 −100 元；筛选「仅我付款」后列表为空，净额不变。

## 6. 首次绑定与 fork 合并

### 6.1 两阶段绑定协议

接口为 `begin / preview / confirm / cancel`：

1. 客户端提交本地清单哈希与绑定范围；服务端固定 `library_id`、`epoch`、`library_seq`、`merge_rules_version` 与本地清单哈希，返回预览令牌、配额与合并统计。
2. 客户端依据预览先上传附件 blob 到暂存区（带哈希校验）；基线操作写入暂存区，对其他请求不可见。
3. `confirm` 在单个服务端事务中校验库状态、版本与清单哈希均未变化，否则返回 `409 PREVIEW_STALE`，要求开启新会话重新预览；通过后发布基线操作并建立绑定。
4. 确认请求重试必须复用完全相同的操作、`opId` 与哈希，服务端按幂等处理。
5. 取消、失败或过期清理暂存 blob 与暂存操作。

### 6.2 `SnapshotForkMerge`

输入为本地完整寄存器映射与账号库快照候选，步骤确定：

1. 规范化本地寄存器映射并按规范 JSON 归一化；
2. 对同 ID 计划执行 owner 引用重映射（见 6.3）；
3. 重算值哈希与载荷哈希；
4. 与快照逐计划、逐寄存器 diff：
   - 缺失的本地寄存器不等于删除；远端独有寄存器不写操作；
   - 本地值与任一远端候选哈希相同则不产生操作；
   - 本地值与所有远端候选不同或远端缺该寄存器时，生成基线写入；该写入与远端全部候选并发（不覆盖它们），因此保留冲突；
   - 本地独有计划（即使处于回收站）上传全部寄存器；
   - 本地同 ID 计划在回收站而远端存活时，生命周期基线写入与远端存活候选冲突。
5. 本地为空空间时产生零个基线操作，绑定直接完成并下载远端数据。
6. 同名不同 ID 作为两个独立计划保留。

### 6.3 owner 映射

- 本地计划必须恰有一个 active 的 owner 成员，预览前校验 owner 存在且唯一。
- 同 ID 计划必须能解析出远端 `ownerMemberId`。若本地 owner 成员 ID 与远端不同：
  - 仅在类型化成员 ID 字段中把本地 owner 引用重映射为远端 owner 成员 ID：成员寄存器路径中的成员 ID 段、`itineraryVersion/<id>/content.createdByMemberId`、账单修订的 `payerId`、`participants` 与 `shares` 键；
  - 跳过本地 owner 成员自身的 profile/role/lifecycle 寄存器，不上传账号链接，不产生第二个 owner；
  - 若远端 owner 成员 ID 与本地另一个非 owner 成员或 shares 键冲突，返回预览错误，不做静默合并。
- 若双方 owner 成员 ID 相同则不重映射，owner 寄存器正常参与合并。
- 本地独有或远端缺失计划保留本地 owner 成员 ID，上传其 profile/role/lifecycle；账号链接由服务端投影。
- 重映射只做结构化字段改写，不触碰自由文本；所有实体形状中的 owner 引用都必须被检查。

### 6.4 基线操作

- 每个寄存器一个操作，跨所有计划按 `(planId, registerPath)` 字节序排序。
- `replicaId = bind:<bindingSessionId>`，`replicaSeq = 1..n`；第 i 个操作的因果上下文只覆盖前 i-1 个基线操作；`lamport = i`。
- `opId` 为领域分离哈希（领域 `tripatlas.sync.baseline-op.v1\n`，输入 `{protocolVersion, mergeRulesVersion, libraryId, bindingSessionId, planId, register}`），输出 `bo_<hex>`。
- `actorMemberId` 为生效的 owner 成员 ID（重映射后的远端 owner 或本地 owner）。
- `previewHash` 覆盖 `libraryId`、协议与合并规则版本、`bindingSessionId`、全部基线操作摘要 `(opId, payloadHash)`。
- 服务端为每次预览尝试签发唯一 `bindingSessionId`；`PREVIEW_STALE` 后必须开启新会话，不得复用已失效的绑定会话。

## 7. 快照、游标、ack 与压缩

### 7.1 快照

- 内核 `exportSnapshot(state)` 产出的 `MergeSnapshot` 是合并层快照切片：`{libraryId, protocolVersion, mergeRulesVersion, knowledge: {frontier, sparse}, maxLamport, plans: {<planId>: {registers: {<register>: Candidate[]}}}, purgedPlanIds}`，全库快照另带可选 `planHistory: {<planId>: {knowledge, maxLamport}}` 记录各计划被压缩的因果历史与 Lamport 上界。它不携带 `library_seq` 与 `epoch`；彻底删除状态以 `purgedPlanIds` 表示，已清除计划不出现在 `plans` 中。
- 计划作用域快照由 `exportPlanSnapshot(state, planId)` 导出：`plans` 仅含目标计划，`knowledge`/`maxLamport` 仅由目标计划 `appliedOps` 与历史汇总，附带 `scopePlanId: planId`，省略 `planHistory` 且 `purgedPlanIds` 为空；其他计划的候选、计划 ID、来源点与库级元数据不随快照下发。计划作用域状态（`scopePlanId`）只接受该计划的操作与解决操作，其 `applyOp` 依赖有序投递，不对其他计划的因果点做 `deferred` 等待；Lamport 未知历史下界按所属计划历史计算，范围外来源点不参与判定。
- 传输与检查点包装层在内核切片之上附加 `library_seq`、`epoch`、purge 水位、设备与副本元数据等；游标推进与 epoch 判定以包装层快照为准。包装层必须保留内核切片的 `knowledge`、`maxLamport`、`purgedPlanIds` 与可选 `scopePlanId`/`planHistory`，不得改写候选与知识。共享计划快照必须带 `scopePlanId` 且等于请求的计划 ID，否则按 `SNAPSHOT_INVALID` 拒绝；本地共享副本基线缺少或不匹配 `scopePlanId` 时自动重拉快照重引导并保留未覆盖的待发操作。
- 快照知识使用与操作上下文相同的点状模型 `{frontier, sparse}`；“待发操作已包含在快照中”只测试该操作来源点是否已知，不比较值。
- 已知限制：内核快照不包含逐操作的 `appliedOps` 与 `origins`，以下两点不能假定裸内核快照单独支持，须由本地同步协调器或检查点层处理：
  - “已应用但响应丢失”的去重：内核幂等只依据当前状态已应用的 `appliedOps`；来源点已存在于快照知识、但状态中无 `appliedOps` 时，`applyOp` 按 `invalid` / `ORIGIN_EQUIVOCATION` 拒绝而不是返回 `duplicate`。协调器须在推送前用快照 `knowledge` 判断来源点已知并直接视为已包含，或由检查点水合逐操作历史。
  - 解决操作引用只存在于快照中的候选：内核解决校验依赖 `appliedOps` 取得候选的来源点与写入哈希，缺少元信息时按 `UNKNOWN_RESOLVED_CANDIDATE` 拒绝。须由检查点层水合候选的写入元信息，或在协调器/检查点规范中约定基于候选集合的校验与去重规则。
- 引导完成后游标推进到包装层快照的 `library_seq`。

### 7.2 逐操作 ack

- 推送返回逐条状态：`accepted`、`duplicate`、`rejected_retryable`、`rejected_permanent`、`blocked`。内核 `ApplyOpResult.status` 与推送状态映射：`applied` → `accepted`；`duplicate` → `duplicate`；`deferred`（依赖未到达）或临时资源错误 → `rejected_retryable`，客户端保留发件箱并稍后重试；`invalid`、`orphaned` 与永久业务拒绝 → `rejected_permanent`；依赖已被永久拒绝或阻塞 → `blocked`。
- 客户端仅在收到 ack 后从发件箱移除操作，并写入 ack 回执：`op_id`、`replica_id`、`replica_seq`、`library_seq`、`epoch`、`payload_hash`。
- 快照的 `frontier/sparse` 与回执共同处理“已应用但响应丢失”的去重；过期 `epoch` 的回执不算重复，必须重新判定。
- `rejected_permanent` 写入拒绝回执，隔离依赖该操作的下游操作，换新 `replicaId` 后按需重新编著；不阻塞整个发件箱。
- `blocked` 表示依赖操作被拒或缺失，同样进入隔离与重编著流程。

### 7.3 游标与 epoch

- 拉取游标是账号计划库维度的 `library_seq` keyset；不可见条目（如已无权访问）仍推进游标。
- 拉取游标超前于服务端（如恢复较早备份）返回 `CURSOR_AHEAD`，走 fork 预览或快照引导，不静默清空。拉取游标早于服务端最近检查点的压缩前沿（`since < snapshot.library_seq`）返回 `409 SNAPSHOT_REQUIRED`（`details` 含 `snapshot_seq`、`library_seq`、`epoch` 与 `reason='checkpoint_compacted'`）；客户端以快照引导修复并保留待发操作。
- `epoch` 变化时：若本地存在快照未包含的已确认操作、冲突或发件箱，先做 fork 合并预览，不以快照覆盖；否则走快照引导。
- 已彻底删除计划的重放：当前状态中已应用操作的精确重放（同 `opId`、同来源点、同 `payloadHash`）因幂等判定在前仍返回 `duplicate`；未应用过的操作以及从快照恢复状态上的重放返回 `orphaned` / `ORPHANED_BY_PURGE`，不复活计划；其他计划的待发操作保留。

### 7.4 压缩与检查点

- 内核检查点切片（`exportSnapshot`）保留：`knowledge` 的每副本 `frontier + sparse`、`maxLamport`、`purgedPlanIds`、各计划的 `planHistory`（压缩历史与计划级 Lamport 上界），以及每个寄存器活跃候选的 `origin`、`opId`、`value`、`valueHash`（冲突寄存器保留全部候选）。客户端水合时按候选所属计划的 `planHistory.maxLamport` 设置 hydrated `appliedOps.lamport`（缺失时回退 `snapshot.maxLamport`），避免其他计划的历史 Lamport 误拒低 Lamport 共享操作。包装检查点在切片之外附加 `library_seq`、`epoch`、purge 水位与设备元数据，并在包装层持久化与切片 `protocolVersion`、`mergeRulesVersion` 一致的协议与合并规则版本。
- 内核切片不保留逐操作 `appliedOps` / `origins`；需要精确重复判定或解决引用快照内候选的检查点由包装层额外持久化并水合这些元数据，具体约定见 7.1 的已知限制。
- 压缩裁剪已覆盖的历史操作细节，保留因果元数据与本库的稀疏点。服务端实现（`apps/server/src/modules/syncLibrary/checkpoint.ts`）在 `sync_ops` 数达到 `syncCheckpointIntervalOps`（默认 100，0 关闭）时，在库行锁事务内生成检查点：包装层包含 `snapshot_id`、`library_seq`、`epoch`、`purge_watermark`、`protocol_version`、`merge_rules_version`、`compacted_until`、`replica_ids`、`conflicts`、`purge_tombstones`、`state_hash` 与内核 `snapshot`；其中 `state_hash` 为对 `snapshot` 按 `hashCanonicalValue` 计算的内容摘要（`sha256:<hex>`），客户端水合前校验包装层摘要及每个候选的 `valueHash`，不一致时以 `SNAPSHOT_HASH_MISMATCH` 拒绝。，持久化到 `sync_snapshots`（同库只保留最新一份），删除 `library_seq <= compacted_until` 的 `sync_ops` 并同步扣减 `sync_quota_usage` 的 `op_count`/`storage_bytes`/`snapshot_bytes`。检查点生成前校验 `max_snapshot_bytes`，超限抛 `409 SYNC_QUOTA_EXCEEDED` 并回滚本次操作；服务端 `GET /snapshot` 在最新持久化快照与当前 `epoch`/`library_seq` 一致时直接返回该检查点（含 `snapshot_id`），否则实时生成。`sync_quota_limits` 的库级覆盖值用于 `max_snapshot_bytes`、`max_ops` 与 `max_storage_bytes`；推送与绑定确认还校验单计划日志上限 `syncMaxOpsPerPlan`。合并状态保留 `appliedOps`/`origins`，压缩后重放已应用操作仍返回 `duplicate`；已清除计划的新操作仍返回 `ORPHANED_BY_PURGE`。
- 服务端限制单账号设备数（`registerDeviceCredential` 按 `syncMaxDevicesPerAccount` 校验活动设备数，超限 `409 DEVICE_LIMIT_REACHED`）与副本向量规模；离线过久的设备通过快照引导并只重放未被快照前沿覆盖的发件箱操作。

## 8. 服务端计划库、命令层与 Web 写路径

### 8.1 单实例、epoch 与受控恢复

- 当前只允许单应用实例：SQLite 为单进程；PostgreSQL 使用数据库租约或咨询锁；拿不到锁时拒绝启动或只读，锁丢失立即降级拒绝写入。
- `instance_id` 与单调 `epoch` 保存在数据库外的控制文件，数据库内只存镜像校验值，启动时比对并持锁。
- 受控恢复 CLI：停止写入 → 恢复数据库、blob 与 manifest → `epoch = max(控制文件, DB 镜像, 备份) + 1` → 撤销全部会话、设备凭证与 MCP 令牌 → 轮换分享令牌盐 → 写审计 → 启动。禁止直接拷贝数据目录启动。
- 同步端点以 `epoch` 为命名空间；过期 `epoch` 的回执与游标失效。

### 8.2 迁移约束

当前迁移保留 `001_init.sql` 通用完整基线与 `002_plan_search_trgm.pg.sql` PostgreSQL 增量（`pg_trgm` 扩展与 `ix_plans_search_trgm`/`ix_users_search_trgm` 索引）；SQLite 仅执行通用基线，PostgreSQL 执行 `001_init.sql` 后再执行 `.pg.sql` 增量（同基名 `.pg.sql` 覆盖通用文件语义仍受支持）。项目未公开前不保留历史迁移或旧库兼容：已应用迁移文件不可修改，checksum 失配会拒绝启动，旧版本库需重建初始化。每个迁移文件在事务内执行；PostgreSQL 使用 advisory lock 防止并发迁移；校验已应用迁移 checksum；SQLite 表重建走明确流程；失败回滚或进入维护态；事务句柄穿透全部仓储与服务，或数据库驱动在既有事务内使用 `SAVEPOINT`，禁止事务内从根连接重建仓储，SQLite 写事务内不做文件或网络 IO。版本分配保证 `nextVersionNo` 单调递增，票据更新按 revision 条件校验，邀请接受在同一事务内计算 `nextSeq`，`setPhases` 在事务内完成，PostgreSQL 序列化失败按策略重试。实现与测试见 `apps/server/src/db/`；迁移变更须遵守本节约束。

### 8.3 默认入库与写路由守卫

- 登录后 `POST /api/plans/from-route` 接收 `{ title, date_from, trip, client_mutation_id }`，使用独立的作者态路线创建新计划与激活首版，返回 `201` 和新计划视图。仅重建地点、交通和选带的估算与活动说明，不接受源计划引用，不继承成员、账单、分享或绑定。按新建计划规则处理当前账号的个人库；同一提交重试复用回执，禁止用相同提交标识变更请求内容。

- 账号自有计划默认进入个人账号计划库：首次绑定准备（`POST /api/sync/v1/bind/begin`）会把账号已有且尚未入库的自有活跃计划基线化入个人库；账号已有个人同步库时，新建计划自动入库；不再有“未入同步库的在线计划（在线专用）”类型，账号成员、公开分享与邀请都不妨碍入库。
- 统一中央守卫按计划绑定标记判断：已绑定计划只允许命令层写入，未接入命令层的写路由返回 `PLAN_BOUND_COMMAND_ONLY`；守卫采用白名单而非逐条黑名单。
- 已绑定计划拒绝直接写入 `receipts_json` 或 `revision`。所有权转移由在线 owner 通过 `POST /api/plans/:planId/transfer-ownership` 发起，服务端单事务执行跨账号计划库迁移（见 §10.1）并写审计。账号成员邀请创建与接受、角色变更、移除已接入业务层：邀请创建写 `plan.member.invite` 审计；接受邀请与角色变更、移除分别经 `member.accept`/`member.update`/`member.remove` 命令写成员寄存器并审计；绑定不会作废已有邀请，绑定前签发的邀请在绑定后仍可接受并走命令层。
- 已绑定计划的计划、行程、账单、草稿采纳、票据写路由不在白名单内，统一返回 `PLAN_BOUND_COMMAND_ONLY`，由在线宿主走命令层或本地共享副本；公开分享链接管理为服务端独占数据，写路由直接放行且不写同步寄存器。未绑定计划使用在线写路由；未绑定计划删除单张票据使用 `DELETE /api/plans/:planId/receipts/:receiptId`（需 `expense:update`，participant 仅限自己付款的账单）；已绑定计划的收据删除经 `attachment.delete` 命令。
- 公开分享、账号成员协作与邀请和同步归属解耦：它们不阻止计划入库，也不会在绑定/同步后失效；共享副本通过 §13 提供给协作成员，所有者通过个人计划库同步自己的计划。
- 同步仅通过 `/api/sync/v1` 与 `/api/sync/v1/shared` 提供。在线写路由（草稿、账单、行程版本、分享链接）的幂等调用统一落在 `online_write_receipts`（按幂等键全局唯一，并记录归属、计划、操作类型与结果 id）；已绑定计划命令层的幂等回执记录在 `sync_command_receipts`。
- 草稿按作者账号私有：在线草稿的列表、详情、采纳、打回、放弃与坐标补全只允许作者本人访问，其他成员一律按不存在处理（404）；草稿状态变化推进 `updated_at` 并分配账号内同步序号。

### 8.4 命令层

单事务流程：资格与权限校验 → schema 与基线校验 → 生成操作 → 在库行锁下分配 `library_seq` → 追加操作日志 → 共享合并引擎物化 → 投影业务表与读模型 → 写审计 → 写幂等回执。每操作独立事务，批量中某条失败不回滚已接受条目。审计记录操作者成员、设备与操作类型，不记录载荷正文。

命令权限按调用者的有效计划成员角色与核心能力矩阵校验（`owner`/`admin`/`participant`；未知角色无任何能力，一律拒绝）：计划资料、版本与草稿采纳要求 `itinerary:write`，成员管理要求 `member:manage`，删除/恢复计划要求 `plan:delete`，账单与附件按 `expense:create`/`expense:update`/`expense:delete` 校验。冲突解决按目标寄存器复用同一份 `@tripatlas/core/sync` 纯规则（`registerAuthorization`）：计划普通字段与行程版本要求 `itinerary:write`，计划生命周期要求 `plan:delete`，成员寄存器要求 `member:manage`，账单与附件按对应能力及 `participant` 本人付款归属校验；冲突列表为每条记录下发 `resolvable` 与不可解决原因及文案，不可解决冲突不提供写入按钮。`participant` 的账单修改、删除、恢复及附件增删只能作用于自己付款的账单（返回 `403 expense_not_own`）；`owner` 与 `admin` 不受自付范围限制。

成员管理复用共享角色层级（`owner > admin > participant`）：操作者角色必须严格高于目标成员当前角色。`admin` 只能管理 `participant`，不能修改、移除或解绑同级管理员（含自身）及 `owner`；`owner` 可管理 `admin` 与 `participant`。`member.update`/`member.remove`/`member.unlink` 越级返回 `403 FORBIDDEN`（`details.reason = role_not_higher`）；共享同步写入越级按 `rejected_permanent/FORBIDDEN`（`details.reason = role_not_higher`）拒绝；冲突列表与解决使用同一规则，对应 `resolvable = false`、`unresolvable_reason = role_not_higher`。目标为 `owner` 成员仍按拥有者保护规则拒绝（命令层 `409 owner_member_protected`，共享同步 `owner_member_immutable`），任何角色都不可把成员角色写为 `owner`（`owner_role_forbidden`）。绑定账号身份只用于库归属与投影，不再作为命令写入的唯一主体。

### 8.5 Web 写路径

- 已绑定计划的写入必须携带基线令牌：缺少时返回 `400 BASELINE_REQUIRED`；版本字段使用不透明 `base_revision_id` 或字段组修订令牌。`GET /api/plans/:planId/sync-commands/baseline` 返回与投影 `valueHash` 同源计算的 `revision`、`projection_etag`、`tokens` 与各寄存器状态，未解析或缺失寄存器令牌为 `absent`；服务端校验与读取共用同一计算函数。
- 基线过期或并发冲突返回 `409 CONFLICT`，`details` 携带冲突 ID、候选完整值、当前修订与解决端点；`ApiError` 透传 `details`。
- Web 提供冲突列表、候选对比、解决与刷新界面。计划资料与回收站写入直接读取 `GET /api/plans/:planId/sync-commands/baseline`：已绑定计划的资料修改仅发送受影响字段组的 `base_tokens` 与 `base_revision_id`，日期/预算成对提供完整字段组（空值显式为 `null`），删除/恢复直接发送 `plan.delete`/`plan.restore` 与 `plan/lifecycle` 令牌；未绑定计划调用在线 PATCH/DELETE/restore 路由。并发进入绑定时重新读取基线改走命令，不执行 GET 计划合并读改写。
- Web 匿名成员新增、显示名/顺序/非 owner 角色修改与软删除走 `member.add`/`member.update`/`member.remove` 命令，修改与删除携带受影响字段组令牌，不调用账号成员在线路由；成员修改、移除与解绑遵循角色层级限制，`admin` 仅可管理 `participant`，操作同级 `admin` 或更高角色成员返回 `403 role_not_higher`。已绑定计划 Web 团队页保留账号成员邀请、角色变更与所有权转移入口并显示同步说明（邀请与角色变更走命令层，所有权转移由服务端执行计划库迁移），不把服务端 403 作为通用错误暴露。
- 版本与阶段写路径：已绑定计划创建版本走 `version.create` 并携带当前 `expected_active_version_id`、`plan/activeVersionId` 令牌（回退版本另带 `base_version_id`）；`kind` 缺省 `version`，`snapshot` 只写未封存快照（不占版本号、不进版本列表），两种内容无变化时都不新增行。阶段更新走 `version.set_phases` 以 `base_version_id` 从当前生效版本派生（当前生效为快照时归一到其基线编号版本），携带 `plan/activeVersionId` 与基础版本 `content` 字段组令牌；在线切换 `version.activate` 仅接受编号版本，删除墓碑 `version.delete` 仅接受编号版本（删除生效编号版本时指针迁到剩余最新编号版本，当前生效为快照时指针不变），二者携带 `plan/activeVersionId` 与目标 `lifecycle` 令牌。未绑定计划调用 `itineraryApi` 在线写路由（`kind=snapshot` 同样只写快照）；并发进入绑定时重新读取基线改走命令，不先调用在线写路由再失败回退。
- 账单整修订：`expense.create`/`expense.update`/`expense.delete`/`expense.restore` 携带计划基线修订号；更新携带 `expense/<id>/revision` 字段组令牌，删除与恢复携带 `expense/<id>/lifecycle` 令牌，整修订字段白名单不包含 `receipts`、`revision` 与客户端账单 ID，金额（分）与汇率/数量按命令 DTO 数值提交，命令返回的修订映射为前端 `Expense`；未绑定计划走在线账单路由，并发进入绑定时重读基线改走命令。
- 附件上传与墓碑删除：Web 会话通过 `POST /api/plans/:planId/sync-commands/attachments/blobs` 上传 blob（解析请求体前校验 active 成员、`expense:create` 能力与绑定库；MIME 白名单、大小与配额；原子写 blob 并登记 `sync_blobs`/配额），成功后发 `attachment.add` 命令带基线；删除走 `attachment.delete` 墓碑命令并携带 `expense/<id>/revision`、`attachment/<id>/lifecycle` 字段组令牌，不直接写 `receipts_json` 或账单 revision。下载走 `GET /api/plans/:planId/sync-commands/attachments/:attachmentId/content`（成员与绑定校验、安全响应头）；未绑定计划使用在线路由，并发进入绑定时重读基线。ReceiptDialog 提供删除入口。
- 草稿采纳走命令层单事务且幂等：声明草稿（仅作者本人可采纳）→ 创建确定性版本 → 生效指针操作 → 推进草稿状态与同步序号 → 审计，重试不重复落版本。
- 已绑定计划支持 MCP 与平台 AI 的读取与正式写回：`create_version` / `POST /api/ai-generations/:jobId/adopt` 在已绑定计划上分别执行 `version.create` / `draft.adopt` 命令，按目标计划当前有效成员身份解析 actor，复用命令层实体上限/配额、幂等回执、`plan.command.apply` 审计与 `409 CONFLICT` 冲突错误（不跟随 Web 基线令牌，凭 `expected_active_version_id` 校验并发）；未绑定计划沿用在线服务（版本幂等/草稿采纳）；临时草稿生成保持原路径。MCP 直写工具（`create_version` / `adopt_draft`）默认不暴露，需超管在平台 MCP 接入配置中显式开启 `allow_direct_write`，关闭 MCP 接入时不保留该能力。

### 8.6 升级、回退与数据库切换

- 升级：先做一次一致性备份并保留上一版本；单实例运行，应停止旧实例后再启动新版本。容器入口依次执行 `wait-for-db` 与 `migrate-cli`；当前迁移保留 `001_init.sql` 通用基线与 `002_plan_search_trgm.pg.sql` PostgreSQL 增量，项目未公开前不做历史迁移/旧库兼容，旧版本库与旧 checksum 不兼容，升级前应重建数据库。迁移文件逐个在事务内执行并校验已应用迁移的 checksum，失败时回滚当前文件、记录维护状态并让启动失败。
- 回退：不得直接启动较早版本的程序指向已前进的数据库；需要回退时停写并通过受控恢复 CLI 从升级前备份恢复（`epoch = max(控制值, DB 值, 备份值) + 1`），客户端按 `LIBRARY_EPOCH_CHANGED` 走 fork 预览或快照引导重新收敛，并明确告知恢复后写入会丢失。
- SQLite 与 PostgreSQL 不可原地切换：`DATABASE_URL` 的 scheme 决定驱动、备份格式与实例控制元数据，不能修改连接串让已有数据原地换库，也不能把一种引擎的备份恢复到另一种引擎。迁移须搭建目标引擎的新实例，用跨实例离线账号导入导出 CLI（`npm run migration --workspace=@tripatlas/server -- export-account` / `import-account`）按账号迁移计划、附件与同步库数据；导出会撤销原会话与设备凭证，导入会重建分享链接且不自动合并账号。操作细节见 [README](../README.md#部署升级回退与数据库切换) 与 [docs/sync-operations.md](sync-operations.md)。

### 8.7 计划类型 × 路由 × 能力矩阵

| 能力/路由 | 未绑定本地计划 | 已绑定计划（已同步计划） |
| --- | --- | --- |
| 本地核心离线读写 | 允许 | 允许（离线副本） |
| 在线协作与邀请（创建/预览/接受邀请） | 不适用 | 邀请创建写审计；登录后预览只读、不占名额；接受走 `member.accept` 命令；邀请不因绑定而作废 |
| 账号成员角色变更与移除 | 不适用 | 走 `member.update`/`member.remove` 命令并写审计 |
| 所有权转移 | 不适用 | 在线 owner 发起，服务端单事务执行计划库迁移（日志/快照/投影/blob/配额/epoch/审计） |
| 公开分享创建 | 不适用 | 服务端独占链接管理路由放行；不写同步寄存器 |
| 字段组、匿名成员、版本、账单、附件写入 | 本地服务 | 仅命令层，带基线令牌 |
| 草稿与 AI 临时生成（仅作者私有，随私有草稿通道同步） | 允许 | 允许临时生成 |
| 草稿/AI 正式采纳（仅作者本人） | 本地服务 | 仅命令层单事务采纳 |
| MCP 与平台 AI 正式写回 | 不适用 | 仅读取 + `version.create` / `draft.adopt` 命令写回（按有效成员身份解析 actor）；MCP 直写工具需平台开启 `allow_direct_write`（默认关闭） |
| 计划删除/恢复（回收站） | 仅本地删除 | 仅命令层 `plan.delete`/`plan.restore`；撤销分享、保留绑定与成员并写生命周期审计 |
| 彻底删除整计划 | 仅本地删除 | 在线 owner 二次确认（统一 purge 路由或 `sync-commands/purge`，先经引用预检）或回收站到期（默认 30 天）自动执行的库级清除 |
| 投影只读与管理视图 | 不适用 | 由投影与读模型提供 |

说明：账号自有计划默认进入个人计划库，不再存在“未入同步库的在线计划（在线专用）”类型；绑定与协作、分享、邀请解耦。绑定标记是服务端判定已绑定计划的唯一依据；所有新增写路由默认需要显式加入白名单才能放行，不允许仅对已知旁路做黑名单拦截。

## 9. 本地副本、移动端与数据边界

### 9.1 本地同步表与三套清单

- 同步表与业务表位于同一本地 SQLite 库，业务写入、操作记录与发件箱写入在同一事务提交。
- 拆分三套清单：`BACKUP_TABLES/BACKUP_COLUMNS`（备份导出白名单）、`SYNC_TABLES`（同步元数据：绑定、副本身份、绑定代次、发件箱、已应用操作、ack 回执、游标、冲突、快照元数据、blob 缓存状态、私有草稿账本与游标）、`RESET_TABLES`（清空/恢复时清理范围）；同步元数据不写入 `meta`。
- `clearAll`、`importSnapshot`、`WorkspaceService` 与 `DataService` 两条清空入口统一清理同步表与同步凭证。
- 备份导出剥离账号 ID：`plan_members.user_id` 导出为空、`plans.owner_user_id` 导出为本地占位或由 owner 成员重推、`created_by` 统一为计划内成员 ID；恢复与清空清理同步表与凭证。备份导出 `formatVersion: 2`，恢复只接受版本 2；备份不导出 `drafts.author_account_id`，恢复后草稿归属为空（下次绑定时认领）。
- 本地结构由 `packages/local-data` 的 `LOCAL_MIGRATIONS` 管理，已发布的迁移版本不修改，结构变更追加迁移版本并同步更新三套表清单与测试。统一数据模型以 `plans.active_version_id` 单一指针表示生效版本，成员账号链接拆分为 `plan_members` 与 `plan_member_accounts`，附件统一模型包含 `sha256`/`deleted_at`，账单按同步修订模型固化金额、币种、汇率、分摊与附件 ID 集，`expenses.receipts_json` 为派生投影列（长期约束见 §9.6）。

### 9.2 客户端凭证存储与本地数据保护

- Android 端 `allowBackup="false"`，并配置 `dataExtractionRules` 与 `fullBackupContent` 排除云备份与设备迁移；iOS 端通过 Keychain 仅保存本机可用的安全存储项。
- 迁移前 `VACUUM INTO` 生成的副本移入 `no_backup` 目录并纳入清理，避免进入系统备份。
- Android 使用 `TriAtlasSecure`（Keystore + AES-GCM），iOS 使用 Keychain 插件保存凭证，按实例、空间与账号命名空间隔离；退出登录与解绑只清理同步凭证，不误删 AI Key。

### 9.3 操作者上下文、读模型与维护闸门

- 未绑定空间的操作者为计划本地 owner 成员，`local-owner` 仅作占位；绑定后按计划映射账号到成员。本地服务（`planService`、`itineraryService`、`memberService`、`buildSummary().my_role` 等）不再写死 owner。
- 命令与物化分离：绑定空间写入走“命令校验 → 生成操作 → 共享合并引擎物化 → 写发件箱”，同一 SQLite 事务；业务写入、草稿采纳、模板实例化、导入等组合命令不拆成多个独立事务。
- 本地读模型 = 服务端已应用基线 + 待发操作覆盖层；待发操作参与冲突推导；`ack` 后移出发件箱并写回执；被永久拒绝的操作进入隔离区，依赖操作重定位或隔离，不阻塞整个发件箱。
- 备份、恢复、清空、绑定、解绑与迁移持维护独占权，取消并等待在途同步；维护期间 UI 只读。
- 附件与 blob 写入使用 staging 加原子重命名；本地恢复在文件存储暂存新旧字节并持久化 SQLite 恢复日志（prepared/committed），提交只把日志标为 committed，失败或跨进程中断后由下次启动按日志回滚旧附件或校验补写最终文件并清理暂存；GC 计入墓碑、冲突候选与发件箱引用。

### 9.4 绑定后可离线编辑范围

可离线编辑：计划字段组与生命周期（回收站）；匿名成员新增、显示名、顺序、非 owner 角色与软删除；新建/导入/采纳新行程版本并自然生效；账单新建、整体修订、软删除与恢复；附件添加、墓碑与按需下载。

服务端独占（仅在线）：账号绑定、owner 角色与账号成员状态、所有权转移、邀请、公开分享、永久彻底删除（在线确认或回收站到期自动清除）；显式切换生效版本指针与删除版本仅在在线命令中提供。公开分享链接在已绑定/共享计划上按能力开放：拥有 `itinerary:export` 的成员可创建并查看/撤销自己创建的链接，`share:manage`（owner/admin）可查看与撤销全部链接（在线能力可用时显示）；所有权转移由在线 owner 发起并由服务端执行计划库迁移（要求计划无开放冲突、目标成员有效且目标库配额充足）；永久彻底删除不提供离线入口（仅在线 owner 命令或回收站到期自动清除）。

### 9.5 客户端接入（移动端）

- 保持 `AppMode='local'`；新增可选能力（远程连接、自有计划同步）与 `SyncPort`，动态连接/绑定/同步/维护状态只由 `SyncPort` 提供；未绑定时界面与行为不变。
- 移动端复用共享 React UI（`@tripatlas/ui/online`）与统一应用服务契约，不直接导入 `packages/sync` 的操作信封、发件箱或合并引擎；同步状态、可执行操作与错误码文案经 `SyncPort` 与 `@tripatlas/core/sync` 的纯视图模型提供。在线专属能力（账号、协作、公开分享、平台管理等）由 `CapabilityProfile` 与可选扩展端口控制，缺失时不渲染入口。
- 移动端构建打包共享 UI 及其依赖；在线专属页面经路由懒加载不进入本地首屏 chunk，登录、绑定预览、同步状态、设备管理与冲突解决页面复用共享路由与组件，不维护独立视图切换壳；页面不判断 Capacitor/Web 环境。
- 传输以独立原生 HTTPS 同步通道为主：GET/POST、blob 流式上传下载、响应大小上限、取消与超时、TLS-only（调试 localhost 显式开关）、禁止跨源重定向与鉴权头转发、证书错误明确提示。WebView `fetch` 仅作开发回退，且只在明确网络或 CORS 错误时回退。CORS 来源（含 `https://localhost`）的配置与部署说明见 [sync-deployment.md](sync-deployment.md) 的「CORS 来源」一节。
- 同步触发时机：回前台、网络恢复、手动触发、绑定与解绑后、本地可同步写入提交后的去抖自动同步（默认约 2.5 秒，连续写入合并），以及 App 在前台时的定时同步（默认约 60 秒，启动与回前台恢复，退后台立即停止并取消未触发的去抖）；自动触发仅在已连接并登录、协议兼容且在线时发请求，离线期间的本地变更留待网络恢复或下一次前台触发推进，同步进行期间产生的本地变更在本轮结束后补跑一次；不做常驻后台同步，也不依赖服务端事件推送。
- 同步变更提示：同步收到远端变更（`data-changed`）时，共享 UI 在底部安全区上方显示可手动关闭的悬浮提示，不占文档流；普通完成提示自动消失，警告（如共享计划已从本机移除）保留到手动关闭；解除绑定等显式操作不弹全局提示，错误与冲突仍由同步面板和冲突入口持续呈现。

### 9.6 长期数据模型、版本不可变与本地数据保护

- 版本不可变与两层模型：`itinerary_versions.kind` 区分编号版本（`version`，`version_no` 为唯一编号）与未封存快照（`snapshot`，`version_no IS NULL`，不占版本号、不进版本列表）；`plans.active_version_id` 是当前生效行的唯一指针，可指向编号版本或快照。编号版本与快照内容一律不可原地修改，写入后只能切换指针或写墓碑；`version_no` / `display_order` 仅用于展示与编号，删除墓碑使编号不复用。
- 编号版本只在显式封存（完成编辑 / 保存为版本）、导入、恢复 / 设为当前、阶段更新（`setPhases`）、草稿采纳、AI 采纳与 MCP 写入等节点创建，均记录派生来源 `derived_from_version_id`；自动暂存与离开页面只写或复用快照，不产生编号版本。编号版本仅在内容与当前生效编号版本不同时新增，内容无变化的封存请求返回当前编号版本（no-op）；快照内容与当前生效编号版本相同则指针回到基线编号版本且不新增快照，与当前生效快照内容相同则复用当前快照。
- 快照回收：保留（1）当前生效指针指向的快照，（2）被草稿 `base_version_id` / `adopted_version_id`、冻结分享 `frozen_version_id`、其他版本 `derived_from_version_id` 引用的快照，以及（3）最近一条未被引用的快照；其余未引用快照写 `deleted_at` 墓碑（不物理删除，保证投影一致）。快照不提供普通删除/激活入口（`version.delete` / `version.activate` 仅接受编号版本），并受与版本相同的清除引用保护。
- 版本标识：草稿、AI 编辑、MCP 与冻结分享以 `version_id` 作为版本身份（可指向编号版本或未封存快照）；草稿与 AI 仅以 `base_version_id` 定位基准版本（基准不存在或已删除返回 409；首版草稿为 `null`），数字版本号仅用于展示与版本编号，不参与基线定位；从快照派生编号版本时 `derived_from_version_id` 归一到其基线编号版本。采纳记录 `derived_from_version_id` 与 `adopted_version_id`。冻结分享保存 `frozen_version_id`，按 ID 读取包含墓碑版本的内容，阶段更新不改变冻结分享内容。
- 彻底清除前引用预检：`collectPlanPurgeReferences` 盘点未撤销冻结分享、未采纳草稿的基准版本引用与已采纳草稿的落成版本引用（覆盖编号版本与未封存快照）；普通软删除时已自动撤销全部公开/冻结分享链接（恢复不重新生效），owner 彻底删除（统一 `POST /api/plans/:planId/purge` 与已绑定 `sync-commands/purge`）在预检存在阻塞引用时返回 `409 CONFLICT`（`reason=purge_references_unresolved`）并写失败审计，不直接删除仍被引用的版本行；回收站过期自动清除在存在任一阻塞引用时跳过并记录告警与跳过审计。
- 统一模型：`plan_members` 只存同步档案（`role`、`display_name`、`avatar_url`、`joined_at`、`seq`、`status`），账号联系信息拆分到 `plan_member_accounts`（`user_id`、`contact_type`、`contact_value`）；备份不导出真实账号 ID 与账号链接，`created_by` 使用计划内成员 ID。`receipts` 为统一附件模型（`file_name`、`sha256`、`size_bytes`、`deleted_at`），`expenses.receipts_json` 是活跃 `receipts` 的派生投影列，命令层不直接写入；账单修订固化金额、币种、汇率、分摊与附件 ID 集。
- `importLevel`：同步寄存器、导入与命令层要求显式提供 `L0`–`L3` 之一，缺失或非法值拒绝导入/迁移并回滚，不设默认值、不静默归一。
- 本地迁移与备份：`LOCAL_MIGRATIONS` 保留已发布基线并按版本追加结构迁移；备份格式 `formatVersion: 2` 要求 `tables` 包含全部 11 张必需业务表（空表用空数组表示），UI 预检、服务层与恢复共用同一校验契约，缺表或未知表在写入前拒绝；`missingFiles` 显式记录元数据存在但内容未取回的附件，恢复只接受版本 `2` 并拒绝其它版本。恢复校验每个附件的大小、大小上限（5 MiB）与 SHA-256，拒绝重复/未知/矛盾文件与哈希不一致；恢复与清空共用 `RESET_TABLES`（`SYNC_TABLES` + 本地业务表）在单事务内清空后回填，得到未绑定空间。附件文件恢复使用 staging 与 SQLite 恢复日志（prepared/committed），跨进程中断后启动先回滚或收尾校验并清理暂存。
- Android 本地数据保护：`allowBackup="false"`，`dataExtractionRules` 与 `fullBackupContent` 排除云备份和设备迁移；升级迁移前用 `VACUUM INTO` 生成副本并移入 `no_backup` 目录（按前缀保留最近 3 份），迁移失败停止启动并保留原库与副本。同步凭证使用 `sync:<instanceId>[:<spaceId>]:<accountId>:<key>` 命名空间，`clearSyncCredentials` 只删除指定或全部 `sync:` 前缀键，不触碰 `ai.*` 等 AI Key；原生安全存储删除同步 `commit()` 落盘。
- 本地驱动与启动恢复：Android 优先社区 SQLite 驱动、失败回退原生插件，Node 驱动用于测试与工具，驱动与迁移契约测试使用同一套断言；启动时先处理未完成的附件恢复日志（回滚或收尾校验，失败阻止加载），再重置维护标记并清理孤立临时文件与无引用附件/blob 缓存，对账清理不阻塞业务读取。

## 10. 删除、彻底删除与错误处理

### 10.1 普通删除与彻底删除

- 普通删除为回收站加墓碑寄存器，可恢复；共享/已绑定计划软删除立即撤销全部未撤销公开分享链接（含冻结分享）并写 `plan.lifecycle.delete` 审计，恢复写 `plan.lifecycle.restore` 审计且不自动恢复分享链接，同步绑定与成员关系保持不变。
- 回收站默认保留 30 天（`RECYCLE_BIN_RETENTION_DAYS` 可配置）；服务端启动后立即执行一次并在 `RECYCLE_BIN_SWEEP_INTERVAL_MS`（默认 1 小时，0 禁用后台定时清扫）周期扫描过期计划，也可用 `npm run recycle-bin --workspace=@tripatlas/server -- sweep [--dry-run] [--now <iso>] [--limit <n>]` 手动执行。
- 过期计划先经 `collectPlanPurgeReferences` 引用预检：存在未撤销冻结分享、owner 自己草稿的未采纳基线引用或已采纳版本引用时跳过（其他成员的私有草稿不阻塞 owner 彻底删除），记录 `plan.recycle_bin_skipped` 告警日志并写 `plan.purge`（`result=failed`、`reason=purge_references_unresolved`）审计，同一回收站周期只写一次跳过审计；引用解除后下一轮继续清除。恢复计划会清除 `deleted_at`，恢复后的计划不再过期。
- 无阻塞引用时自动彻底清除：未绑定计划在单事务删除该计划全部投影与依赖行并写 `plan.purge` 审计（`reason=recycle_bin_expired`）；已绑定计划以系统触发走库级清除（`trigger=recycle_bin_expired`）：获取库写锁并提升 `library_epoch` / purge 水位 → 单事务删除该计划投影、该计划全部操作日志、包含该计划的快照、冲突、作用域内幂等记录、AI 引用、搜索与花名册，并把该计划的草稿转为 `revoked` 墓碑（清空正文与版本引用，供作者设备收敛） → 仅保留无内容 purge 墓碑（`reason=recycle_bin_expired`、`purged_by_user_id=system:recycle_bin`）→ 禁止该计划 blob 下载，提交后 GC 无引用 blob → 写审计（仅元数据）。owner 仍可在线二次确认立即彻底删除已绑定计划（`reason=owner_purge`）；自动过期清除的审计操作者为 `system:recycle_bin`（角色 `system`）。
- 其他设备收到 `LIBRARY_EPOCH_CHANGED` 后重拉不含该计划的快照，保留其他计划的发件箱；针对已清除计划的未应用待发操作进入隔离或返回 `orphaned` / `ORPHANED_BY_PURGE`，已应用操作的精确重放仍先返回 `duplicate`；任何情况都不复活该计划。
- 确认文案必须说明例外：离线设备与已解绑设备上的本地数据、用户已导出的文件、此前导出的备份中的副本不会因此消失。
- 平台治理与超管审计：平台管理默认只读元数据与治理标记；计划正文（备注、特殊需求、偏好及行程版本、账单、附件元数据）必须由超管通过 break-glass 申请限时授权（`ADMIN_BREAK_GLASS_TTL_MINUTES` 默认 15 分钟，范围 1–120），二次确认且原因必填（`POST /api/admin/plans/:planId/break-glass`），再凭授权读取正文（`GET /api/admin/plans/:planId/content?grant_id=...`），可主动撤销（`DELETE /api/admin/break-glass/:grantId`）。授权、正文查看、撤销及所有拒绝访问均写入平台审计（`platform.plan.break_glass.grant` / `revoke`、`platform.plan.content.view` 及 `_denied`），正文查看审计仅记录授权与结果数量等元数据；既有治理动作保持统一审计且不直接修改同步寄存器。
- 单条数据物理清除只通过后台合规 / GC 入口执行（`purgeSingleEntity` 与 `npm run compliance --workspace=@tripatlas/server -- purge --plan-id <id> --kind <itinerary_version|expense|attachment> --id <entityId> --reason <text> [--dry-run]`），不提供普通用户 HTTP 路由；普通用户删除保持墓碑。
  - 仅允许清除已墓碑（`deleted_at` 非空）的单条行程版本、账单或附件。清除前执行引用检查：行程版本被生效指针、派生版本、草稿基准/采纳或未撤销冻结分享引用时阻塞；账单被关联账单引用或其附件被其他账单引用时阻塞；附件被其他账单引用时阻塞。`--dry-run` 只返回 `would_purge` / `blocked` 与阻塞计数，不产生写入或审计。
  - 未绑定计划单事务物理删除投影行、关联附件行与在线幂等回执；已绑定计划在同一事务内从合并状态寄存器与 `appliedOps` 写元数据中移除目标实体寄存器、删除对应冲突与 blob 引用、将包含目标实体的命令回执改写为 `{ purged: true, entity_kind, entity_id }` 占位、提升 `library_epoch` 并生成检查点（清空操作日志与既有快照，写入仅含脱敏状态的新快照）、更新配额，然后删除投影与附件行；提交后回收无引用的 blob 行/文件及无引用附件文件。
  - 成功或阻塞均写 `compliance.data.purge` 审计（操作者 `system:compliance`、角色 `system`），仅记录计划、实体类型/ ID、阻塞计数、删除计数与 epoch 等元数据，不记录票据内容或文件名；阻塞原因 `entity_not_tombstoned` / `purge_references_unresolved` 以 `result=failed` 记录。
- 跨账号所有权转移：未绑定计划保持在线角色互换；已绑定计划由 owner 通过 `POST /api/plans/:planId/transfer-ownership` 发起，服务端在单事务内调用 `ownershipTransfer.ts` 执行计划库迁移。迁移校验目标成员为 active 且已绑定账号、目标与当前 owner 非同一账号、源计划无开放冲突，并按目标库配额限制校验操作数、存储与 blob 上限；随后从源库合并状态提取该计划全部已解析寄存器，交换原 owner 与目标成员的 `member/<id>/role`（原 owner 降为 `admin`），通过 fork 合并为目标库生成并追加基线操作，在目标库物化投影、账号链接与冲突，迁移 `sync_blob_refs` 并调整源/目标库 blob 配额；`plan_library_bindings` 迁移到目标账号计划库并记录新基线序号。源库移除该计划并写入 `purgedPlanIds`，清理该计划在源库的命令回执、冲突与旧同步资格记录，生成压缩检查点（清空既有快照与已压缩操作日志）；目标库保留基线日志并写入新快照；源库与目标库 `epoch` 各提升 1。审计 `plan.ownership.transfer` 仅记录迁移前后所有者/成员、库与代次、基线操作数与迁移 blob 数等元数据。目标库配额不足（`413 SYNC_QUOTA_EXCEEDED`）、存在开放冲突、目标成员匿名或失效、同一账号均拒绝且整事务回滚。
- 运营核验后的单计划迁移：不提供自动账号合并。运营人员通过 `npm run migration --workspace=@tripatlas/server -- migrate-plan --plan-id <planId> --from-account <id|email> --to-account <id|email> --confirm-plan-id <planId> --reason <text>` 执行 `migratePlanForOperator`：显式二次确认计划 ID 与原因，校验计划未删除且当前所有者与来源账号一致、目标账号存在且与来源不同；目标账号尚未加入计划时创建新的 active owner 成员档案与账号链接。未绑定计划单事务交换角色并更新 `plans.owner_user_id`；已绑定计划复用上述 `ownershipTransfer.ts` 迁移同步库（目标成员寄存器随基线一起写入，目标库/源库 epoch 各提升 1），并把迁移前后所有者、成员、库与 epoch、基线操作数与迁移 blob 数等元数据写入 `operator.plan.migrate` 审计（操作者 `system:operator_migration`、角色 `system`，不记录计划正文）。
- 跨实例离线导出/导入包：CLI 为 `npm run migration --workspace=@tripatlas/server -- export-account --account <id|email> --package-dir <dir> --reason <text>` 与 `import-account --package-dir <dir> --reason <text>`。导出包目录包含 `manifest.json`（格式标识、来源实例、主账号、文件大小与 SHA-256）、`data.json` 及 `files/blobs/*`、`files/attachments/*`；范围覆盖主账号及其名下计划、成员与资源依赖、同步库状态/日志/快照/冲突/配额/blob 引用，不包含口令、会话、设备凭证、MCP 令牌、AI 配置、邀请、访问日志或 share token 明文。导出时撤销主账号全部会话/设备凭证/MCP 令牌并写 `instance.migration.export` 审计；导入前校验清单、路径与文件哈希（篡改或缺失拒绝），在单事务内逐表检查 ID/邮箱等冲突，存在冲突返回 `409 CONFLICT`（`reason=id_conflict`）并写 `instance.migration.import` 失败审计且不落库。导入时账号口令替换为不可用占位并撤销凭证、权限强制降为普通用户；附件与 blob 校验后写入内容寻址存储并改写票据路径；分享链接使用目标实例密钥与盐重建令牌、清零访问/失败计数，返回新的分享 URL；同步库 `epoch`、状态/快照/墓碑内 `epoch` 均提升 1，绑定清空设备会话字段；实例控制文件与 DB 镜像 `epoch` 同步提升 1；成功写 `instance.migration.import` 元数据审计。事务失败清理本次新写入的 blob 文件并回滚。
- 私有草稿的撤回与账号注销：所有计划清除路径（owner 彻底删除、回收站到期、库级 purge 与合规清除）都把草稿转为 `revoked` 墓碑而不是物理删除；成员被移除或退出时该成员在该计划的草稿同样撤回；被撤回的草稿在作者设备拉取后删除本地行。计划彻底删除不因其他成员的私有草稿阻塞。账号注销时物理删除该账号的私有草稿与序号计数器。

### 10.2 错误处理矩阵

| 情形/错误码 | 客户端处理 | 保留数据 |
| --- | --- | --- |
| `401`/会话失效 | 暂停同步，引导重新登录 | 保留绑定、游标、冲突与发件箱 |
| `400 CLIENT_VERSION_TOO_OLD` | 停止同步并提示升级客户端 | 保留绑定、本地副本与发件箱 |
| `403 DEVICE_REVOKED`、`ACCOUNT_BANNED` | 停止同步，提示同账号重登可恢复 | 保留自有本地副本、绑定与发件箱；不自动清除 |
| `410 PLAN_PURGED` | 只清除该计划作用域与相关待发操作 | 保留其他计划与发件箱 |
| `LIBRARY_PURGED` | 清除本库同步状态，本地按未绑定空间处理 | 不静默删本地；用户另行选择 |
| `LIBRARY_EPOCH_CHANGED` | 本地领先快照则 fork 预览，否则按 `snapshot_repair` 快照引导修复 | 保留发件箱与冲突 |
| `CURSOR_AHEAD` | `snapshot_repair`：fork 预览或快照引导修复 | 不清空本地 |
| `ORPHANED_BY_PURGE`（未应用操作或快照恢复后的重放） | 隔离该操作并提示；已应用操作的精确重放仍返回 `duplicate`，不进入隔离 | 不复活已清除计划 |
| `PREVIEW_STALE` | `refresh_preview`：开启新绑定会话重新预览，是唯一要求重新绑定的错误 | 不发布基线操作 |
| `BASELINE_REQUIRED`、`409 CONFLICT` | `conflict_repair`：提示刷新基线并解决冲突 | 不覆盖写入 |
| 普通 `403`/`410`/`5xx`/`429` | 指数退避重试 | 不清数据 |
| `INVALID_SERVER_URL` | 停止同步并提示修正同步服务器地址（必须为 HTTPS，仅本机调试允许回环 HTTP） | 保留本地数据、绑定与发件箱 |
| `REDIRECT_BLOCKED` | 停止同步并提示填写最终可用的 HTTPS 地址（不跟随重定向） | 保留本地数据、绑定与发件箱 |
| 网络中断 | 保留发件箱，待下次触发 | 不清数据 |

信封、寄存器、解决操作与首次绑定校验的细粒度错误码由共享内核 `SYNC_ERROR_CODES` 统一定义，服务端不得另起一套名称；推送时按上表归入 `rejected_permanent`，绑定预览/确认时可作为 `4xx` 预览错误返回：

- 版本与信封：`UNSUPPORTED_PROTOCOL_VERSION`、`UNSUPPORTED_MERGE_RULES_VERSION`、`CLIENT_VERSION_TOO_OLD`、`INVALID_OP`、`PAYLOAD_HASH_MISMATCH`、`INVALID_CAUSAL_CONTEXT`、`NON_SEQUENTIAL_REPLICA_SEQ`、`LAMPORT_NOT_MONOTONIC`、`ORIGIN_EQUIVOCATION`、`OP_ID_REUSE`。
- 寄存器写入：`INVALID_REGISTER_PATH`、`INVALID_REGISTER_VALUE`、`DUPLICATE_WRITE`、`UNSORTED_WRITES`。
- 冲突解决：`INVALID_RESOLUTION`、`UNKNOWN_RESOLVED_CANDIDATE`、`RESOLUTION_NOT_COVERED`、`CHOSEN_VALUE_MISMATCH`。
- 首次绑定：`OWNER_MEMBER_ID_COLLISION`、`MISSING_LOCAL_OWNER`、`MULTIPLE_LOCAL_OWNERS`、`MISSING_REMOTE_OWNER`。

`ORPHANED_BY_PURGE` 仅用于未应用过的操作以及经快照恢复状态上的重放；同一已清除计划上已应用操作的精确重放先由幂等规则返回 `duplicate`，两种结果都不会复活计划。

## 11. 安全、运维、备份恢复与测试

### 11.1 安全

- 设备凭证独立签发与撤销；改密、管理员重置密码、封禁与恢复备份撤销全部会话、设备凭证与 MCP 令牌；Web 退出只撤销当前会话。管理员在 `POST /api/admin/users/:userId/password-reset` 只于本次响应返回一次性 `reset_token`，公开端点 `POST /api/admin/password-reset/consume` 凭令牌设置新密码并撤销全部凭证。临时封禁到期后，登录、会话鉴权与设备鉴权自动恢复账号为 `active` 并清除封禁字段；永久封禁（`banned_until` 为空）不自动恢复。
- TLS 由受支持的反向代理（Caddy 或 Nginx）终止，应用只监听私有地址或回环；`TRUST_PROXY` 配置精确代理层数；生产环境（`NODE_ENV=production`）下全部 `/api` 路径（认证、同步、计划、草稿、票据、管理、AI、MCP、公开分享读取等，含 `OPTIONS` 预检；仅 `GET`/`HEAD /api/health` 健康探针除外）在 `req.secure` 为假时返回 `403 HTTPS_REQUIRED`。路径匹配前归一化大小写、重复斜杠、点段与百分号编码（含重复编码），无法解码的路径同样拒绝；`req.secure` 取直接 TLS 或受信代理转发的 `X-Forwarded-Proto: https`（受 `TRUST_PROXY` 与 `TRUSTED_PROXY_COUNT` 约束）。应用为全部响应设置 `nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`X-Frame-Options: DENY` 与 CSP（API 严格 `default-src 'none'`，Web/分享文档允许同源、内联样式/运行时、地图 SDK 的 `'unsafe-eval'`/`blob:` 与高德/腾讯已知域名），并在 `req.secure` 为真时下发 HSTS（代理也可配置相同值）；PostgreSQL 连接启用 SSL 证书校验。
- 登录：失败限流与锁定、防时序枚举、scrypt 限并发；限流始终启用，不提供关闭配置项。
- 分享：令牌只存 `HMAC-SHA256(shareTokenSalt, token)` 哈希（前缀 `v1$`），盐缺失或为空时拒绝查询，不回退无盐哈希；受控恢复轮换盐，跨实例迁移使用目标实例盐重建令牌。公开分享 API（`GET /api/public/plans/:token`）与 `/s/:token` 预渲染统一遵守链接 `frozen` 版本、撤销/过期、最大访问次数与访问计数；同一次预渲染与 API 访问通过一次性去重凭证只计一次；`/s/:token` 与公开分享 API 各自按 IP 限流且只接受 GET。
- 附件上传（设备通道、绑定暂存、共享计划与 Web 命令层）除 MIME 白名单外还校验内容魔数（PNG/JPEG/WebP/GIF/HEIC/HEIF/PDF 签名；纯文本要求合法 UTF-8 且无二进制控制字符）。Blob 写入前完成鉴权、配额与成员能力校验；流式写临时文件、校验大小与哈希后原子重命名；MIME 白名单（禁止 SVG 与 HTML）；响应带 `X-Content-Type-Options: nosniff`，非图片强制 `Content-Disposition: attachment`，文件名不拼入响应头；下载同时校验计划引用与当前权限；跨账号去重不泄露存在性。
- 日志按事件白名单字段并做值级脱敏，不记录令牌、密码、载荷正文、标题、备注、文件名与邮箱；错误日志只含错误码、requestId 与脱敏原因；探针与 logcat 纳入扫描。审计覆盖绑定/解绑、设备注册/撤销、改密/封禁、恢复与 epoch 提升、彻底删除、配额与平台操作；审计保留期由部署方落实。

### 11.2 运维、备份与恢复

- 服务端备份同时覆盖数据库、blob 与票据文件、密钥与控制元数据 manifest，保证一致；恢复前校验缺失与损坏。
- 提供恢复 dry-run 与定期恢复演练；同步体检（实例、epoch、各库最新序号、未压缩日志、孤立或缺失 blob、待恢复标记）；从操作日志与快照全量重建投影的 CLI 与一致性校验。
- 可观测性只记录延迟、数量、字节与错误码，不记录内容。

### 11.3 验证策略

- 合并内核：单元与性质测试、黄金向量（随机排列、重复与乱序投递、因果依赖、字段组并发、删除与编辑、指针并发、解决后再并发、fork 合并、缺失不删除、purge 后重放、过期 epoch 回执），验证收敛与确定性。
- 服务端：路由守卫矩阵、跨账号 IDOR、伪造 actor、角色与账号绑定、每操作事务、PostgreSQL 并发、基线缺失与过期、409 候选、草稿并发采纳、受控恢复演练、Web 回归。
- 本地：真实 Node SQLite 驱动与 Android community/原生回退两驱动覆盖迁移、事务回滚、并发命令与同步应用、备份无账号 ID 与同步状态、恢复与清空全清、绑定态导出再导入、已有数据库升级、附件崩溃恢复。
- 私有草稿：共享 LWW 规则与优先级、服务端按作者隔离与私有草稿 push/pull（LWW、撤回、越权与成员移除）、本地私有草稿通道（认领、收敛、分页、账号切换、拉取撤回删除本地行）与备份剥离作者归属的测试。
- 移动端：Android 构建与设备冒烟（登录不改远端、预览与确认及过期重预览、双端一致、断网收敛、换手机拉取、冲突解决、解绑后本地可用、备份恢复为未绑定空间）；ESLint 导入规则与构建产物扫描。
- 最终通过根 `npm run verify`、服务端 PostgreSQL 测试、Android 构建与设备冒烟；机器验证与构建命令以 `.github/workflows/ci.yml` 与 `package.json` scripts 为准。

## 12. 同步 API 与客户端端口概览

以下为设计契约中的接口轮廓，具体路径与字段在实现时细化，语义以本文为准。

### 12.1 服务端同步端点

| 端点组 | 语义 |
| --- | --- |
| 实例与协议协商 | 返回 `instance_id`、`protocolVersion`、`mergeRulesVersion`、最低客户端版本与配额上限；`GET /protocol` 通过查询参数协商，不匹配时显式拒绝 |
| 设备注册/列表/撤销/轮换 | 使用 Web 会话注册设备并领取设备凭证；撤销与轮换按账号与设备 |
| 绑定会话 `begin/preview/confirm/cancel` | 固定快照与清单哈希、返回预览令牌与统计；确认时校验基线并发布基线操作；取消或过期清理暂存 |
| 推送 | 接收操作批次，逐条返回 `accepted/duplicate/rejected_retryable/rejected_permanent/blocked` 与相关回执 |
| 拉取 | 按 `library_seq` keyset 增量拉取，返回本页操作、最新 `library_seq` 与 `epoch`；游标超前返回 `CURSOR_AHEAD` |
| 快照 | 包装层快照：内核 `MergeSnapshot` 切片（`knowledge`、`maxLamport`、活跃候选、`purgedPlanIds` 与可选计划作用域 `scopePlanId`/`planHistory`）附加 `library_seq`、`epoch`、purge 水位与副本元数据；可伴随 `LIBRARY_EPOCH_CHANGED` |
| 冲突读取与解决 | 列出当前冲突（冲突 ID、寄存器、全部候选完整值）；解决通过推送带 `resolution` 的操作完成 |
| 私有草稿 `push`/`pull` | `POST /api/sync/v1/private-drafts/push` 与 `GET /api/sync/v1/private-drafts/pull?since=&limit=`：设备凭证鉴权并沿用限流与请求体上限；按作者账号隔离，逐条 LWW 写入并返回 `applied`/`stale`/`rejected`，拉取按 `sync_seq` 增量返回（含 `revoked` 墓碑），不占用同步库游标、操作日志与个人库配额 |
| Blob 上传/下载 | 上传先写暂存区并校验哈希与大小；下载校验计划引用与当前权限；已清除计划返回不可用 |

端点约束：请求体解析与解压上限独立于通用 JSON 限制，支持单条与批量上限；限流始终启用，按账号、设备与 IP 限流；配额预检先于大请求体处理；响应与错误只含脱敏信息。`GET /protocol` 无需设备凭证；自有计划库同步端点（`/api/sync/v1/*`，不含独立路由的 `/api/sync/v1/shared/*`）的设备鉴权链要求携带语义化版本请求头 `x-tripatlas-client-version`，缺失、格式非法或低于最低版本返回 `400 CLIENT_VERSION_TOO_OLD`。共享计划同步端点 `/api/sync/v1/shared/*` 当前不校验该请求头。

### 12.2 客户端端口

- `SyncTransport`：由原生 HTTPS 通道实现，提供 GET/POST、blob 流式上传下载、超时、取消与大小上限；请求自动携带应用版本的 `x-tripatlas-client-version` 头，调用方已设置时不覆盖。
- 同步凭证存储：基于 `SecretStore`，按实例、空间与账号命名空间（`sync:<instanceId>[:<spaceId>]:<accountId>:<key>`）存取设备凭证，不进入 SQLite 或备份。
- `SyncPort`：暴露连接与登录状态、绑定预览/确认/取消、同步状态与手动触发、设备列表与撤销、冲突列表与解决、维护只读状态与数据变更订阅；动态状态只由 `SyncPort` 提供。
- 客户端平台宿主：当前正式支持 Android，Capacitor 宿主位于 `apps/mobile`（同时提供 Android/iOS 共享的移动 JS 运行时与构建产物）；iOS 宿主骨架位于 `apps/ios`（Capacitor Swift 插件实现 SQLite/Keychain/附件/平台/HTTP 桥），待 Xcode 编译、真机冒烟并逐项对标 Android 后再纳入当前方案；桌面宿主骨架位于 `apps/desktop`（Tauri 2，当前仅复用 Web 在线共享 UI 与 `window.__TRIATLAS_NATIVE_HOST__` 宿主桥，尚未提供本地优先能力，暂不纳入当前方案）。两端骨架只复用共享 UI 与端口，不复制业务规则；后续完善时以 Android 为功能基线。
- 多本地空间管理：设备级空间注册表（独立 `tripatlas_spaces` SQLite）记录空间列表、当前活动空间与账号绑定占位；每个空间拥有独立 SQLite 数据库、附件子目录、迁移前备份前缀、维护协调器、备份导出与同步凭证命名空间（默认空间使用根数据库与根附件目录，其他空间使用 `tripatlas_workspace_<spaceId>` 数据库与 `triatlas/attachments/<spaceId>`）。移动端设置页提供列出、新建、切换（重载宿主）、删除（禁止删除当前空间、唯一空间或已绑定空间）入口。`SyncPort` 绑定时先经设备级绑定注册表校验同一账号不得已在其他空间处于绑定态（`ACCOUNT_BOUND_IN_OTHER_SPACE`），绑定成功后 `claim`，解绑或移除本机副本后 `release`。
- 本地协调器：负责推送发件箱、拉取并事务应用远端操作、推进游标、维护待发覆盖层与冲突推导、处理 `ack` 回执与 epoch 变化；凭据有效时在自有绑定与共享副本 pass 之后追加一次私有草稿通道同步；不依赖 UI。

## 13. 共享计划离线副本与同步

已绑定计划：所有者通过个人计划库同步自己的计划（首次绑定准备自动纳入已有自有活跃计划，已开通个人库后新建计划自动入库）；其他账号成员经账号成员链接在本地维护完整离线共享副本。`/api/sync/v1/shared` 仅向协作成员提供共享副本，所有者不出现在 `/shared/plans` 中。本节为共享计划同步的实现边界；其余未接入能力仍按 §8.7 与 §9.4 拒绝或保持隐藏。

### 13.1 服务端业务接入

- 账号成员邀请、接受邀请、角色变更、移除、主动退出与解绑账号链接在已绑定计划上接入命令层：邀请创建不写寄存器但写 `plan.member.invite` 审计；角色变更写 `member/<id>/role`（`member.update`），移除或主动退出写 `member/<id>/lifecycle = left` 并清除账号链接（`member.remove` / `member.leave`，`plan_member_accounts.user_id` 置空），解绑账号链接写 `member.unlink` 并通过命令层 `accountLinks` 物化清空账号链接、成员保留为匿名有效成员；接受邀请写新成员 `profile/role/lifecycle` 并在同事务递增邀请使用次数。所有成员写操作同时写入 `plan.member.*` 与 `plan.command.apply` 审计。
- 已绑定计划的账号成员收到设备授权后，经 `/api/sync/v1/shared` 发现可同步计划；多台设备按最新成员关系独立鉴权，成员被移除、主动退出、账号链接解绑或角色降级后，后续发现/快照/推送立即按新身份校验：失去成员身份返回 `shared_plan_not_member`，角色降级后超出新权限的操作在共享推送中按操作返回 `rejected_permanent/FORBIDDEN`（客户端隔离）。成员寄存器写入与冲突解决还要求操作者角色严格高于目标成员当前角色（`admin` 仅可管理 `participant`，越级返回 `details.reason = role_not_higher`；目标为 `owner` 返回 `owner_member_immutable`）。成员主动移除自己的本地副本不影响服务端数据。
- 未绑定计划与退出/解绑在线路由：`POST /api/plans/:planId/leave` 供非 owner 成员退出，`POST /api/plans/:planId/members/:memberId/unlink` 供 owner/admin 解绑非 owner 成员的账号链接；owner 不能直接退出或被解绑，未绑定计划保留现有在线协作行为；已绑定计划不允许绕过命令层直接改成员、账单或计划字段。
- 账号成员退出或移除时，只有账单完整（`complete=true`）、逐笔对平（`balanced=true`）且成员净额为零，才无需额外确认。否则未确认时返回 `409 MEMBER_UNSETTLED_BALANCE`。有冲突隔离账单或金额未对平时，错误详情返回两个状态及 `reason`（`settlement_incomplete` 或 `settlement_unbalanced`），不提供应收应付金额。退出请求体或移除查询参数传 `confirm=true` 可继续，账目保留，审计记录确认原因；确认不代表已结清。读取失败时客户端应先重试，不能当作零余额。
- 共享/已绑定计划生命周期：普通删除（回收站）由 owner 通过 `plan.delete` 命令执行，立即撤销该计划全部未撤销公开分享链接（含冻结分享）并写 `plan.lifecycle.delete` 与 `plan.command.apply` 审计；同步绑定、账号成员与本地共享副本保持不变，保持绑定与同步能力。恢复由 owner 通过 `plan.restore` 命令执行并写 `plan.lifecycle.restore` 审计，已撤销分享链接不会自动重新生效。在线 owner 可通过 `POST /api/plans/:planId/purge`（`confirm_plan_id` 必须等于计划 ID，需 `plan:delete`）或已绑定计划的 `POST /api/plans/:planId/sync-commands/purge` 二次确认彻底删除；彻底删除前先经 `collectPlanPurgeReferences` 预检，存在未撤销冻结分享、未采纳草稿基线引用或已采纳草稿版本引用时返回 `409 CONFLICT`（`reason=purge_references_unresolved` 及阻塞计数）并写 `plan.purge`（`result=failed`）审计，不删除任何数据；解除引用后未绑定计划单事务删除全部投影与依赖行并写 `plan.purge`（`reason=owner_purge`），已绑定计划走库级清除（见 §10.1）。
- 协作与公开分享同同步解耦：账号邀请/接受、角色变更、移除与公开分享链接创建/撤销可通过在线显式操作或命令层执行，分别写 `plan.member.*`、`plan.share_link.create` / `plan.share_link.revoke` 审计（不记录令牌或密码）；绑定前签发的邀请不因绑定作废，绑定后仍可接受并走 `member.accept` 命令层。已绑定/共享计划新增成员或分享链接后保持绑定与同步能力，邀请、成员关系与公开分享都不阻止入库，也不会改变同步归属。

### 13.2 客户端本地副本

- 本地共享副本表：`sync_shared_copies` 每计划一行副本元数据、账号归属与基线合并状态（`plan_id`、`account_id`、`library_id`、`epoch`、`library_seq` 游标、`member_id`、`role`、`replica_id`、基线 `state_json`），`sync_shared_outbox` 共享发件箱，`sync_shared_applied_ops` 已应用操作，`sync_shared_conflicts` 冲突投影；业务数据仍物化到现有本地业务表（`plans`、`plan_members`、`itinerary_versions`、`expenses`、`attachments` 等）。操作者绑定按共享副本提供账号成员映射（即使自有库未绑定），按角色解析能力。
- 服务端共享端点响应：`GET /api/sync/v1/shared/plans` 返回 `{ plans: [{ plan_id, library_id, epoch, library_seq, role, member_id, account_links }] }`，仅含当前账号作为协作成员参与、尚未彻底删除的已绑定计划（计划所有者不出现在此列表）；`GET /api/sync/v1/shared/plans/:planId/snapshot` 返回 `{ plan_id, library_id, epoch, library_seq, state_hash, snapshot, account_links }`，其中 `snapshot` 为计划作用域快照 `exportPlanSnapshot(state, planId)`：仅含目标计划候选与目标计划因果来源点 `knowledge`、目标计划 `maxLamport`、`scopePlanId: planId` 与 `purgedPlanIds: []`，不包含其他计划的候选/ID/来源点、库级 `knowledge`/`maxLamport`/`purgedPlanIds` 或 `planHistory`，`state_hash` 为对 `snapshot` 按 `hashCanonicalValue` 计算的内容摘要；`account_links` 为该计划有效成员到账号 ID 的映射（`member_id -> user_id | null`，未绑定账号的成员为 `null`），供离线副本还原匿名/账号身份。`GET /api/sync/v1/shared/plans/:planId/ops` 仍按原始操作信封返回 `op`（不重算 `payloadHash`）；由整库作者生成的 `causalContext` 可能含其他计划来源点，属已知后续审计项，本次不改操作信封/哈希契约。
- 同步流程：设备凭证调用 `/shared/plans` 发现账号可同步计划；新计划、库/epoch 变化或本地共享副本基线缺少/不匹配 `scopePlanId` 时拉取单计划快照重建基线并物化（保留未被快照覆盖的待发操作），已有计划按 `since` 增量拉取并应用操作、推进游标、重算冲突；计划作用域状态忽略快照范围外的其他计划因果来源点，不因外计划来源点阻塞推送或增量落地；副本被移出发现列表、账号归属不同或收到权限错误（`shared_plan_not_member` 等）时清理该计划本地业务数据、共享同步表、发件箱与附件引用并回收无引用 blob。pass 结果区分 `removedPlans` 原因（`membership_removed` 成员移除/解绑、`plan_unavailable` 计划不可用、`account_changed` 账号切换）并记录 `roleChanges`（成员角色变化）；`SyncPort.syncNow` 将其转为 `notices` 并在 `data-changed` 事件携带 `removedPlanIds`，同步面板展示清理与角色变更提示，提示超出新角色的离线修改会在推送时被隔离。
- 离线修改：`syncedWorkspaceStore` 对共享计划写入路由到对应共享副本，基于基线 + 待发覆盖层生成差异操作写入共享发件箱，并物化本地投影、维护冲突。联网后按计划批量推送，`rejected_retryable` 保留重试，`rejected_permanent` 隔离到 `quarantined` 并对其因果依赖传递隔离；拉取确认已接收操作后从发件箱消解，冲突经同一冲突解决入口生成解决操作。`SyncPort` 读模型、状态、`syncNow` 与 `resolveConflict` 聚合自有绑定与共享副本；`listConflicts`/`resolveConflict` 对共享计划使用共享运行时与共享同步 pass。
- 分享与生命周期边界：公开分享链接由拥有 `itinerary:export` 的成员在线创建（创建者记录为成员 id，非 `share:manage` 角色创建的链接强制不展示同行人名单）；列出与撤销仅限自己创建的链接，`share:manage`（owner/admin）可管理全部链接；创建/撤销写 `plan.share_link.create` / `plan.share_link.revoke` 审计（`revoked=1` 的链接公开访问返回 `410 LINK_REVOKED`）；已撤销链接在计划恢复后不会自动重新生效。创建时未指定 `expires_at` 按默认天数（7 天）过期，显式传 `null` 表示永久有效。`include_budget=false` 时分享 DTO 不仅省略 `budget_items`，还剔除由预算派生或汇总的金额字段与文案（总览预算 KPI、住宿参考价、阶段预算合计、交通费用标签、门票价格说明与口碑门票字段），公开页面不渲染预算页签；用户/AI 自由文本不做关键词改写。公开分享 API 与 `/s/:token` 预渲染共用 `frozen` 版本、撤销/过期、最大访问次数与访问计数规则，令牌只存带盐 HMAC 哈希，详见 §11.1。

### 13.3 守卫、能力与统一视图

- 已绑定/共享计划：`boundPlanGuard` 放行成员账号协作（邀请创建/接受、角色变更/移除、解绑账号链接、主动退出计划）、所有权转移（服务端计划库迁移）与分享链接管理（服务端独占）；未接入命令层的计划/行程/账单/草稿采纳/票据写路由返回 `PLAN_BOUND_COMMAND_ONLY`，由 Web 命令层或移动端共享副本处理。
- `SyncPort` 读模型、状态与冲突视图聚合自有绑定和共享副本；`SyncStatusView.sharedPlanIds` 暴露共享副本，移动端在线运行时在仅共享副本时也进入在线态并通过 `/api/capabilities` 动态开启协作/分享；本地计划详情对自有绑定或共享副本标记 `sync_bound`，复用同一冲突入口/解决页。
- 移动端在线扩展接入邀请、接受、角色变更、移除、解绑账号链接、主动退出、所有权转移与公开分享；账号成员写操作经统一会话调用服务端命令层（已绑定计划）或在线路由（未绑定），已绑定计划的所有权转移经在线扩展调用服务端计划库迁移接口，匿名成员与离线字段写入走共享副本发件箱；离线/未授权时按 `CapabilityProfile` 隐藏入口或给出明确不可用提示，离线状态下所有权转移/退出/解绑账号链接返回 `REMOTE_UNAVAILABLE` 提示。

### 13.4 私有草稿（仅作者可见）

草稿（AI 生成、AI 编辑、手动整理与导入预存产生的待确认行程方案）不是计划寄存器：不写操作日志、不进快照与冲突、不进版本历史，也不随计划分享给其他协作者。草稿属于「计划 × 作者账号」：

- 可见范围：只有作者本人及同一账号的其他设备可见；其他协作者（含 owner/admin）访问草稿接口一律按不存在处理（404），不泄露存在性；共享副本、公开分享、计划导出、版本历史与团队页不包含草稿。唯一对外出口是采纳：采纳生成正式版本后其他成员才可见，其他成员看不到草稿正文与草稿 ID。服务端与备份对草稿正文明文可读（§1.3）。
- 服务端存储：`drafts` 表按 `created_by` 归属账号，新增 `updated_at`、`writer_id`、`sync_seq`、`revoked_reason` 列；`private_draft_counters` 为每个账号分配单调同步序号。在线草稿路由只允许作者本人读写；成员被移除或主动退出时撤回该成员在该计划的草稿，计划彻底删除、回收站到期、库级 purge 与合规清除撤回计划下全部草稿，不阻塞 owner 操作。
- 私有草稿通道：`POST /api/sync/v1/private-drafts/push`（`{drafts}`，逐条返回 `applied`/`stale`/`rejected` 与错误码）与 `GET /api/sync/v1/private-drafts/pull?since=&limit=`（按 `sync_seq` 增量返回，含 `revoked` 墓碑）。设备凭证鉴权，沿用同步路由的限流、JSON 深度与请求体上限；不写入同步库游标与操作日志，不占用个人库配额。推送覆盖新建、内容更新与状态变更（采纳/打回/放弃/回复/坐标补全），拉取应用到本地草稿表。推送文档携带客户端所基于的本地账本服务端序号 `baseSyncSeq`（新建草稿为 0）；响应逐条返回服务端分配的 `syncSeq` 与权威 `updatedAt`（`applied` 返回新值，`stale` 返回当前值）。
- 并发收敛：同一草稿 ID 的多端并发写入不弹冲突框，按确定性 LWW 收敛：状态优先级 `revoked > adopted > discarded > pending/rejected`；同优先级按账号内单调递增的服务端 `syncSeq` 做乐观并发控制：推送仅当 `baseSyncSeq` 等于当前 `syncSeq` 时接受并分配新序号，落后或并发冲突返回 `stale` 与当前 `syncSeq`/`updatedAt`；状态优先级更高时可越过基线接受。服务端以自身时钟调用 `bumpPrivateDraftTimestamp` 推进 `updatedAt`，客户端 `updatedAt` 与 `writerId` 不参与新鲜度比较，避免依赖无界客户端时钟。采纳已产生正式版本，不会被其他设备并发放弃覆盖；服务端撤回不可被覆盖。客户端收到 `stale` 后记录已推送内容哈希与服务端序号避免重复推送，并回退游标等待拉取权威版本覆盖。推送校验作者归属、计划访问资格（owner 或 active 成员）与载荷大小，写入失败返回 `forbidden`、`plan_mismatch`、`plan_unavailable` 等拒绝结果。
- 本地归属与认领：本地 `drafts` 新增 `updated_at`、`reply`、`expires_at`、`author_account_id` 列；`author_account_id` 为空的本地草稿在账号同步时认领给当前账号并推送，其他账号的草稿不认领、不推送、不删除。同步账本 `sync_private_drafts` 记录每份草稿最后同步的内容哈希、服务端时间戳、写入者与服务端序号，客户端不本地推进 `updatedAt`；`sync_private_draft_cursor` 保存拉取游标与稳定写入者 ID；两者属于 `SYNC_TABLES`，解绑/清空/恢复时清理。退出登录暂停同步；备份不导出 `author_account_id`，恢复后归属为空。
- 过期与清理：草稿 TTL 30 天（`DRAFT_TTL_DAYS`）由各端按本地时间判定，不产生同步事件；拉取到 `revoked` 时删除本地草稿行与账本行并触发对应计划的数据变更事件。AI 任务、模型配置与密钥不属于草稿，不同步。
- 文案：草稿列表与评审页提示可见范围，在线端或当前空间已绑定且凭证有效时显示「仅自己可见 · 会同步到你的其他设备」，未绑定或凭证失效时显示「仅保存在本机」；不承诺端到端加密，草稿内容在服务端为明文存储。

## 14. 范围边界

以下能力不在当前同步实现范围内，按 [TODO.md](../TODO.md) 跟踪：

- 仍不纳入：端到端加密、本地数据库加密、在线无停机回填与双写、多应用实例与共享限流、附件断点续传与分块上传（保持 5 MiB 单请求上限）、后台常驻同步与服务端事件推送驱动的多人实时协作（前台定时与本地变更去抖自动同步已支持，退后台停止，触发时机见 §9.5），以及 PC 桌面端完整本地优先能力、iOS 真机验收/签名分发等列在 [TODO.md](../TODO.md)「暂不纳入当前方案」的事项。
