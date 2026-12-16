/**
 * 数据区 / 元信息区 JSON-in-script 转义的**回归测试**。
 * ---------------------------------------------------------------
 * 这一组防的是存储型 XSS：行程数据来自「AI 生成 / 他人导入」，是不可信输入。
 * 只要数据区里的字符串含 `</script`，HTML 解析器就会在那里结束脚本块，
 * 后续字节被当作 HTML 解析 —— 一份恶意行程足以在**别人**打开时执行任意脚本。
 *
 * 同时守住另一半：转义后**必须仍能被 `JSON.parse` 还原**。
 * 早期实现用 `<!--` → `<\!--`，而 `\!` 不是合法 JSON 转义，
 * 结果是「安全了但数据读不出来」——导出后再导入失败、行程页 Tab 与地图静默失效。
 */
import { describe, expect, it } from 'vitest';

import {
  buildDataRegionBlock,
  buildMetaRegionBlock,
  DATA_SCRIPT_ID,
  META_SCRIPT_ID,
} from '../../src/contract/markers.js';
import { safeJsonForScript } from '../../src/contract/jsonScript.js';

/** 从一段 HTML 里取出指定 id 的 JSON script 内容。 */
function extractJson(html: string, id: string): string {
  const pattern = new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`);
  const match = pattern.exec(html);
  if (!match) throw new Error(`未找到 id=${id} 的 JSON script 块`);
  return match[1] ?? '';
}

/** 会被 HTML 解析器误判的载荷。 */
const PAYLOADS = [
  '</script><img src=x onerror=alert(1)>',
  '<!-- 注释起始',
  '</SCRIPT >大小写变体',
  'a</script',
  '正常文本，无特殊字符',
  '<div>普通标签</div>',
];

describe('JSON-in-script 转义', () => {
  it('safeJsonForScript 消除 `</script` 与 `<!--`，且往返无损', () => {
    for (const payload of PAYLOADS) {
      const escaped = safeJsonForScript(JSON.stringify({ notes: payload }, null, 2));
      // 关键：脚本块结束标记与注释起始都不得原样出现
      expect(escaped.toLowerCase()).not.toContain('</script');
      expect(escaped).not.toContain('<!--');
      // 必须仍是合法 JSON，且值完全一致
      expect(JSON.parse(escaped)).toEqual({ notes: payload });
    }
  });

  it('数据区：恶意载荷不会提前闭合脚本块，且提取后能解析回原值', () => {
    for (const payload of PAYLOADS) {
      const block = buildDataRegionBlock({ trip: { notes: payload } }, { contract_version: '1.0' });
      // 整个块里只允许出现**一个** `</script>`（即我们自己写的闭合标签）
      const closings = block.toLowerCase().split('</script').length - 1;
      expect(closings, `载荷 ${payload} 造成了额外闭合`).toBe(1);

      const json = extractJson(block, DATA_SCRIPT_ID);
      expect(JSON.parse(json)).toEqual({ trip: { notes: payload } });
    }
  });

  it('元信息区：同样转义（不只是数据区）', () => {
    for (const payload of PAYLOADS) {
      const block = buildMetaRegionBlock({ title: payload });
      const closings = block.toLowerCase().split('</script').length - 1;
      expect(closings).toBe(1);
      expect(JSON.parse(extractJson(block, META_SCRIPT_ID))).toEqual({ title: payload });
    }
  });

  it('不含特殊字符时输出与原始 JSON.stringify 一致（不引入无谓差异）', () => {
    const value = { a: 1, b: ['x', 'y'], c: { d: true } };
    expect(safeJsonForScript(JSON.stringify(value, null, 2))).toBe(JSON.stringify(value, null, 2));
  });
});
