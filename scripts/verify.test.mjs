import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildFastTasks,
  FAST_GATE_SCRIPTS,
  formatDuration,
  parseArgs,
  parseConcurrency,
  resolveDefaultConcurrency,
  runTaskPool,
} from './verify.mjs';

const dirs = [];

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'tripatlas-verify-'));
  dirs.push(root);
  return root;
}

function write(root, rel, text) {
  const target = join(root, rel);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, text, 'utf8');
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('verify 并行入口', () => {
  it('快速门禁先检查轻量脚本，再执行 Lint、各工作区类型检查与脚本测试', () => {
    const root = makeRepo();
    write(root, 'package.json', JSON.stringify({ workspaces: ['packages/*'] }));
    write(
      root,
      'packages/alpha/package.json',
      JSON.stringify({ name: '@tripatlas/alpha', scripts: { typecheck: 'tsc -p tsconfig.json --noEmit' } }),
    );
    write(root, 'packages/beta/package.json', JSON.stringify({ name: '@tripatlas/beta', scripts: { test: 'vitest run' } }));
    write(
      root,
      'packages/gamma/package.json',
      JSON.stringify({ name: '@tripatlas/gamma', scripts: { typecheck: 'node scripts/verify-config.mjs' } }),
    );

    const tasks = buildFastTasks(root, '/fake/npm-cli.js');
    assert.deepEqual(
      tasks.map((task) => task.name),
      [
        'check:hygiene',
        'check:architecture',
        'check:ai-catalog',
        'check:runtime',
        'lint',
        'typecheck:@tripatlas/alpha',
        'typecheck:@tripatlas/gamma',
        'test:release',
        'test:start',
        'test:gates',
      ],
    );
    assert.deepEqual(tasks.find((task) => task.name === 'typecheck:@tripatlas/alpha')?.args, [
      '/fake/npm-cli.js',
      'run',
      'typecheck',
      '--workspace=@tripatlas/alpha',
    ]);
  });

  it('根 verify 脚本指向并行入口且快速门禁脚本均存在', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.verify, 'node scripts/verify.mjs');
    for (const script of FAST_GATE_SCRIPTS) {
      assert.equal(typeof pkg.scripts[script], 'string', `缺少根脚本：${script}`);
    }
  });

  it('按并发上限执行并保持结果索引顺序', async () => {
    let active = 0;
    let maxActive = 0;
    const started = [];
    const tasks = [1, 2, 3, 4, 5];
    const { results, failed } = await runTaskPool(
      tasks,
      async (n) => {
        started.push(n);
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await delay((6 - n) * 2);
          return { ok: true, n };
        } finally {
          active -= 1;
        }
      },
      { concurrency: 2 },
    );

    assert.equal(failed, false);
    assert.equal(maxActive, 2);
    assert.deepEqual(started.sort((a, b) => a - b), tasks);
    assert.deepEqual(results.map((entry) => entry.index), [0, 1, 2, 3, 4]);
    assert.ok(results.every((entry) => entry.ok));
  });

  it('首个任务失败时不再启动后续任务，但收集已启动任务结果', async () => {
    const started = [];
    const { results, failed } = await runTaskPool(
      [1, 2, 3, 4],
      async (n) => {
        started.push(n);
        if (n === 1) {
          await delay(1);
          return { ok: false, code: 1 };
        }
        await delay(10);
        return { ok: true };
      },
      { concurrency: 2 },
    );

    assert.equal(failed, true);
    assert.deepEqual(started.sort((a, b) => a - b), [1, 2]);
    assert.deepEqual(results.map((entry) => entry.task), [1, 2]);
    assert.equal(results[0].ok, false);
    assert.equal(results[1].ok, true);

    const thrown = await runTaskPool(
      [1],
      async () => {
        throw new Error('任务异常');
      },
      { concurrency: 1 },
    );
    assert.equal(thrown.failed, true);
    assert.equal(thrown.results[0].result.error.message, '任务异常');
  });

  it('解析并发参数并限制默认并发度上限', () => {
    assert.equal(parseConcurrency('4'), 4);
    assert.equal(parseConcurrency(2), 2);
    for (const bad of ['0', '-1', '1.5', 'abc', '']) {
      assert.throws(() => parseConcurrency(bad), /并发度必须是正整数/);
    }
    assert.deepEqual(parseArgs(['--concurrency=3']), { help: false, concurrency: 3 });
    assert.deepEqual(parseArgs(['--concurrency', '2', '-h']), { help: true, concurrency: 2 });
    assert.throws(() => parseArgs(['--concurrency']), /需要正整数参数/);
    assert.throws(() => parseArgs(['--unknown']), /未知参数/);

    assert.equal(resolveDefaultConcurrency({}, 2), 2);
    assert.equal(resolveDefaultConcurrency({}, 12), 6);
    assert.equal(resolveDefaultConcurrency({ VERIFY_CONCURRENCY: '3' }, 12), 3);
    assert.throws(() => resolveDefaultConcurrency({ VERIFY_CONCURRENCY: 'invalid' }, 12), /并发度必须是正整数/);
    assert.equal(formatDuration(1234), '1.2s');
  });
});
