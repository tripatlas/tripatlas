# @tripatlas/shared

tripatlas 的**统一数据契约 + 核心算法引擎 + 同源渲染器**（唯一真源）。

## 公开 API 面

| 子路径 | 内容 |
|---|---|
| `@tripatlas/shared` | 全部导出（推荐入口） |
| `@tripatlas/shared/types` | 行程域 / 记账域类型（两个**分离**的数据域） |
| `@tripatlas/shared/constants` | 枚举常量与合法性判定 |
| `@tripatlas/shared/contract` | 契约版本、数据区标记语法、骨架指纹、TemplateMeta |
| `@tripatlas/shared/styles` | 样式令牌（受保护配色契约 + L3 运行时覆盖） |
| `@tripatlas/shared/money` | 金额引擎 |
| `@tripatlas/shared/split` | 分摊与结算 |
| `@tripatlas/shared/phase` | 住宿基地 / 阶段推导 / 账单阶段归属 |
| `@tripatlas/shared/budget` | 预算估算汇总 |
| `@tripatlas/shared/renderer` | 同源渲染器（`renderer_version = 1.3`） |
| `@tripatlas/shared/live` | 行程执行投影：`planDayNodes` / `buildLiveNodes` / 时段字典（渲染器与宿主「记一笔」共用唯一排序/归属实现） |
| `@tripatlas/shared/parser` | 导入解析器 |
| `@tripatlas/shared/export` | 契约包 HTML 导出 |
| `@tripatlas/shared/ai` | 平台内 AI：协议枚举、提示词构造、模型输出校验（`parseGenerationOutput`） |
| `@tripatlas/shared/migrate` | 旧格式迁移 |

## 三条硬约束

1. **零运行时平台依赖**：不加载任何 CDN / 地图 SDK，不在顶层触碰 `window` / `document`。
2. **地图与行程数据解耦**：渲染器只输出「容器占位 + 序列化数据 + 样式」，地图由前端 `MapView` / 导出页交互地图接管；导出 HTML 地图用户可见文案只有「地图 · N 个地点」。
3. **同源渲染**：App 内渲染与导出 HTML 使用**同一份**渲染实现（`renderTripHtml` / `renderTripFragment`）；运行时脚本以宿主根元素为界（`window.__tripRendererBoot(root, {state, actuals})`），同页多实例互不干扰；费用明细按节点时间/账单日期排序（`hidden-unspent` 开关只筛明细），逐笔账单由 Web 宿主注入 `CostActuals` 并内嵌进预算明细（未关联进「当天其他记账」，日期不命中行程进「其他日期记账」），导出/分享不注入、不出现实际账单内容（数据契约 v2 起预算项带稳定 `id` 与可选 `node_key`，类别统一为 `CostCategory`，含「城际交通」；账单有效归属统一由 `live.resolveExpenseAttribution()` 解析，类别联动的预算明细由 `costResolvedEntries()` / `costFilteredActualEntries()` 统一口径）。

## 平台内 AI 契约（`@tripatlas/shared/ai`）

- `AI_PROTOCOLS`：`openai_chat` / `anthropic_messages` / `gemini_generate`；`AI_GENERATION_LIMITS` 给出天数（30）、地点 / 交通 / 预算 / 餐食数量、补充要求（2000 字）与输出体积（60 万字符）上限，服务端与界面共用。
- `buildPlatformGenerationPrompt`：只接收计划资料快照与补充要求，要求模型输出 `{"trip":{...TripData...}}` 数据块，不要求生成 HTML/CSS。
- `parseGenerationOutput`：允许纯 JSON、代码围栏与前后说明；校验天数与 `day_no` 连续、每日三段安排非空、枚举 / 预算整数 / 口碑三值；契约外顶层字段丢弃并记提示；**坐标必须显式带 `crs`（`gcj02` / `wgs84`），缺失或非法则移除坐标并记提示**；最后复用导入解析器的 `parseImport` 做结构与交叉引用校验，阻断级问题拒绝生成。输出仍是 `TripData`，后续净化与同源渲染由现有路径完成。
- `@tripatlas/shared/contract` 另提供 `createEmptyTrip`，模板导出与首版草稿的空行程基线共用这一份构造。

## 开发

```bash
npm run typecheck   # 类型检查
npm test            # Vitest（test/<module>/*.test.ts）
npm run build       # tsc → dist（ESM + .d.ts）
node scripts/extract-fixture.mjs   # 重新生成参考样例 fixture
```
