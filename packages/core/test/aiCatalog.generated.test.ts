/**
 * 生成物门禁：`aiCatalog.generated.ts` 必须与已提交的 models.dev 快照同步。
 * 修改生成脚本或更新快照后需运行 `npm run gen:ai-catalog`，否则本用例转红。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(process.cwd());

describe('AI 模型目录生成物', () => {
  it('与快照及生成脚本一致（未过期）', () => {
    expect(() =>
      execFileSync(process.execPath, ['scripts/gen-ai-catalog.mjs', '--check'], {
        cwd: ROOT,
        stdio: 'pipe',
        timeout: 60000,
      }),
    ).not.toThrow();
  }, 90000);
});
