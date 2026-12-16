/**
 * 把 JSON 文本安全地放进 `<script>` 块。
 *
 * 【为什么必须转义】`<script type="application/json">` 的内容**仍然受 HTML
 * 解析器管辖**：内容里只要出现 `</script`，解析器就在那里结束脚本块，
 * 后面的字节会被当作 HTML 解析。于是行程里任何一个字符串字段（备注、地点名、
 * 口碑正文……）只要含 `</script><img src=x onerror=…>`，就能在**别人**打开
 * 这份行程时执行任意脚本 —— 这是存储型 XSS，而本产品的行程数据恰恰来自
 * 「AI 生成 / 他人导入」，是不可信输入。
 *
 * 【为什么统一转义 `<` 而不是只转 `</` 与 `<!--`】
 * 只替换那两个字面量需要拼出 `<\/`（JSON 合法，`\/` 等价于 `/`）和
 * `<\!--` —— 而 **`\!` 不是合法 JSON 转义**，`JSON.parse` 会直接抛
 * `Bad escaped character`。一旦某条备注里出现 `<!--`，整个数据区就解析不了，
 * 表现为「导出后再导入失败 / 行程页 Tab 与地图静默失效」，比 XSS 更难排查。
 *
 * 把 `<` 整体转成 `\u003c` 则一劳永逸：`\u003c` 是合法 JSON 转义、往返无损，
 * 且 `<` 一消失，`</script` 与 `<!--` 都不可能出现。
 *
 * 【放在 contract 层而不是 renderer 层】数据区（contract）与地图块（renderer）
 * 都要用它；renderer 已经依赖 contract，反向依赖会成环。renderer 侧保留同名
 * 再导出，公开 API 不变。
 */

/**
 * 把 JSON 文本安全地放进 `<script>` 块。
 *
 * @param json `JSON.stringify` 的产物
 * @returns 可安全内联、且仍能被 `JSON.parse` 还原的 JSON 文本
 */
export function safeJsonForScript(json: string): string {
  return json.replace(/</g, '\\u003c');
}
