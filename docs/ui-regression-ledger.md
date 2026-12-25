# UI 回归资产台账与防回归体系

> 目的：让 UI 问题「第一次修好、第二次不再犯、以后不再出现同类」。
> 不靠加 agent、不靠记忆，靠**分类法 + 结构收敛 + 会失败的检查**。
>
> 适用：`packages/ui`（共享 React UI，Web 与移动端共用）、渲染器注入层、视觉回归工具。
> 关联规范：`AGENTS.md`（共享 UI / 返回模型 / 模态协议 / 视觉基线要求）。

---

## 1. 八类问题分类法（A–H）

任何 UI 问题先归类，再决定「修哪里、补哪种检查」。同一类问题反复出现，说明对应防线缺失。

| 类 | 名称 | 典型症状 | 首选检查手段 |
| --- | --- | --- | --- |
| A | 布局几何 | 重叠、横向溢出、留白 / 没铺满、不吸顶、弹窗超出视口 | `tools/visual` 布局检查（`no-horizontal-overflow`、`chrome-geometry`、`visible-within-viewport`、`sticky-head-visible`）+ 截图基线 |
| B | 壳层与视口 | 底栏消失 / 跳动、软键盘误隐藏、安全区、双滚动容器 | 行为测试（focus / radio / keyboard 事件）+ `chrome-geometry` + Android `layout:smoke` |
| C | 层叠与样式作用域 | `!important` 打架、跨层覆盖渲染器、z-index 遮挡、样式泄漏 | `check:architecture` 静态门禁 + 截图基线 |
| D | 触控与密度 | 图标 / 按钮视觉过大、热区不足 44px、单行文字被挤 | `compact-toolbar` 检查 + 热区行为测试 + 真机 `layout:smoke` |
| E | 状态机与反馈 | 自动保存 / 显式保存语义、失败重试、冲突、离开确认 | 组件 / hook 行为测试（Vitest） |
| F | 导航与模态协议 | 返回键、关闭位置不一致、深链 / 返回栈、LIFO 弹层 | 行为测试（`BackOverlays` / `useBackRoute`）+ 人工 / 设备复核 |
| G | 文案与信息层级 | 按钮文案歧义、披露缺失 / 重复、aria 说明 | 组件测试断言文案 + 评审 |
| H | 渲染一致性 | 换数据重挂后状态丢失、注入元素与渲染器不同步 | 渲染 / 行为测试 |

**归类示例**：「记一笔按钮与编辑按钮重叠」= A（几何）+ C（两套绝对定位）；「切换页签底栏消失」= B（键盘态误判）+ E；「返回按钮有的有圈有的没有」= F + C。

---

## 2. 四层防线（从便宜到贵）

### 第一层：设计契约与唯一 owner

同一件事只允许有一个实现 / 一个槽位 / 一种写法：

- **卡片行内操作** → 唯一容器 `.ta-row-actions`（`lib/rowActions.ts` 的 `ensureRowActions` / `trimRowActions`）。编辑按钮、坐标按钮、记一笔按钮都必须进槽；卡片右留白统一由 `:has(> .ta-row-actions > :nth-child(n))` 推导，不再各自 `position:absolute` 叠放。
- **顶部任务面板 / 弹层头部** → `.ta-sheet-head` + `.ta-sheet-head__close`（左上关闭 / 返回 + 标题 + 右侧业务动作）；底部只放任务动作，不放通用「关闭」。
- **返回按钮** → 唯一 `.ta-back-button`（无边框透明、40px 视觉 / 44px 触控、圆角 10px hover 浅底）；计划顶栏继续用 `.ta-plan-back`，视觉语言一致。
- **软键盘态** → 唯一口径 `lib/keyboard.ts`（`isTextEntry` + `isViewportShrunkByKeyboard`）；非文本 input（radio / checkbox / button…）与页签切换永不触发键盘态。
- **可视尺寸 vs 触控热区分层** → 工具条 / chip / 行内图标统一 32px 视觉；热区用透明 `::after { inset: -6px }` 或容器 `min-height: 44px` 外扩。禁止用 44px 撑大视觉，也禁止用 `!important` 互相覆盖。
- **滚动与吸顶** → 顶部 `.sidehead`（页签 / 筛选）由渲染器 `position: sticky` 负责，宿主壳不得覆盖为 `static`；底栏是工作区壳的常驻 chrome，只在真实软键盘弹出时临时隐藏；模态底部抽屉打开时由遮罩 + `inert` 接管。
- **保存语义** → 行程编辑为显式保存（本地工作副本 → 用户点「保存」才落库）；草稿工作台保持自己的自动暂存，两者互不套用。离开 / 切分区 / 取消编辑必须走确认。
- **主色 / 圆角 / 间距 / 安全区** 只用语义 token（`--card`、`--line`、`--accent`、`--surface-2`、`--radius-*`、`env(safe-area-inset-*)`）；`check:architecture` 禁止硬编码颜色。

### 第二层：静态门禁（`npm run check:architecture`）

`scripts/check-architecture.mjs` 在原有边界约束之外，新增 4 条与历史回归一一对应的规则（均由 `scripts/check-gates.test.mjs` 的坏样例验证会失败）：

| 规则 | 拦截内容 | 对应历史问题 |
| --- | --- | --- |
| A 吸顶 | 任何把 `.sidehead` 写成 `position: static` 的规则 | 顶部页签 / 筛选不再吸顶 |
| D 触控 | 对 `#trip-actions` / `.ta-editbar` / `.chips button` / `.ta-trip-*` 用 `!important` 改宽高或内边距 | 44px 规则与紧凑规则互相打架、图标忽大忽小 |
| B 键盘 | 读写 `keyboardOpen` 的文件必须使用 `lib/keyboard.ts` 的判定 | 切「每日行程 / 预算」页签导致底栏消失 |
| C 操作槽 | 出现 `ta-rec__node-act` / `ti-edit-row-edit` 的文件必须调用 `ensureRowActions` | 记一笔与编辑按钮重叠、反复返工 |

规则的原则：**只拦会复发的写法，不拦具体页面**；新增规则必须同时给出坏样例测试。

### 第三层：浏览器通用检查与视觉基线（`tools/visual`）

固定 Docker 镜像 + 确定性 fixture（`npm run visual:docker:test` / `visual:docker:update`，阈值 0；不得用其他浏览器生成基线）。每个场景除截图比对外，运行以下**与截图无关的布局检查**：

- 默认：`no-horizontal-overflow`（页面根不得横向溢出）；
- `chrome-geometry`：工作区 / 专注壳的顶栏、底栏、内容区几何与安全区；
- `visible-within-viewport`：打开的弹层 / 底部抽屉 / 面板必须完整位于视口内；
- `sticky-head-visible`（本次新增，`itinerary` / `expenses`）：把内容滚动 240px 后 `.sidehead` 仍贴近滚动容器顶部；
- `compact-toolbar`（本次新增，`itinerary` 移动端）：头部工具条与筛选 chip 的**视觉**高度必须在 28–36px；
- 视口：`desktop` 1440×900、`mobile` 411×923、`mobile-360` 360×800；新增路由 / 交互状态必须同时登记到 `tools/visual/run.mjs` 的 `PAGES`（含 fixtures 与检查项），否则视为未覆盖。

### 第四层：真机 / 模拟器冒烟（`layout:smoke`，不进 `verify`）

- `apps/mobile`：`npm run layout:smoke -w @tripatlas/mobile`（Android 模拟器 + CDP）：竖 / 横屏安全区、无横向溢出、触控目标 ≥ 44px、键盘弹出时输入框在 `visualViewport` 内、无地图凭证降级示意。
- 仍需设备 / 人工复核：系统返回键与 LIFO 弹层、拖拽排序、软键盘收起、系统字号放大、手势与滚动惯性、截图之外的「审美走查」。

---

## 3. 回归资产台账（由历史问题回填，新增问题继续追加）

| # | 问题 | 类 | 根因 | 结构修复 | 守卫资产 |
| --- | --- | --- | --- | --- | --- |
| 1 | 分享按钮「含预算」文案冗长 | G | 预算范围披露塞进按钮文案 | 按钮回归「复制分享链接」；范围披露留在菜单 / 团队页 / aria 说明 | `workspaceCore.test.ts`、`share-freeze.test.tsx` |
| 2 | 右上角三个点样式粗糙 | C | `.ta-plan-more-trigger` / `.ta-plan-more-menu` 无专属样式 | 补图标按钮 hover / 展开态浅底与菜单项分组间距 | 样式基线（跟进补 menu 场景） |
| 3 | 编辑态「记一笔」与编辑按钮重叠 | A+C | 两套绝对定位各自为政 | 定稿（第二轮）：记一笔回到节点行 `noderow` 最后一列（圆形 ＋）；编辑 / 定位仍走卡片内 `.ta-row-actions` 唯一槽，卡片右留白按槽内子项数推导 | `record-overlay.test.tsx`、`inline-edit-structure` |
| 4 | 顶部页签 / 筛选不吸顶 | A | 壳层用 `position: static` 覆盖渲染器 `sticky` | 删除覆盖，恢复 `.sidehead` 吸顶 | 静态门禁 A、`sticky-head-visible` |
| 5 | 切「每日行程 / 预算」底栏消失 | B+E | 任意 `INPUT`（含页签 radio）聚焦即置键盘态 | `lib/keyboard.ts` 只认真实文本输入 + 视口真实收缩；静态门禁 B | 静态门禁 B + 既有行程/底栏测试 |
| 6 | 编辑文字时底栏消失 | B | 同上 + 底部抽屉天然覆盖底栏 | 键盘态唯一口径；模态抽屉打开时底栏 `inert` 由遮罩接管 | 静态门禁 B + `chrome-geometry` |
| 7 | 编辑完自动保存 | E | 350ms 防抖自动快照 + 卸载 / 切版本自动 flush | 显式保存：本地工作副本、取消 / 保存、离开三选一确认；不自动重试 | `inline-edit-*.test.tsx`（text / merge / retry / rollback / undo / mobile / explicit-save）、`auto-sync.test.tsx` |
| 8 | 记一笔按钮过大、单行文字重叠 | D+A | 移动端 44px 覆盖 + 留白不一致 | 32px 紧凑视觉 + 透明热区；统一槽与留白 | `compact-toolbar`、`record-overlay.test.tsx` |
| 9 | 顶部选项 / 图标变大 | D+C | 多套 44px `!important` 规则打架 | 合并为 32px 视觉 + 透明热区，删除重复覆盖 | 静态门禁 D、`compact-toolbar` |
| 10 | 记一笔弹窗粗糙 | A+C+G | 全屏 Dialog 无头部 / 底部动作散落 | 全屏任务弹层：左上关闭 + 标题、分组表单、金额突出、固定底部操作条、安全区 | `expense-form-date.test.tsx`、`expenses-create` 视觉场景 |
| 11 | 团队页移动端排版错乱 | A | 内联 grid + 长 URL 撑宽 + 按钮行错位 | 分享链接行改 grid 卡片（URL 独立可换行块）、成员行改角色 + 移除同一行右对齐、`min-width: 0` | `team-*`、`share-links-team` 行为测试 + `team` / `team-share` 三视口视觉基线 |
| 12 | 计划资料效果差 | A+F+E | 专注子页 + 表单分散动作 | 桌面居中弹窗 / 移动全屏 sheet，共享 `.ta-sheet-head`，动作收进底部，深链保留 | `sync-conflicts`、`app-e2e`、`OnlineProfileDate` |
| 13 | AI 改右上关闭 vs 存档底部关闭 | F+G | 两套弹层头部 / 关闭位置 | 统一左上关闭；存档底部「关闭」移除，主操作保留在头部 | `ai-drawer.test.tsx`、`version-restore.test.tsx` |
| 14 | 存档页四周没铺满 | A+C | 全屏纸面被圆角 / 滚动槽 / 状态视图宽度污染 | 全屏纸面 `border-radius: 0`、flush 内容 100% 宽、状态视图通栏 | 截图基线（跟进补 archives 场景核对） |
| 15 | 地点拖动异常 | H+B | 拖拽捕获在会被重建的源节点、重装饰打断拖拽 | 捕获改挂宿主 root、拖拽期间挂起重装饰、结束后补装饰 | `inline-edit-pointer-drag`、`inline-edit-mobile`；真机待复核 |
| 17 | 返回按钮有的有圈有的没有 | C+F | `.ta-back-button` 描边圆 vs `.ta-plan-back` 透明无边框 | 统一无边框透明返回按钮 + 44px 触控 | 样式基线 + 人工走查 |
| 18 | 同类问题反复出现 | 流程 | 规范未机械化、验证闭环缺口 | 本文件 + 静态门禁 + 浏览器检查 | `check-gates.test.mjs`、`visual:docker:test` |

> 历史反复类问题的证据（git 记录）：手机排版 / 布局多次修补（`7bcc723`、`09aaaf6`）、编辑工具条反复移位（`9002f8c`）、记一笔入口多次统一（`fe95e8e`）、吸顶页签多次修（`96ad4ad`、`152f668`）——共同点是**局部补丁未回到 owner 层收敛、且缺对应检查**。

---

## 4. 工作流程（每次 UI 改动照做）

1. **归类**：在 A–H 中标注问题类别；查台账确认是否出现过同类。
2. **先写会失败的检查（红）**：按类别选最便宜且能复现的那一层——行为测试（testid / 事件）、静态门禁坏样例、`tools/visual` 检查 / 新场景、或真机冒烟步骤。修复前先看它失败。
   - 纯文案类可只补文案断言；纯视觉调整可只补基线，但必须先确认没有同类结构问题。
3. **结构收敛（绿）**：优先改 owner（槽位 / 头部 / 键盘口径 / token / 渲染器能力），不在页面里加补丁；同入口第二次出问题必须做结构收敛并删除旧实现。
4. **验证**：
   - 相关 Vitest（`apps/web`、`packages/ui`、`apps/mobile`）与 `tsc`；
   - `npm run check:architecture`、`npm run test:gates`；
   - 影响共享 UI 时跑 `npm run visual:docker:test`（先 `visual:docker:update` 生成 / 审阅基线，逐张看实际图与 diff 再提交）；
   - 涉及设备行为（键盘 / 返回键 / 安全区 / 拖拽）补 `layout:smoke` 或人工记录未验证项。
5. **回填台账**：在 `§3` 追加一行（现象 / 类 / 根因 / 结构修复 / 守卫资产），并在提交说明列出受影响的页面 + 检查结果。

### 影响面提示（改动前先看）

- 改 `styles/global.css` 末尾的「UI 回归修复」段、`tools/visual/src/fixtureData.ts`、`packages/core/src/renderer/*` 或共享 MUI 覆写：需要**全量**视觉回归 + 三个视口。
- 改 `PlanDetailPage` 壳层（顶栏 / 底栏 / 键盘 / 离开守卫）：补底栏常驻、键盘态、离开确认相关行为测试。
- 改 `inlineEdit.ts` / `RecordOverlay.tsx` / `rowActions.ts`：必须跑 `inline-edit-*`、`record-overlay`，并检查 `ta-row-actions` 槽位。
- 改弹层（Dialog / Drawer / 底部抽屉）：统一用 `.ta-sheet-head` 头部规范，并登记到 `tools/visual`。
- 新增路由 / 视图状态：同时登记 `tools/visual/run.mjs` 的 `PAGES`，否则视为未覆盖。

---

## 5. 节奏与度量

- **P0（已落地）**：本次 18 项对应的结构修复 + 4 条静态门禁 + 2 条浏览器布局检查 + 本台账。
- **P1（下个迭代）**：`tools/visual` 补齐 `team`、`profile` 弹窗（已存在 `profile` 场景需更新基线）、`archives` 关闭位置、编辑态（取消 / 保存工具条）、记一笔弹窗的基线；把 `layout:smoke` 纳入发布前必跑。
- **P2（月度）**：新增路由 / 状态自动与 `PAGES` 对账提醒（未登记即失败）；页面级拖拽 / 长按的 Playwright 交互用例；`visual` 检查扩展到 `min-hit-area`（`elementFromPoint` 真热区）与 320px / 横屏视口。
- **P3（季度）**：回看 A–H 八类中哪些类别近 3 个月零新增检查、哪些仍靠人工；评审后升级为门禁或从清单删除。

**度量指标**

1. 新增历史 UI 修复带「修复前会失败」的检查的比例（目标 100%）。
2. 同类（A–H）问题重复率（季度环比下降）。
3. 新增路由 / 交互状态被视觉 / 行为巡检覆盖的比例。
4. `check:architecture` 拦截到的回归尝试次数（说明门禁在起作用）。

---

## 6. 移动端交互形态判定规则（第二轮统一，问题 13）

同类场景必须落在同一形态里；新增弹层先按下面四条归类，再选组件，不要按「顺手」选 Dialog / Drawer。

| 形态 | 判定 | 现有实例 | 统一要求 |
|---|---|---|---|
| **底部抽屉**（`BackDrawer anchor="bottom"`） | 从当前页面上下文发起的快速查看 / 录入 / 轻编辑；用户关闭后应回到刚才的位置继续浏览 | 节点「记一笔」、当天「记一笔」、编辑地点、编辑交通、添加地点、添加备注、记账页「记一笔」（本轮由全屏弹窗改为底部大抽屉，最高 92dvh） | 顶部居中拖动条（`.ta-sheet-handle` 或 `::before`）；头部左上 `arrow-left` 返回 + 标题（可选右上业务动作）；内容区独立滚动；底部操作条固定并带安全区；点遮罩 / Esc / 系统返回关闭；视觉用 `--radius-xl` 顶部圆角、`var(--card)` 背景 |
| **全屏任务页（Focus / Full-screen Sheet）** | 跨上下文、可深链、有独立路由的完整任务；进入后当前页面被替换 | 存档列表、AI 改、计划资料弹窗（手机满屏）、存档预览、草稿工作台、同步冲突 | 左上 `arrow-left` 返回（禁止用 `×` 与返回混用）；标题栏与内容通栏；底部主操作固定；系统返回一层层退 |
| **居中 / 常规对话框（Dialog）** | 确认、删除、恢复、短选择、短表单（1–3 个字段） | 删除计划确认、恢复存档确认、邀请成员、匿名成员表单、离开确认、模板命名 | 标题 + 内容 + 右下主次按钮；主按钮在右；`×` 只允许出现在「无返回语义」的纯确认框，且点击遮罩等价取消 |
| **桌面端** | 宽度足够时保持上下文：记账用居中 Dialog，自检用右侧详情面板 / 右抽屉 | — | 动作条与表单字段同边距对齐（不再贴弹窗边缘） |

**本轮改到的硬规则**

1. 头部左侧只允许 `arrow-left`（返回 / 收起），不再出现「有的左上角是 ×、有的是 ←」；存档面板底部「关闭」删除，统一用左上返回。
2. 底部抽屉的遮罩必须可点关闭：自定义 portal 遮罩若会被 `useCustomModal` 标 `inert`，给它 `data-ta-modal-root="true"`。
3. 底部抽屉视觉统一：拖动条 + `--radius-xl` 圆角 + 16px 横向内边距 + 安全区底部留白（编辑地点、添加地点、节点记一笔、记账记一笔共用同一套 token）。
4. 节点行操作只允许一个位置：记一笔 = 节点行（`noderow`）最后一列（正文 / 卡片右侧的圆形 ＋）；编辑 / 定位 = 卡片内 `.ta-row-actions` 唯一槽。两者分列，不再出现「有的在卡片里、有的在卡片外」。
5. 页脚当天动作（当天 / 添加地点 / 添加备注）统一为同尺寸胶囊按钮，禁止再写内联样式覆盖。
6. 添加地点时，未定 / 晚上落在当晚最后一家住宿之前，上午 / 下午留在所属时段末尾，且**不自动生成交通**；相邻地点缺交通时编辑态出现「＋交通」胶囊（底部抽屉添加），添加后的提示条带「加交通」快捷动作（`orderedRealSteps` + `opsForAddPlaceToDay`）。
7. 拖拽 / 重排必须按**展示顺序**（时段 → 步骤顺序）计算，并在重排前固定隐式时段（`pinImplicitSlots`）；禁止直接拿 `day.steps` 下标当展示顺序。
8. 切 tab / 切页不做整面板滑入 / 淡入动画；导航 chrome（顶栏、底栏、页签）使用不透明背景，禁止大面积 `backdrop-filter`。

## 7. 待确认 / 待验证

- **已确认（第二轮）**：添加地点落点策略以上述硬规则 6 为准；记一笔里的「按行程」保持原样不加解释文案；交通方式在详情面板用下拉修改，卡片标签循环仍走旧语义。
- **待真机验证**：Android 真机 / 模拟器上的底部抽屉遮罩点击、软键盘、拖拽、覆盖层推入动画、切 tab 保活内存（`layout:smoke` 不跑在 `verify` 里）。
- **视觉基线**：`team` / `team-share` 已补三视口基线；本轮已更新 `itinerary`、`itinerary-record`、`team`、`team-share`、`expenses-create`、`archives` 及全量回归（见提交说明）。

---

## 8. 页面切换与加载规范（第二轮统一，问题 9）

| 场景 | 做法 | 约束 |
|---|---|---|
| 工作区内切换 tab | 四个分区静态导入（不再 lazy + 整页 loading）；首次访问挂载，之后 `hidden` + `inert` 保活；内容 170ms 交叉淡入，chrome 静止；按 tab 记忆并恢复滚动位置 | 隐藏面板内内容不可聚焦、不可被读屏读到；切回激活时 `useActiveRefresh` 重新校验数据；写操作后由各页自身刷新/失效，不建全局缓存层；`prefers-reduced-motion` 下无动画 |
| 进入计划 | 卡片 hover / touch / focus 预取工作区 chunk；懒加载期间显示与工作区壳同形的骨架（顶栏占位 + 内容骨架），不再整页 spinner | 预取失败不阻断真实导航 |
| 存档预览 / 草稿工作台 | 作为 `/plans/:planId` 布局路由的子路由（`element: null`），工作区保持挂载，`PlanDetailPage` 渲染 `position: fixed` 全屏覆盖层；移动端右侧推入 300ms，桌面 180ms 淡入；关闭即时露出已有工作区 | URL 仍是唯一事实源，深链直开同样渲染覆盖层 + 返回按原 fallback；覆盖期间底层 header/main/nav 设 `inert`、焦点移入覆盖层；工作区 `useBackRoute` 让位给覆盖页自身的返回解析器；关闭后静默回填（`shell.reload(true)` + 重载草稿数），不出现加载态 |
| 明确不做 | 不引入状态库/请求库、全局缓存层、方向滑入/FLIP/共享元素转场；不改 URL 结构与返回语义 | |
