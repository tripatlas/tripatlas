# TripAtlas Web

旅行计划 + 行程可视化 + 团队记账应用的 **Web 前端**。

配套 platform 仓的两块：

- **服务端**（`apps/server`）—— 认证、计划 / 账单 / 成员 / 分享的数据接口；
- **共享包**（`packages/shared`）—— 数据契约、金额与分摊引擎、同源渲染器、导入解析器。

本仓只负责浏览器侧：页面、交互、把服务端数据渲染成界面。**数据一律读写服务端数据库**
（经 REST），浏览器不做本地业务数据缓存、不做离线队列。

---

## 技术栈

| 层面 | 选型 |
|---|---|
| 构建 | Vite 5 |
| 框架 | React 18 + TypeScript 5（`strict` + `noUncheckedIndexedAccess`） |
| 组件库 | MUI 5（Emotion） |
| 原子化样式 | Tailwind 3（**关闭 preflight**，见下方「样式」） |
| 数据来源 | 服务端 REST（`VITE_API_BASE_URL`，留空即同源 `window.location.origin`） |
| 会话存储 | `localStorage`（仅存登录令牌与用户，不含业务数据）。另有设备本地行程 UI 状态（`tripatlas.live.<planId>`：定位 / 出行方式 / 跳过 / 其他说明），同样不含业务数据 |
| 路由 | React Router 6 |
| 测试 | Vitest 2 + Testing Library + jsdom |

样式说明：Tailwind 的 `preflight` 被显式关闭，渲染器自带一份固定的 CSS，若启用第三方 reset 会让应用内渲染与导出文件产生视觉差异。

---

## 目录结构

```
apps/web/
├── src/
│   ├── main.tsx            入口：注入全局令牌样式 → 挂载 React
│   ├── App.tsx             ThemeProvider → SessionProvider → AppRouter
│   ├── router.tsx          路由表 + RequireAuth / RequireSuperAdmin 守卫
│   ├── theme.ts            MUI 主题（色值全部取自共享包的 BASE_TOKENS）
│   ├── styles/
│   │   └── global.css      全局样式（无 CSS reset，颜色一律走 CSS 变量）
│   ├── pages/              页面组件
│   │   ├── LoginPage.tsx           登录
│   │   ├── PlanListPage.tsx        计划列表
│   │   ├── PlanFormPage.tsx        计划创建向导（3 步）
│   │   ├── PlanDetailPage.tsx      计划详情外壳（页级 Tab：行程 / 记账 / 团队 + 版本切换 + 导出 + 「和 AI 改」）
│   │   ├── ItineraryTab.tsx        行程 Tab（同源渲染 + 节点「记一笔」叠加层 + 行程子 Tab 内联编辑入口）
│   │   ├── ExpenseTab.tsx          记账 Tab
│   │   ├── TeamTab.tsx             团队 Tab（成员 + 分享链接）
│   │   ├── TemplatePage.tsx        生成行程（默认平台内 AI 生成 + 外部模板三件套页签）
│   │   ├── AccountPage.tsx         个人管理（账号信息 + 个人 AI 配置 / 连通测试）
│   │   ├── ImportPage.tsx          导入向导（解析 → 预检 → 落地）
│   │   ├── SharePage.tsx           匿名只读分享页
│   │   ├── AdminPage.tsx           平台管理（仅超级管理员可见：计划 / 用户 / 审计 / AI 配置）
│   │   └── NotFoundPage.tsx        404
│   ├── components/         组件
│   │   ├── AppShell.tsx            顶栏 + 内容区
│   │   ├── TripSurface.tsx         同源渲染宿主（行程内容的唯一挂载点；宿主级运行时 + 筛选态回放）
│   │   ├── RecordOverlay.tsx       「记一笔」DOM 叠加层 + Portal 面板（节点 / 当天展开，自动推荐关联预算项）
│   │   ├── MapView.tsx             地图视图（在线地图 / 强制降级为自带示意图，用户文案只有地图 / 示意图）
│   │   ├── Timeline.tsx            时间轴（按天 / 按阶段）
│   │   ├── ExpenseForm.tsx         记一笔（口径提示 + 分摊预览）
│   │   ├── SettlementPanel.tsx     结算清单（净额表 + 最少转账）
│   │   ├── ImportPrecheckPanel.tsx 导入预检面板（只显示 L2 级问题）
│   │   ├── SandboxPreview.tsx      沙箱只读预览
│   │   ├── SketchMap.tsx           自带示意地图（MapView 的降级视图；与导出页同一份瓦片/投影实现）
│   │   ├── Icon.tsx                图标集
│   │   ├── EmptyState.tsx          空状态（每个空态都有主行动）
│   │   ├── AiConfigFields.tsx      AI 服务商预设 / 协议 / Base URL / 模型 / Key（个人与平台共用）
│   │   ├── PlatformAiGeneratePanel.tsx 平台内生成面板（来源选择、轮询、取消、刷新后接回任务）
│   │   ├── AdminAiSettings.tsx     平台全局 AI 配置（仅超管 Tab 内使用）
│   │   └── VersionSwitcher.tsx     行程版本切换
│   ├── hooks/              hooks
│   │   ├── useSession.tsx          会话上下文（启动校验 /api/me + 登录态）
│   │   ├── usePermissions.ts       计划级 15 条能力 + 平台级超管
│   │   ├── useItineraryEditing.ts  就地编辑缓冲（30s 窗口 / 乐观更新 / 撤销）
│   │   ├── useTripShell.ts         行程外壳状态（版本摘要 + 按需详情 / 日期筛选 / 折叠 / 聚焦）
│   │   ├── useLiveRecord.ts        「记一笔」本地 UI 态 + 账单两级归集 + createExpense/recordDay
│   │   └── useAsyncData.ts         轻量异步读取（loading / error / reload）
│   ├── api/                按领域拆分的接口模块（含统一出口）
│   │   ├── client.ts               传输层 + 认证（唯一接触 fetch 处）
│   │   ├── plans.ts                计划
│   │   ├── itinerary.ts            行程版本（摘要 / 详情分层）
│   │   ├── drafts.ts               导入草稿
│   │   ├── expenses.ts             账单 + 票据
│   │   ├── members.ts              成员
│   │   ├── share.ts                分享链接 + 公开分享数据
│   │   ├── ai.ts                   AI 取材 + 个人 / 平台 AI 配置 + 生成任务
│   │   ├── admin.ts                平台管理
│   │   └── index.ts                统一出口
│   ├── data/               服务端数据访问层
│   │   ├── repository.ts           服务端数据访问层（页面数据的唯一门面）
│   │   ├── publicDto.ts            仅保留 publicDtoToTrip（DTO 构造只在服务端）
│   │   ├── referenceTrip.ts        参考行程构造器（仅回归基线 / 测试使用）
│   │   ├── session.ts              登录 / 登出（localStorage 会话）
│   │   ├── types.ts                应用级领域类型
│   │   └── fixtures/
│   │       └── reference-sample.json   参考样例（旧格式；回归基线与测试用）
│   ├── test/               渲染基线快照（与移动端仓那份逐字节相同）
│   │   └── __snapshots__/
│   │       └── trip-render-reference.html
│   └── lib/                工具层
│       ├── tripRender.ts           同源渲染的挂载封装
│       ├── cssScope.ts             渲染器 CSS 的作用域隔离
│       ├── capabilities.ts         能力矩阵（纯函数）
│       ├── mapAdapter.ts           地图适配器注册表（mapBackendLabel 只返回「示意图 / 地图」）
│       ├── expenseActuals.ts       账单（分）→ 宿主注入的「实际记账」逐笔描述符（按行程日对齐）
│       ├── promptTemplate.ts       AI 提示词模板（含每日三段正文写全交通/景点与三餐要求）
│       ├── emptyTrip.ts            空行程骨架
│       ├── clipboard.ts / date.ts / format.ts
├── scripts/
│   └── generate-render-baseline.ts   生成渲染基线快照
└── test/                  全部用例（`vitest run`）+ `qa-web/`（独立复核）+ `support/` + setup.ts
    ├── support/fakeServer.ts        内存 REST 假服务端（拦截 fetch，wire 形状对齐服务端）
    ├── same-source-render.test.tsx   同源渲染与共享包产物一致
    ├── permissions.test.tsx          权限矩阵（纯函数 + UI 行为）
    ├── import-precheck.test.tsx      导入预检分级（L1 静默 / L2 显示）
    ├── share-isolation.test.tsx      分享数据零账单字段
    ├── map-fallback.test.tsx         地图降级路径
    ├── render-baseline.test.ts        渲染基线快照（跨端对拍）
    ├── shared-algorithm-parity.test.ts  本地算法与共享包逐位一致
    ├── id-space.test.tsx              id 空间回归（成员 id vs 平台用户 id）
    ├── app-e2e.test.tsx              在线模式端到端冒烟（假服务端跑完整应用）
    ├── server-unreachable.test.tsx   服务端不可达 → 错误页 + 重试
    ├── repository-write-error.test.ts 写失败冒泡到页面（不静默吞错）
    ├── api-client-error.test.ts      传输层错误翻译（ApiError）
    ├── register.test.tsx             登录页的注册入口
    ├── register-data.test.ts         注册数据层语义（服务端会话）
    ├── ai-web.test.tsx               个人配置 / 管理员配置 / 平台内生成 → 草稿评审 → 首版采纳
    └── setup.ts
```

---

## 安装与命令

```bash
cd apps/web
npm install          # 仅在本目录安装；不要在 monorepo 根目录跑 npm install

npm run dev          # 开发服务器 → http://localhost:5173
npm run typecheck    # tsc --noEmit，零错误
npm test             # vitest run
npm run build        # 先 typecheck 再 vite build，产出 dist/
npm run preview      # 预览 dist/
```

`predev` / `prebuild` 会先构建 `packages/shared`，确保共享包的新改动被前端吃到。

`npm test` 本身不重建共享包（只有 `dev` / `build` 有 `predev` / `prebuild` 钩子），
因此在共享包改动未重建时，前端测试会跑在旧的 `dist` 上；仓库里有一条门禁断言
`dist` 不得比 `src` 旧。另外 vitest 会缓存工作区依赖的转换结果
（`apps/web/node_modules/.vite/`），共享包重建后如需清缓存：`npm run test:clean`。

### 环境变量

复制 `.env.example` 为 `.env.local`：

| 变量 | 说明 |
|---|---|
| `VITE_API_BASE_URL` | API 基地址。**留空（推荐）**＝同源（`window.location.origin`），即「页面从哪来、接口就打到哪」—— 镜像内构建就是留空，换域名无需重建。本地开发想直连本机服务端时填 `http://localhost:8080`（需服务端 `CORS_ORIGINS` 放行 5173）。填相对路径（如 `/api-proxy`）则拼到当前 origin。**不要**在生产构建里填 `localhost:8080`（CI 有门禁拦）。 |
| `VITE_AMAP_KEY` | 高德地图 JS API 2.0 的浏览器端 key。与 `VITE_TMAP_KEY` **必须二选一**。 |
| `VITE_AMAP_SECURITY_CODE` | 高德**安全密钥**（jscode）。2021-12-02 之后申请的 key **必须**配套，否则控制台报 `INVALID_USER_SCODE`、地图出不来；留空按「明文方式」不设置。 |
| `VITE_TMAP_KEY` | 腾讯地图 JS API GL 的浏览器端 key。与 `VITE_AMAP_KEY` **必须二选一**。 |

> **本节只描述 Web 端构建期变量。**

### 地图底图怎么配

地图凭证是**构建期必填项**：`vite.config.ts` 在 dev / build 配置阶段校验，
**高德与腾讯必须二选一** —— 两者都没配会报「缺少地图凭证」，同时配置会报「只能二选一」，
都会直接让构建 / 启动失败（测试模式跳过校验，由用例 `vi.stubEnv` 注入）。

| 供应商 | 怎么配 |
|---|---|
| 高德 | 在 `.env.local` 里填 `VITE_AMAP_KEY`；2021-12-02 之后申请的 key **必须**同时填 `VITE_AMAP_SECURITY_CODE`（jscode），否则控制台报 `INVALID_USER_SCODE` 不出图。 |
| 腾讯 | 在 `.env.local` 里填 `VITE_TMAP_KEY`，脚本自动带上 `&key=...` 直连。页面被注入 `window._TMapSecurityConfig.serviceHost` 的代理环境仍兼容（此时脚本不追加 key，由代理附加）。 |

运行期 SDK 加载失败 / 5 秒超时 / 初始化异常时仍降级为**自带示意图**，不报错、不白屏。
用户可见文案只有两档：`地图` / `示意图`，失败统一显示「在线地图暂不可用，显示示意图」；
`mapBackendLabel()` 也只返回这两档（不暴露供应商 / 凭证 / 瓦片 / 坐标系统等实现细节）。

---

## 会话与启动

Web 端**没有本地数据层，也没有「本地模式」**：所有页面数据都读写服务端数据库。

- 应用启动：读 `localStorage` 里的会话令牌 → 用 `GET /api/me` 校验并刷新当前用户；
  令牌无效（`401`）→ 清会话跳登录页；
- **服务端不可达时不降级**：显示应用级错误页 + 「重试」入口（重新走一次启动校验）；
- 登录 / 注册均打到服务端；新账号一律普通用户，平台管理员只能由服务端授予；
- 登出清空本地会话。

> 平台级角色（`super_admin`）与计划内角色（owner/admin/participant）是**两套互不推导的概念**。

自动化冒烟（用内存假服务端跑完整应用：路由 + 会话 + 数据层 + 渲染器）：

```bash
npx vitest run test/app-e2e.test.tsx test/server-unreachable.test.tsx
```

### 错误处理

- **读**：页面经 `useAsyncData` 呈现 `loading / error`；失败给出「加载失败，请重试」+ 重试按钮。
- **写**：所有写操作 `await` 服务端结果，失败**冒泡**到页面提示（Snackbar / 红条），
  **不做静默吞错**：失败必须让用户看到，避免“看起来成功、其实没落库”。
- **服务端不可达**：启动阶段的错误走应用级错误页 + 重试；页面内的读取失败走各页错误态。

---

## 平台内 AI 生成

- **个人管理**（`/account`，顶栏用户名进入）：配置一套服务商 / 协议 / Base URL / 模型 / API Key，支持保存、留空沿用旧 Key 的连通测试、清除。Key 只写不读，表单不回填明文，状态行只显示末四位提示。
- **平台管理**（`/admin` →「AI 配置」）：超管维护全局协议 / 地址 / 模型 / Key、启用开关、每人每日次数与并发上限；保存 / 测试 / 清除由服务端写审计且不含 Key。
- **生成行程**（`/templates`）：默认「平台内生成」页签；另一页签「交给外部 AI」按 MCP 状态提供「MCP 直接生成」（已开启且有令牌时默认，展示连接配置、提示词预览与复制）与「HTML 模板包」（原三件套，改完手动导回）。生成面板选择计划后展示计划摘要、可用来源、今日平台剩余次数与补充要求；只有具备生成权限时可提交。提交后轮询任务，可取消；成功自动跳到草稿评审页（首版草稿走独立验收，不做对比）。
- **草稿评审**（`/plans/:planId/drafts/:draftId`）：首版草稿只展示完整行程、需确认事项与「采纳为首版」；更新草稿左侧为结构化改动清单（原值 → 新值，按天与预算等分组），右侧为同源预览（改后 / 改前切换，点击条目定位并高亮对应行程日，仅用 `TripSurface` 渲染），底部固定操作栏；版本冲突时可切换和当前版本对比；打回提供「只复制回话」与「打回并复制回话」两个明确动作。
- **外部 AI 接入**：「和 AI 改」抽屉外部页签与场景 / 修改要求共用输入，MCP 已开启时提供 MCP 直连 / 材料包渠道选择；个人管理 `/account#mcp` 定位 MCP 连接令牌卡片，平台管理 `/admin?tab=mcp` 直接打开 MCP 配置。
- **刷新恢复**：进行中的任务 id 存在 `sessionStorage`（`tripatlas.ai.job.<planId>`），重新进入面板会接回轮询或直接跳到已成功的草稿；任务进入终态即清除。
- **数据范围**：面板只读取计划资料并调用 `repository.ts` 的 AI 门面；不把账目或成员信息放进请求。所有接口错误按服务端中文消息展示（如今日次数用完、任务进行中、来源未配置）。
- 自动化流程在 `test/ai-web.test.tsx`（真实 `fetch` = `fakeServer`），覆盖个人配置不回显、管理员启用、生成 → 轮询 → 首版草稿 → 采纳落 v1，以及无可用来源时的引导。

---

## 三条实现约束

这三条是本项目最容易踩坏的地方。

### 1. 同源渲染

行程内容**必须**由共享包的 `renderTripHtml()` / `renderTripFragment()` 产出后挂载。

- 唯一挂载点是 `src/components/TripSurface.tsx`；
- `src/lib/tripRender.ts` 负责「取 body / 抽取样式块 / 执行共享包生成的运行时脚本 / 镜像折叠态」；
- `src/lib/cssScope.ts` 负责给渲染器 CSS 加作用域，避免污染 App 外壳。

**不允许另写 React 组件重画行程 HTML。** 「App 里看到的 = AI 侧预览的 = 导出的 HTML」这个承诺只靠这一条保证 —— 一旦 fork 出第二套模板，导出的文件与用户在 App 里看到的内容就会悄悄分叉。

筛选同样只有一份状态机：运行时以宿主根元素为界（`window.__tripRendererBoot(root, {state, actuals})`），
行程子 Tab 只有「日期」筛选、费用子 Tab 是「日期 × 类型」取交集；空交集不回退成全量。
宿主只镜像筛选态并在 `innerHTML` 重建后回放（`TripSurface` 的 `stateRef`），不另存第二份筛选。

「记一笔」叠加层（`useLiveRecord` + `RecordOverlay`）不重画行程内容，只在渲染器产出的
`[data-live-node]` 上注入按钮与小计，写的是与「记账」Tab 同一份 `Expense`（`node_key` 关联节点、
`budget_item_id` 关联预算项，旧账单仍按备注前缀 `[nodeKey]` 解析），本地 UI 态兼容旧键
`tripatlas.live.<planId>`。实际记账区块的数据由 `lib/expenseActuals.ts` 在宿主侧准备（逐笔、整数分），
经 `TripSurface.actuals` 注入渲染器；导出 / 分享不注入 → 产物里不出现该区块与说明。
「编辑行程」入口通过 Portal 挂到渲染器行程子 Tab 吸顶头部的 `#trip-actions` 槽位（切到费用 / 总览自动隐藏），
「和 AI 改」在 `PlanDetailPage` 页头「导入」旁。

响应式约定：全站只用 `900px` / `420px` 两档断点；页面栅格走 `.ta-grid2` / `.ta-pair` /
`.ta-grid-auto`（不写内联固定 `gridTemplateColumns`），表格统一包 `.ta-tablewrap`；
`test/responsive-structure.test.ts` 做结构机检，真溢出需在 375/390/768/1024/1440 真浏览器复核。

相关测试：`test/same-source-render.test.tsx`（断言挂载后的 DOM 与共享包产物逐字节一致）、
`test/tripitinerary-filter.test.tsx`、`test/cost-filter-consistency.test.tsx`、
`test/record-overlay.test.tsx`、`test/expense-actuals.test.ts`。

**跨端对拍基线**：`src/test/__snapshots__/trip-render-reference.html` 存着参考行程的
渲染基线快照（`renderTripHtml()` 的**原始完整 HTML 文档**）。
移动端仓库也存了一份同名同路径的快照，两份**逐字节相同**——
这把「同源」从构造性保证升级为**显式对拍**：任一端改动渲染器输出，
或改了迁移参数导致数据漂移，对拍门禁都会立刻失败。

基线由 `scripts/generate-render-baseline.ts` 产出，它**直接复用**
`src/data/referenceTrip.ts` 导出的 `buildReferenceTrip()` —— 基线与对拍用例
走的是同一条构造路径（同一份迁移参数），因此不可能漂移。重新生成：

```bash
npx vite-node scripts/generate-render-baseline.ts
```

相关测试：`test/render-baseline.test.ts`（渲染结果与基线逐字节相同 + sha256 固定）。

### 2. 地图可降级

- 构建期凭证二选一：高德经 `import.meta.env.VITE_AMAP_KEY`，腾讯经 `import.meta.env.VITE_TMAP_KEY`；缺失或同时配置都会在 `vite.config.ts` 直接失败；
- 运行期 **SDK 加载失败 / 5 秒超时 / 初始化异常**降级为「自带示意图」，不报错、不阻断浏览；
- 地图供应商**可替换**：`src/lib/mapAdapter.ts` 提供适配器接口与注册表，不绑定任何一家厂商；
- 分享页是否显示地图由链接级 `show_map` 决定（`enableMap` / `showMapArea` 跟随该开关）；AI 预览面板固定 `enableMap={false}` 用示意图。

相关测试：`test/map-fallback.test.tsx`、`test/map-tencent.test.ts`、`test/map-credentials.test.ts`。

### 3. L1 静默项不得刷屏

导入预检面板**只显示 L2 级及以上问题**：

- `selectPrecheckIssues()` 取 `severity === 'blocking'`，渲染层再过滤一次（双保险）；
- L1 级的内容缺失只给一行汇总提示（「N 处内容缺失，已用占位填充」），**不逐条罗列**。

参考数据实测基线：内容缺失处共 27 处，其中**只有 2 条**（孤儿口碑 `XREF_ORPHAN_RATING`）进 L2 预检；8 条缺少公交/班线明细的交通段属 L1，**一条都不进面板**。

相关测试：`test/import-precheck.test.tsx`。

### 附：分享数据的物理隔离

公开分享的响应**只含行程域**，顶层字段集固定为 `{plan_public, itinerary, budget_items, public_meta}`。**构造逻辑集中在服务端**（`apps/server` 的分享模块），**逐字段挑选**，绝不展开整个业务对象。账单、结算、票据、成员联系方式一律不出现；成员只给昵称。Web 端只做透传：`src/data/publicDto.ts` 仅保留 `publicDtoToTrip`，把 DTO 还原成可渲染的 `TripData`。

相关测试：`test/share-isolation.test.tsx`。

---

## 待办

未完成能力与已知限制统一登记在仓库根 [TODO.md](../../TODO.md)，本文不另留清单。
