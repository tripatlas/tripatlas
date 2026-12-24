/**
 * 根校验入口：先并行执行快速门禁，通过后再运行全部工作区测试。
 *
 * 快速门禁包含仓库卫生/架构检查、生成物比对、ESLint、各工作区类型检查与脚本测试。
 * 这些检查互不写入业务文件，可按并发池并行执行；任一失败后停止调度后续任务，
 * 并打印失败任务输出。工作区测试保持串行（由根 `test` 脚本负责），实时输出。
 *
 * 用法：npm run verify [-- --concurrency=<n>]
 * 并发度也可通过环境变量 VERIFY_CONCURRENCY 指定；默认取 min(6, 可用 CPU 数)。
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { discoverWorkspacePackages, findNpmCli } from './start/workspace.mjs';

/** 按失败反馈速度排序的根级快速静态门禁。 */
const QUICK_CHECK_SCRIPTS = Object.freeze([
  'check:hygiene',
  'check:architecture',
  'check:ai-catalog',
  'check:runtime',
]);

/** 根级脚本测试；与静态门禁、类型检查并行执行。 */
const SCRIPT_TEST_SCRIPTS = Object.freeze(['test:release', 'test:start', 'test:gates']);

/** 全部根级快速门禁脚本（工作区类型检查另行按 workspace 展开）。 */
export const FAST_GATE_SCRIPTS = Object.freeze([
  ...QUICK_CHECK_SCRIPTS,
  'lint',
  ...SCRIPT_TEST_SCRIPTS,
]);

const MAX_DEFAULT_CONCURRENCY = 6;

/**
 * 生成各工作区的 typecheck 任务；只包含声明了 `scripts.typecheck` 的工作区。
 * @param {string} repoRoot 仓库根目录
 * @param {string} npmCli npm-cli.js 路径
 */
export function buildTypecheckTasks(repoRoot, npmCli) {
  return discoverWorkspacePackages(repoRoot)
    .filter(({ dir }) => {
      try {
        const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
        return typeof pkg.scripts?.typecheck === 'string';
      } catch {
        return false;
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name }) => ({
      name: `typecheck:${name}`,
      command: process.execPath,
      args: [npmCli, 'run', 'typecheck', `--workspace=${name}`],
    }));
}

/**
 * 生成快速门禁任务列表。
 * @param {string} repoRoot 仓库根目录
 * @param {string} npmCli npm-cli.js 路径
 */
export function buildFastTasks(repoRoot, npmCli) {
  const npmTask = (name, script) => ({
    name,
    command: process.execPath,
    args: [npmCli, 'run', script],
  });
  return [
    ...QUICK_CHECK_SCRIPTS.map((script) => npmTask(script, script)),
    npmTask('lint', 'lint'),
    ...buildTypecheckTasks(repoRoot, npmCli),
    ...SCRIPT_TEST_SCRIPTS.map((script) => npmTask(script, script)),
  ];
}

/**
 * 以限定并发执行任务；失败时停止调度新任务，但会等待已启动任务结束。
 *
 * @template T, R
 * @param {T[]} tasks
 * @param {(task: T, index: number) => Promise<R>} worker
 * @param {{
 *   concurrency?: number,
 *   stopOnFailure?: boolean,
 *   onResult?: (entry: { index: number, task: T, ok: boolean, result: R }) => void,
 * }} [options]
 */
export async function runTaskPool(tasks, worker, options = {}) {
  const { concurrency = 1, stopOnFailure = true, onResult } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`并发度必须是正整数，当前为：${concurrency}`);
  }
  const entries = [];
  let nextIndex = 0;
  let failed = false;

  async function lane() {
    while (true) {
      if (stopOnFailure && failed) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= tasks.length) return;
      const task = tasks[index];
      let entry;
      try {
        const result = await worker(task, index);
        entry = { index, task, ok: result?.ok === true, result };
      } catch (error) {
        entry = { index, task, ok: false, result: { ok: false, error } };
      }
      entries.push(entry);
      if (!entry.ok) failed = true;
      onResult?.(entry);
    }
  }

  const laneCount = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: laneCount }, () => lane()));
  entries.sort((a, b) => a.index - b.index);
  return { results: entries, failed };
}

/**
 * 解析正整数并发度。
 * @param {string | number} raw
 */
export function parseConcurrency(raw) {
  const text = String(raw).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new Error(`并发度必须是正整数：${raw}`);
  }
  return Number.parseInt(text, 10);
}

/** 默认并发度：受 CPU 数与上限约束，避免低核 CI 过度争抢。 */
export function resolveDefaultConcurrency(env = process.env, parallelism = availableParallelism()) {
  if (env.VERIFY_CONCURRENCY !== undefined && env.VERIFY_CONCURRENCY !== '') {
    return parseConcurrency(env.VERIFY_CONCURRENCY);
  }
  return Math.min(MAX_DEFAULT_CONCURRENCY, Math.max(1, parallelism));
}

/** 解析命令行参数。 */
export function parseArgs(argv) {
  const options = { help: false, concurrency: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--concurrency') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--concurrency 需要正整数参数');
      options.concurrency = parseConcurrency(value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--concurrency=')) {
      options.concurrency = parseConcurrency(arg.slice('--concurrency='.length));
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return options;
}

export function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function runCapturedTask(task, { cwd, env }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let output = '';
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, output, durationMs: Date.now() - startedAt });
    };
    try {
      child = spawn(task.command, task.args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ ok: false, code: null, signal: null, error });
      return;
    }
    child.stdout?.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', (error) => finish({ ok: false, code: null, signal: null, error }));
    child.on('close', (code, signal) => finish({ ok: code === 0, code, signal }));
  });
}

function runInheritedTask(task, { cwd, env }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, durationMs: Date.now() - startedAt });
    };
    let child;
    try {
      child = spawn(task.command, task.args, { cwd, env, stdio: 'inherit' });
    } catch (error) {
      finish({ ok: false, code: null, signal: null, error });
      return;
    }
    child.on('error', (error) => finish({ ok: false, code: null, signal: null, error }));
    child.on('close', (code, signal) => finish({ ok: code === 0, code, signal }));
  });
}

function describeFailure(entry) {
  const { result } = entry;
  if (result.error) return result.error instanceof Error ? result.error.message : String(result.error);
  if (result.signal) return `被信号 ${result.signal} 终止`;
  if (result.code !== null && result.code !== undefined) return `退出码 ${result.code}`;
  return '未知失败';
}

function printFailureOutput(entry) {
  console.error(`[verify] 失败任务：${entry.task.name}（${describeFailure(entry)}）`);
  const output = entry.result.output;
  if (typeof output === 'string' && output.trim() !== '') {
    process.stderr.write(output.endsWith('\n') ? output : `${output}\n`);
  }
}

function printUsage() {
  console.log('用法：npm run verify [-- --concurrency=<n>]');
  console.log('先并行执行快速门禁（卫生/架构、生成物、Lint、各工作区类型检查、脚本测试），');
  console.log('通过后串行运行全部工作区测试；--concurrency 或 VERIFY_CONCURRENCY 可覆盖并发度。');
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printUsage();
    return;
  }

  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const npmCli = findNpmCli(process.execPath);
  const concurrency = options.concurrency ?? resolveDefaultConcurrency();
  const totalStartedAt = Date.now();
  const fastTasks = buildFastTasks(repoRoot, npmCli);

  console.log(`[verify] 快速门禁：${fastTasks.length} 项，并发 ${concurrency}。`);
  const fastStartedAt = Date.now();
  const { failed } = await runTaskPool(
    fastTasks,
    (task) => runCapturedTask(task, { cwd: repoRoot, env: process.env }),
    {
      concurrency,
      onResult: (entry) => {
        if (entry.ok) {
          console.log(`[verify] 通过 ${entry.task.name}（${formatDuration(entry.result.durationMs)}）`);
        } else {
          console.error(`[verify] 失败 ${entry.task.name}（${formatDuration(entry.result.durationMs)}）`);
          printFailureOutput(entry);
        }
      },
    },
  );

  if (failed) {
    console.error(`[verify] 快速门禁未通过（${formatDuration(Date.now() - fastStartedAt)}），已跳过工作区测试。`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `[verify] 快速门禁通过（${formatDuration(Date.now() - fastStartedAt)}），开始运行全部工作区测试。`,
  );

  const testStartedAt = Date.now();
  const testTask = { name: 'test', command: process.execPath, args: [npmCli, 'run', 'test'] };
  const testResult = await runInheritedTask(testTask, { cwd: repoRoot, env: process.env });
  if (!testResult.ok) {
    const detail = testResult.error
      ? testResult.error instanceof Error
        ? testResult.error.message
        : String(testResult.error)
      : testResult.signal
        ? `被信号 ${testResult.signal} 终止`
        : `退出码 ${testResult.code}`;
    console.error(`[verify] 工作区测试失败（${detail}，${formatDuration(testResult.durationMs)}）。`);
    process.exitCode = 1;
    return;
  }
  console.log(`[verify] 工作区测试通过（${formatDuration(Date.now() - testStartedAt)}）。`);
  console.log(`[verify] 全部通过，总耗时 ${formatDuration(Date.now() - totalStartedAt)}。`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
