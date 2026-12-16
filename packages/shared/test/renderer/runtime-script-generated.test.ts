/**
 * 生成物门禁：`runtimeScript.generated.ts` 必须与 `runtimeProgram.ts` 同步。
 * ---------------------------------------------------------------
 * 运行时脚本是**构建期生成**的字符串常量（原因见 `runtimeProgram.ts` 顶部）。
 * 生成物一旦落后于源码，Web 端与导出的 HTML 会继续跑旧逻辑 ——
 * 而且**所有测试都会绿**（它们读的是那个旧字符串）。
 *
 * 所以这里把「重新生成一次再比对」做成用例：改了运行时却忘了
 * `npm run gen:runtime`，本用例立刻转红。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(process.cwd());

describe('运行时脚本生成物', () => {
  it('与 runtimeProgram.ts 一致（未过期）', () => {
    // `--check` 只比对不写入；不一致时退出码 1 并打印该跑什么命令。
    expect(() =>
      execFileSync(process.execPath, ['scripts/gen-runtime-script.mjs', '--check'], {
        cwd: ROOT,
        stdio: 'pipe',
        timeout: 60000,
      }),
    ).not.toThrow();
  }, 90000);
});
