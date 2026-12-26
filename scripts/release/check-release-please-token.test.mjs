import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MISSING_TOKEN_MESSAGE, validateReleasePleaseToken } from './check-release-please-token.mjs';

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-release-please-token.mjs');

function runScript(token) {
  return spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, RELEASE_PLEASE_TOKEN: token },
  });
}

test('未配置 RELEASE_PLEASE_TOKEN 时校验失败并提示原因', () => {
  for (const value of [undefined, '', '   ']) {
    const result = validateReleasePleaseToken(value);
    assert.equal(result.ok, false);
    assert.equal(result.message, MISSING_TOKEN_MESSAGE);
    assert.match(result.message, /GITHUB_TOKEN/);
    assert.match(result.message, /RELEASE_PLEASE_TOKEN/);
  }
});

test('已配置 RELEASE_PLEASE_TOKEN 时校验通过', () => {
  const result = validateReleasePleaseToken('ghp_example-token');
  assert.equal(result.ok, true);
  assert.match(result.message, /已配置/);
});

test('命令行缺少令牌时以非零退出并输出错误，存在令牌时成功退出', () => {
  const missing = runScript('');
  assert.notEqual(missing.status, 0);
  assert.match(`${missing.stdout}${missing.stderr}`, /缺少 Repository Secret RELEASE_PLEASE_TOKEN/);

  const present = runScript('ghp_example-token');
  assert.equal(present.status, 0, present.stderr);
  assert.match(present.stdout, /RELEASE_PLEASE_TOKEN 已配置/);
});
