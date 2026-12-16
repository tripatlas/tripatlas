/**
 * 契约版本（顶层结构 TripData、模板元数据 TemplateMeta）。
 *
 * - `contract_version`：**数据契约**版本。破坏性变更 → +1，并提供迁移器。
 * - `renderer_version`：**渲染器**版本。骨架变更 → +1，需要保证旧数据仍可渲染。
 * 两者**独立演进**，模板文件同时声明二者（「模板」的角色定义 L1/L2 分层）。
 *
 * 【什么算「骨架变更」，什么不算】
 * 骨架指纹（`SkeletonManifest`）由五项构成：`anchors` / `css_hash` / `shell_hash` /
 * `runtime_hash` / 版本号。
 * - **骨架（shell / css / anchors）变了** —— 输出的结构或样式约定变了，老消费者可能解析不了
 * → 属于「骨架变更」，`renderer_version` +1。
 * - **只有运行时脚本变了** —— 仅仅是**内联的运行时脚本源码**变了（例如金额引擎加了一道安全整数护栏）。
 * 输出的**结构、样式、数据区完全不变**，老数据照样能渲染，只是字节不同。
 * → **不属于骨架变更，不 bump `renderer_version`**；这类差异由 `runtime_hash` 精确标记，
 * 指纹随之变化，两仓的基线快照需要重新生成（这是预期行为，不是回归）。
 */

/** 当前数据契约版本。 */
export const CONTRACT_VERSION = '2.0';

/** 当前渲染器版本。 */
export const RENDERER_VERSION = '1.3';

/** 本包能够直接解析的契约版本（旧版本经 `upgradeTripData` 升级后使用）。 */
export const SUPPORTED_CONTRACT_VERSIONS: readonly string[] = [CONTRACT_VERSION, '1.0'];
