/**
 * Android 设备冒烟验收脚本：通过 adb + WebView DevTools（CDP）检查已安装的 debug APK。
 *
 * 用法：连接模拟器或真机并启动应用后执行 `npm run device:smoke --workspace=@tripatlas/mobile`。
 * 可选参数：--serial <adb序列号>、--port <调试端口>、--apk <路径>（先 adb install -r）、
 * --install、--write（通过系统文件选择器导出备份并注入恢复验证写入链路）、
 * --lifecycle（前后台切换与进程重启恢复）、
 * --faults（仅模拟器：升级失败与恢复事务失败故障注入）、
 * --low-storage（仅隔离模拟器，需同时给 --faults：填满 /data 验证写入失败与恢复）、
 * --allow-real-device（显式允许在真机执行安装、写入、清空与故障注入等破坏性操作）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { findSensitiveLogLeaks } from './check-release-secrets.mjs';
import { SMOKE_SELECTORS } from './smokeSelectors.mjs';
import { assertSmokeDeviceAllowed } from './smokeDeviceGuard.mjs';

// Vite 5 会把静态 import 的 node:sqlite 当作未知模块，运行时用 require 加载。
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** 将默认 APK 相对路径按仓库根目录解析，兼容从工作区目录执行 npm 脚本。 */
export function resolveApkPath(apkPath) {
  return isAbsolute(apkPath) ? apkPath : resolve(REPO_ROOT, apkPath);
}

export const PACKAGE_NAME = 'com.tripatlas.app';
export const MAIN_ACTIVITY = `${PACKAGE_NAME}/.MainActivity`;
export const WORKSPACE_DB_RELATIVE = 'databases/tripatlas_workspaceSQLite.db';

/** 解析命令行参数。 */
export function parseArgs(argv) {
  const options = {
    serial: '',
    port: 9222,
    apk: 'apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk',
    install: false,
    write: false,
    lifecycle: false,
    faults: false,
    lowStorage: false,
    allowRealDevice: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--serial') options.serial = argv[++i] ?? '';
    else if (arg === '--port') options.port = Number(argv[++i] ?? 9222);
    else if (arg === '--apk') options.apk = argv[++i] ?? options.apk;
    else if (arg === '--install') options.install = true;
    else if (arg === '--write') options.write = true;
    else if (arg === '--lifecycle') options.lifecycle = true;
    else if (arg === '--faults') options.faults = true;
    else if (arg === '--low-storage') options.lowStorage = true;
    else if (arg === '--allow-real-device') options.allowRealDevice = true;
  }
  if (!Number.isInteger(options.port) || options.port <= 0) {
    throw new Error('--port 必须是正整数');
  }
  if (options.lowStorage && !options.faults) {
    throw new Error('--low-storage 需要与 --faults 同时使用');
  }
  return options;
}

/** 仅模拟器允许执行破坏性的故障注入。 */
export function isEmulatorDevice(serial, props = {}) {
  if (String(serial).toLowerCase().startsWith('emulator-')) return true;
  if (String(props['ro.kernel.qemu'] ?? '') === '1' || String(props['ro.boot.qemu'] ?? '') === '1') return true;
  return /sdk_gphone|emulator/i.test(`${props['ro.product.model'] ?? ''} ${props['ro.hardware'] ?? ''}`);
}

/** 构造一份能通过备份表结构校验、但插入时触发重复主键失败的 v2 备份 JSON。 */
export function buildDuplicatePlanBackup(planTitle = '设备冒烟计划') {
  const now = new Date().toISOString();
  const plan = {
    id: 'device-smoke-duplicate-plan',
    title: planTitle,
    owner_user_id: 'device-smoke-owner',
    created_at: now,
    updated_at: now,
  };
  return JSON.stringify({
    format: 'tripatlas-local-backup',
    formatVersion: 2,
    exportedAt: now,
    workspace: { id: 'local', name: '我的旅行空间', createdAt: now, mode: 'local' },
    tables: {
      meta: [],
      plans: [plan, { ...plan, title: `${planTitle}（重复主键）` }],
      plan_members: [],
      plan_member_accounts: [],
      itinerary_versions: [],
      expenses: [],
      drafts: [],
      templates: [],
      ai_configs: [],
      ai_jobs: [],
      attachments: [],
    },
    files: {},
  });
}

/** 以真实导出的计划为模板，为恢复事务生成必须分配新页的测试数据。 */
export function buildBulkPlanBackup(baseBackup, count = 32, { preserveExisting = false, runId = '' } = {}) {
  const base = typeof baseBackup === 'string' ? JSON.parse(baseBackup) : baseBackup;
  const template = base?.tables?.plans?.[0];
  if (!template) throw new Error('导出备份中没有计划模板行');
  const plans = Array.from({ length: count }, (_, index) => ({
    ...template,
    id: `low-storage-bulk-${runId ? `${runId}-` : ''}${String(index).padStart(5, '0')}`,
    title: `低存储恢复计划 ${runId ? `${runId} ` : ''}${index + 1}`,
    notes: 'TripAtlas low-storage smoke fixture\n'.repeat(3584),
    active_version_id: null,
    deleted_at: null,
  }));
  const tables = { ...base.tables, plans: preserveExisting ? [...base.tables.plans, ...plans] : plans };
  // 本地列表按成员身份过滤，新增计划必须同时复制模板的成员及账号关联。
  for (const key of ['plan_members', 'plan_member_accounts']) {
    const rows = base.tables[key] ?? [];
    const members = rows.filter((row) => row.plan_id === template.id);
    tables[key] = [
      ...(preserveExisting ? rows : []),
      ...plans.flatMap((plan) => members.map((row) => ({ ...row, plan_id: plan.id }))),
    ];
  }
  return JSON.stringify({
    format: base.format,
    formatVersion: base.formatVersion,
    exportedAt: base.exportedAt,
    workspace: base.workspace,
    tables,
    files: base.files ?? {},
    missingFiles: base.missingFiles ?? [],
  });
}

/** 把数据库置为待升级版本 0，并制造会让初始迁移建索引失败的 attachments 表。 */
export function mutateDbForUpgradeFailure(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA user_version = 0');
    db.exec('DROP TABLE IF EXISTS attachments');
    db.exec('CREATE TABLE attachments (id TEXT PRIMARY KEY NOT NULL, plan_id TEXT NOT NULL)');
  } finally {
    db.close();
  }
}

/** 读取 SQLite 文件的 user_version。 */
export function readUserVersion(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare('PRAGMA user_version').get();
    return Number(row?.user_version ?? -1);
  } finally {
    db.close();
  }
}

/** 从 `df -k /data` 输出读取可用空间（KB）。 */
export function parseDfAvailableKb(output, invalid = 0) {
  for (const line of String(output).split(/\r?\n/)) {
    const row = line.trim().split(/\s+/);
    if (row.length !== 6 || !/^\/data(?:\/user\/\d+)?$/.test(row[5]) || !/^\d+%$/.test(row[4])) continue;
    if (!row.slice(1, 4).every((field) => /^\d+$/.test(field))) continue;
    const available = Number(row[3]);
    if (Number.isSafeInteger(available)) return available;
  }
  return invalid;
}

function adb(serial, args, input) {
  const fullArgs = serial ? ['-s', serial, ...args] : args;
  return execFileSync('adb', fullArgs, {
    encoding: 'utf8',
    stdio: input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function requireSmokeDevice(serial, allowRealDevice, action) {
  const qemu = adb(serial, ['shell', 'getprop', 'ro.kernel.qemu']);
  assertSmokeDeviceAllowed({ serial, qemu, allowRealDevice, action });
}

function adbRaw(serial, args, input) {
  const fullArgs = serial ? ['-s', serial, ...args] : args;
  return execFileSync('adb', fullArgs, {
    stdio: input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    maxBuffer: 128 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
}

function readDeviceFile(serial, relativePath) {
  return adbRaw(serial, ['exec-out', 'run-as', PACKAGE_NAME, 'cat', relativePath]);
}

function writeDeviceFile(serial, relativePath, bytes) {
  // `adb shell` 的 stdin/stdout 会做换行转换并截断二进制，必须先 push 到设备临时目录再由设备端 cat 写入。
  const stamp = `${process.pid}-${Date.now()}`;
  const localTemp = join(tmpdir(), `tripatlas-device-push-${stamp}.bin`);
  const remoteTemp = `/data/local/tmp/tripatlas-device-push-${stamp}.bin`;
  writeFileSync(localTemp, bytes);
  try {
    adb(serial, ['push', localTemp, remoteTemp]);
    adb(serial, ['shell', `run-as ${PACKAGE_NAME} sh -c 'cat ${remoteTemp} > ${relativePath}'`]);
  } finally {
    try {
      adb(serial, ['shell', 'rm', '-f', remoteTemp]);
    } catch {
      // 清理尽力而为
    }
    rmSync(localTemp, { force: true });
  }
  const readBack = readDeviceFile(serial, relativePath);
  if (Buffer.compare(readBack, bytes) !== 0) {
    throw new Error(`写入设备文件校验失败：${relativePath}（期望 ${bytes.length} 字节，实际 ${readBack.length} 字节）`);
  }
}

/** 拉取索引一致的设备数据库快照（包含可能存在的 -wal 内容），返回单文件字节。 */
function readDeviceDatabaseSnapshot(serial, relativePath) {
  const tempDir = mkdtempSync(join(tmpdir(), 'tripatlas-device-db-'));
  const snapshotPath = join(tempDir, 'snapshot.db');
  try {
    writeFileSync(snapshotPath, readDeviceFile(serial, relativePath));
    try {
      writeFileSync(`${snapshotPath}-wal`, readDeviceFile(serial, `${relativePath}-wal`));
    } catch {
      // 无 -wal 文件时忽略
    }
    rmSync(`${snapshotPath}-shm`, { force: true });
    const db = new DatabaseSync(snapshotPath);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.exec('PRAGMA journal_mode = DELETE');
    } finally {
      db.close();
    }
    return readFileSync(snapshotPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function removeDeviceFile(serial, relativePath) {
  try {
    adb(serial, ['shell', 'run-as', PACKAGE_NAME, 'rm', '-f', relativePath]);
  } catch {
    // 文件不存在或已清理时忽略
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForCdpTarget(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`);
      if (response.ok) {
        const targets = await response.json();
        const target = targets.find((item) => typeof item.url === 'string' && item.url.startsWith('https://localhost'));
        if (target) return target;
        lastError = new Error('未找到 WebView 调试页面 https://localhost');
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(300);
  }
  throw lastError instanceof Error ? lastError : new Error(`CDP 端点不可用：${port}`);
}

async function connectCdp(port, evaluateTimeoutMs = 15000) {
  const target = await waitForCdpTarget(port);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', resolveOpen, { once: true });
    ws.addEventListener('error', () => rejectOpen(new Error('WebView CDP 连接失败')), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolveCall, rejectCall, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      if (message.error) rejectCall(new Error(message.error.message ?? 'CDP 错误'));
      else resolveCall(message.result);
    }
  });
  const send = (method, params) =>
    new Promise((resolveCall, rejectCall) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCall(new Error(`CDP 调用超时：${method}`));
      }, evaluateTimeoutMs);
      pending.set(id, { resolveCall, rejectCall, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? '页面脚本执行失败');
    }
    return result.result?.value;
  };
  return { evaluate, close: () => ws.close() };
}

/** 等待页面文本满足条件（导航期间执行上下文短暂失效会继续重试）。 */
async function waitForText(evaluate, needle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const text = await evaluate('document.body?.innerText ?? ""');
      if (typeof text === 'string' && text.includes(needle)) return text;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(400);
  }
  throw new Error(`等待页面文案超时：${needle}${lastError ? `（${lastError}）` : ''}`);
}

async function waitForSelector(evaluate, selector, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const found = await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      if (found) return true;
    } catch {
      // 页面导航中，继续重试
    }
    await sleep(300);
  }
  throw new Error(`等待元素超时：${selector}`);
}

async function waitForSelectorText(evaluate, selector, pattern, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      last = String(
        (await evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)) ?? '',
      );
      if (typeof pattern === 'string' ? last.includes(pattern) : pattern.test(last)) return last;
    } catch {
      // 页面导航中，继续重试
    }
    await sleep(300);
  }
  throw new Error(`等待元素文案超时：${selector} ${String(pattern)}（当前：${last || '空'}）`);
}

async function waitForInputValue(evaluate, selector, expected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      last = String((await evaluate(`document.querySelector(${JSON.stringify(selector)})?.value ?? ''`)) ?? '');
      if (last === expected) return true;
    } catch {
      // 页面导航中，继续重试
    }
    await sleep(300);
  }
  throw new Error(`等待输入框值超时：${selector}（期望 ${expected}，当前 ${last}）`);
}

async function clickSelector(evaluate, selector) {
  return evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target || target.disabled) return false;
    target.click();
    return true;
  })()`);
}

/**
 * 从任意页面回到全局壳（工作区经 workspace-back，资料页经 profile-back），再切换全局导航。
 * 设置入口走顶栏个人入口 `current-user`（本地模式为齿轮，账号模式为头像进入个人管理）。
 */
export async function ensureGlobalShellThenTab(evaluate, label) {
  const deadline = Date.now() + 20000;
  let inGlobalShell = false;
  while (Date.now() < deadline) {
    inGlobalShell = await evaluate(
      `Boolean(document.querySelector(${JSON.stringify(`${SMOKE_SELECTORS.tabbar} a`)})) && Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.currentUser)}))`,
    );
    if (inGlobalShell) break;
    const clicked = await evaluate(`(() => {
      const ids = ['workspace-back','profile-back','sync-conflicts-back','archive-preview-back','draft-workspace-back','plan-no-access-back'];
      for (const id of ids) {
        const el = document.querySelector('[data-testid="' + id + '"]');
        if (el && !el.disabled) {
          el.click();
          return id;
        }
      }
      return '';
    })()`);
    await sleep(clicked ? 400 : 250);
  }
  if (!inGlobalShell) {
    const body = String((await evaluate('document.body?.innerText ?? ""')) ?? '');
    throw new Error(`无法回到全局壳后切换「${label}」\n页面：${body.slice(0, 800)}`);
  }
  let clicked = false;
  if (label === '设置') {
    clicked = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.currentUser)});
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
  } else {
    clicked = await evaluate(`(() => {
      const links = [...document.querySelectorAll(${JSON.stringify(`${SMOKE_SELECTORS.tabbar} a`)})];
      const target = links.find((el) => (el.textContent || '').trim().includes(${JSON.stringify(label)}));
      if (!target) return false;
      target.click();
      return true;
    })()`);
  }
  if (!clicked) throw new Error(`找不到全局壳导航入口「${label}」`);
  await sleep(500);
  return true;
}

/** 读取 Android 系统剪贴板状态摘要，不输出剪贴板明文。 */
function readClipboardState(serial) {
  return adb(serial, ['shell', 'dumpsys', 'clipboard']);
}

/** 读取系统剪贴板的文本长度（Android 17 会隐藏来源包名，只断言长度匹配）。 */
function clipboardTextLength(serial) {
  const state = readClipboardState(serial);
  const match = /PrimaryClip:[^\n]*\{T\((\d+)\)\}/.exec(state);
  return match ? Number(match[1]) : null;
}

function clipboardMatches(serial, length) {
  return clipboardTextLength(serial) === length;
}

async function waitForClipboardLength(serial, length, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (clipboardMatches(serial, length)) return true;
    await sleep(250);
  }
  return false;
}

/** 通过共享 UI 的新建计划向导创建指定标题的计划，并返回计划列表。 */
async function createPlanWithTitle(evaluate, title) {
  await ensureGlobalShellThenTab(evaluate, '我的计划');
  await waitForText(evaluate, '我的旅行计划');
  const opened = await clickSelector(evaluate, SMOKE_SELECTORS.createPlan);
  if (!opened) throw new Error('未找到新建计划按钮');
  await waitForSelector(evaluate, SMOKE_SELECTORS.wizardTitle);
  const filled = await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.wizardTitle)});
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(title)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  if (!filled) throw new Error('未找到新建计划标题输入框');
  const submitted = await clickSelector(evaluate, SMOKE_SELECTORS.wizardSubmit);
  if (!submitted) throw new Error('未找到创建并补充资料按钮');
  await waitForInputValue(evaluate, SMOKE_SELECTORS.profileTitle, title, 60000);
  const saved = await clickSelector(evaluate, SMOKE_SELECTORS.profileSave);
  if (!saved) throw new Error('未找到保存并去行程按钮');
  await waitForSelector(evaluate, `body:not(:has([data-testid="profile-dialog"])) ${SMOKE_SELECTORS.workspace}`, 60000);
  await waitForSelector(evaluate, SMOKE_SELECTORS.workspaceHeader);
  await waitForText(evaluate, title);
  await ensureGlobalShellThenTab(evaluate, '我的计划');
  await waitForText(evaluate, '我的旅行计划');
  await waitForText(evaluate, title);
  return title;
}

/** 确保计划列表中存在至少一个计划，返回其标题。 */
async function ensureLifecyclePlan(evaluate) {
  await ensureGlobalShellThenTab(evaluate, '我的计划');
  await waitForText(evaluate, '我的旅行计划');
  const titles = await evaluate(
    `[...document.querySelectorAll(${JSON.stringify(SMOKE_SELECTORS.planTitle)})].map((el) => (el.textContent || '').trim()).filter(Boolean)`,
  );
  if (Array.isArray(titles) && titles.length > 0) return String(titles[0]);
  const title = `设备冒烟计划 ${new Date().toISOString().slice(0, 10)}`;
  return createPlanWithTitle(evaluate, title);
}

/** 轮询页面上的错误提示元素，直到匹配期望文本。 */
async function waitForSelectorMatch(evaluate, selector, pattern, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      last = String(
        (await evaluate(
          `document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`,
        )) ?? '',
      );
      if (last && pattern.test(last)) return last;
    } catch {
      // 页面导航中，继续重试
    }
    await sleep(350);
  }
  throw new Error(`等待错误提示超时：${last || '未出现错误提示'}`);
}

/** 冷启动应用、建立 CDP 连接并返回进程号与连接。 */
async function launchAndConnect(serial, port) {
  adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
  await sleep(800);
  adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
  await sleep(4000);
  const pid = adb(serial, ['shell', 'pidof', PACKAGE_NAME]);
  if (!/^\d+$/.test(pid)) throw new Error(`应用进程未启动：${pid}`);
  try {
    adb(serial, ['forward', '--remove', `tcp:${port}`]);
  } catch {
    // 端口尚未转发时忽略
  }
  adb(serial, ['forward', `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`]);
  return { pid, cdp: await connectCdp(port) };
}

async function forceStop(serial) {
  adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
  await sleep(800);
}

async function restartAndConnect(serial, port, oldPid) {
  adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
  await sleep(4000);
  const newPid = adb(serial, ['shell', 'pidof', PACKAGE_NAME]);
  if (!/^\d+$/.test(newPid) || newPid === oldPid) {
    throw new Error(`应用进程重启异常：old=${oldPid} new=${newPid}`);
  }
  try {
    adb(serial, ['forward', '--remove', `tcp:${port}`]);
  } catch {
    // 端口尚未转发时忽略
  }
  adb(serial, ['forward', `tcp:${port}`, `localabstract:webview_devtools_remote_${newPid}`]);
  return { pid: newPid, cdp: await connectCdp(port) };
}

/** 必须观察到新文档，而不能将仍打开的旧设置页当作恢复成功。 */
async function confirmRestoreAndWaitForReload(evaluate, timeoutMs = 60000) {
  await evaluate('window.__deviceSmokeRestoreMarker = true');
  if (!(await clickSelector(evaluate, `${SMOKE_SELECTORS.restoreDialog} ${SMOKE_SELECTORS.restoreConfirm}`))) {
    throw new Error('恢复确认控件不存在或尚不可用');
  }
  const deadline = Date.now() + timeoutMs;
  let failure = '';
  while (Date.now() < deadline) {
    const state = await evaluate(`({
      reloaded: window.__deviceSmokeRestoreMarker === undefined &&
        Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.settingsPage)})),
      failure: document.querySelector(${JSON.stringify(SMOKE_SELECTORS.backupError)})?.textContent ?? '',
    })`).catch(() => null);
    if (state?.reloaded) return;
    if (state?.failure) {
      failure = state.failure;
      break;
    }
    await sleep(350);
  }
  throw new Error(`未完成备份恢复并重载：${failure || '等待新文档超时'}`);
}

function dumpDeviceUi(serial) {
  try {
    adb(serial, ['shell', 'uiautomator', 'dump', '/sdcard/tripatlas-ui.xml']);
  } catch {
    // uiautomator 偶尔在界面动画期间返回非零，继续读取上次 dump 并重试
  }
  try {
    return Buffer.from(adbRaw(serial, ['exec-out', 'cat', '/sdcard/tripatlas-ui.xml'])).toString('utf8');
  } catch {
    return '';
  }
}

async function waitForAndroidResource(serial, resourceId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const xml = dumpDeviceUi(serial);
    const nodes = xml.match(/<node[^>]*>/g) ?? [];
    const node = nodes.find((item) => item.includes(`resource-id="${resourceId}"`));
    if (node) {
      const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
      if (bounds) {
        const [, left, top, right, bottom] = bounds.map(Number);
        return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2), node };
      }
    }
    await sleep(400);
  }
  throw new Error(`等待系统界面控件超时：${resourceId}`);
}

function findAndroidTextNodeCenter(xml, text) {
  for (const match of xml.matchAll(/<node\b[^>]*\/?\s*>/g)) {
    const node = match[0];
    if (!node.includes(`text="${text}"`) && !node.includes(`content-desc="${text}"`)) continue;
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!bounds) continue;
    const [, left, top, right, bottom] = bounds.map(Number);
    return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
  }
  return null;
}

async function waitForAndroidText(serial, text, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const center = findAndroidTextNodeCenter(dumpDeviceUi(serial), text);
    if (center) return center;
    await sleep(500);
  }
  throw new Error(`等待系统界面文本超时：${text}`);
}

/** 通过设置页「导出备份」触发系统保存界面并读取保存后的 JSON。 */
async function exportBackupViaSaf(serial, evaluate) {
  const clicked = await clickSelector(evaluate, SMOKE_SELECTORS.backupExport);
  if (!clicked) throw new Error('未找到导出备份按钮');
  const saveButton = await waitForAndroidResource(serial, 'android:id/button1', 15000);
  adb(serial, ['shell', 'input', 'tap', String(saveButton.x), String(saveButton.y)]);
  const notice = await waitForSelectorText(
    evaluate,
    SMOKE_SELECTORS.backupNotice,
    /已导出备份：(.+\.json)/,
    20000,
  );
  const match = /已导出备份：(.+\.json)/.exec(notice);
  if (!match) throw new Error(`未能从备份提示中解析文件名：${notice}`);
  const filename = match[1].trim();
  const deadline = Date.now() + 10000;
  let devicePath = '';
  let json = '';
  let parsed;
  while (Date.now() < deadline && !json) {
    try {
      const fallbackPath = adb(
        serial,
        ['shell', `find /storage/emulated/0 -maxdepth 3 -name ${filename} 2>/dev/null | head -n 1`],
      );
      const primaryPath = `/sdcard/Download/${filename}`;
      for (const candidate of [primaryPath, fallbackPath]) {
        if (!candidate) continue;
        try {
          const text = Buffer.from(adbRaw(serial, ['exec-out', 'cat', candidate])).toString('utf8');
          if (text.trim().startsWith('{')) {
            const value = JSON.parse(text);
            if (value?.format === 'tripatlas-local-backup') {
              devicePath = candidate;
              json = text;
              parsed = value;
              break;
            }
          }
        } catch {
          // 文件可能尚未落盘或路径不存在，继续重试
        }
      }
    } catch {
      // 查找失败时继续重试
    }
    if (!json) await sleep(300);
  }
  if (!json || !parsed) throw new Error(`设备存储中未找到导出的备份文件：${filename}`);
  return { filename, json, parsed, devicePath };
}

/** 将备份推入模拟器的 Download 目录，返回可供原生文件选择器读取的路径。 */
function stageBackupJson(serial, backupJson) {
  const remoteName = `tripatlas-smoke-restore-${Date.now()}.json`;
  const localPath = join(tmpdir(), remoteName);
  const remotePath = `/sdcard/Download/${remoteName}`;
  writeFileSync(localPath, backupJson, 'utf8');
  try {
    adb(serial, ['push', localPath, remotePath]);
    return { remoteName, remotePath, size: Buffer.byteLength(backupJson, 'utf8') };
  } finally {
    rmSync(localPath, { force: true });
  }
}

function removeStagedBackup(serial, remotePath) {
  try {
    adb(serial, ['shell', 'rm', '-f', remotePath]);
  } catch {
    // 文件可能已由系统文件选择器移动或清理，继续执行验证。
  }
}

/** 通过原生 ACTION_OPEN_DOCUMENT 选择已经推入 Download 的备份。 */
async function selectStagedBackup(serial, evaluate, staged) {
  const clicked = await clickSelector(evaluate, SMOKE_SELECTORS.backupRestore);
  if (!clicked) throw new Error('未找到选择备份恢复按钮');
  const fileNode = await waitForAndroidText(serial, staged.remoteName);
  adb(serial, ['shell', 'input', 'tap', String(fileNode.x), String(fileNode.y)]);
  await waitForSelectorText(evaluate, SMOKE_SELECTORS.restoreDialog, staged.remoteName, 20000);
  await waitForSelector(evaluate, `${SMOKE_SELECTORS.restoreDialog} ${SMOKE_SELECTORS.restoreConfirm}:enabled`);
}

/** 将备份推入模拟器的 Download 目录，再通过原生 ACTION_OPEN_DOCUMENT 选择它。 */
async function injectBackupJson(serial, evaluate, backupJson) {
  const staged = stageBackupJson(serial, backupJson);
  try {
    await selectStagedBackup(serial, evaluate, staged);
    return { ok: true, size: staged.size, filename: staged.remoteName };
  } finally {
    // 出现预检对话框表示 ContentResolver 已经完成读取，此时才清理远端文件。
    removeStagedBackup(serial, staged.remotePath);
  }
}

function readDataAvailableKb(serial) {
  const availableKb = parseDfAvailableKb(adb(serial, ['shell', 'df', '-k', '/data']), NaN);
  if (Number.isNaN(availableKb)) throw new Error('无法从 df 输出读取 /data 的可用空间');
  return availableKb;
}

function fillDataSpace(serial, fillRel, kb) {
  if (kb <= 0) return;
  try {
    adb(serial, ['shell', `run-as ${PACKAGE_NAME} sh -c 'dd if=/dev/zero bs=1024 count=${kb} >> ${fillRel}'`]);
  } catch (error) {
    if (!/No space left on device/i.test(String(error.stderr || error.stdout || error.message))) throw error;
  }
  adb(serial, ['shell', 'sync']);
}

async function waitForListedPlan(evaluate, title, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let titles = [];
  while (Date.now() < deadline) {
    titles = (await evaluate(`
      [...document.querySelectorAll(${JSON.stringify(SMOKE_SELECTORS.planTitle)})].map((el) => el.textContent?.trim())
    `).catch(() => null)) ?? [];
    if (titles.includes(title)) return titles;
    await sleep(350);
  }
  throw new Error(`计划列表未出现「${title}」（当前：${JSON.stringify(titles.slice(0, 8))}）`);
}

async function runLowStorageFault(serial, port, check, planTitle) {
  const runId = `${process.pid}-${Date.now()}`;
  const fillRel = `files/tripatlas-smoke-storage-fill-${runId}.bin`;
  const bulkCount = 32;
  const bulkTitlePrefix = `低存储恢复计划 ${runId} `;
  let bulkBackup;
  const app = await launchAndConnect(serial, port);
  try {
    await waitForText(app.cdp.evaluate, '我的旅行计划');
    check('切到设置入口（低存储前）', await ensureGlobalShellThenTab(app.cdp.evaluate, '设置'));
    await waitForSelector(app.cdp.evaluate, SMOKE_SELECTORS.settingsPage);
    await waitForText(app.cdp.evaluate, '备份与恢复');

    // 保留原快照的各表记录及关联，只追加足以让 SQLite 分配新页的测试计划。
    const exported = await exportBackupViaSaf(serial, app.cdp.evaluate);
    const originalPlans = exported.parsed.tables?.plans;
    check('低存储前通过系统界面导出既有计划的备份', originalPlans?.some((plan) => plan.title === planTitle), exported.filename);
    bulkBackup = buildBulkPlanBackup(exported.parsed, bulkCount, { preserveExisting: true, runId });
    const backupSize = Buffer.byteLength(bulkBackup, 'utf8');
    check('准备大于磁盘余量且低于文件选择上限的恢复数据', backupSize > 2_000_000 && backupSize <= 5 * 1024 * 1024, `${backupSize} 字节`);

    // 先推入恢复文件再填充同一文件系统，否则填充后的剩余空间会被文件传输消耗。
    const staged = stageBackupJson(serial, bulkBackup);
    try {
      const availableKb = readDataAvailableKb(serial);
      check('低存储注入前 /data 有足够空间', availableKb > 10 * 1024, `${availableKb} KB`);
      // 第一轮留约 8 MiB 给系统文件选择器和备份预检。
      fillDataSpace(serial, fillRel, availableKb - 8 * 1024);
      const remainingKb = readDataAvailableKb(serial);
      check('第一轮填充后仍保留预检所需余量', remainingKb > 512 && remainingKb <= 10 * 1024, `剩余 ${remainingKb} KB`);

      await selectStagedBackup(serial, app.cdp.evaluate, staged);
      check('已打开指定备份的恢复预检对话框', Boolean(await app.cdp.evaluate(
        `document.querySelector(${JSON.stringify(SMOKE_SELECTORS.restoreDialog)})?.textContent?.includes(${JSON.stringify(staged.remoteName)})`,
      )));

      // 保留源文件至写入结束，避免模拟存储延迟回收文件空间干扰故障注入。
      fillDataSpace(serial, fillRel, readDataAvailableKb(serial) - 256);
      const restoreRemainingKb = readDataAvailableKb(serial);
      check('恢复确认前继续压缩 /data 可用空间', restoreRemainingKb <= 512, `剩余 ${restoreRemainingKb} KB`);
      check('低存储恢复确认已提交', await clickSelector(app.cdp.evaluate, `${SMOKE_SELECTORS.restoreDialog} ${SMOKE_SELECTORS.restoreConfirm}`));
      const alertText = await waitForSelectorMatch(
        app.cdp.evaluate,
        SMOKE_SELECTORS.backupError,
        /database or disk is full|\bcode\s+13\b|\bSQLITE_FULL\b/i,
        60000,
      );
      check('低存储写入失败并提示磁盘已满', !/数据已替换|回滚未完成/.test(alertText), alertText.slice(0, 90));
    } finally {
      removeStagedBackup(serial, staged.remotePath);
    }
  } finally {
    try {
      removeDeviceFile(serial, fillRel);
      adb(serial, ['shell', 'sync']);
    } catch {
      // 清理尽力而为
    }
    app.cdp.close();
  }

  const freedKb = readDataAvailableKb(serial);
  check('填充文件释放后 /data 有足够空间重试', freedKb > 10 * 1024, `剩余 ${freedKb} KB`);
  const recovered = await launchAndConnect(serial, port);
  try {
    await waitForText(recovered.cdp.evaluate, '我的旅行计划', 20000);
    const titles = await waitForListedPlan(recovered.cdp.evaluate, planTitle);
    check('低存储故障重启后既有计划仍在且未写入夹具计划',
      !titles.some((title) => title.startsWith(bulkTitlePrefix)), planTitle);

    await ensureGlobalShellThenTab(recovered.cdp.evaluate, '设置');
    await waitForSelector(recovered.cdp.evaluate, SMOKE_SELECTORS.settingsPage);
    await injectBackupJson(serial, recovered.cdp.evaluate, bulkBackup);
    await confirmRestoreAndWaitForReload(recovered.cdp.evaluate, 120000);
    await ensureGlobalShellThenTab(recovered.cdp.evaluate, '我的计划');
    const restoredTitles = await waitForListedPlan(recovered.cdp.evaluate, `${bulkTitlePrefix}${bulkCount}`, 180000);
    const restoredBulkCount = restoredTitles.filter((title) => title.startsWith(bulkTitlePrefix)).length;
    check('释放空间后同一备份重试成功，既有计划与新增夹具均可见',
      restoredTitles.includes(planTitle) && restoredBulkCount === bulkCount, `夹具计划 ${restoredBulkCount}/${bulkCount} · ${planTitle}`);
  } finally {
    recovered.cdp.close();
  }
}

async function runFaultChecks(options, check, existingTitle) {
  const { serial, port } = options;
  const props = {
    'ro.kernel.qemu': adb(serial, ['shell', 'getprop', 'ro.kernel.qemu']),
    'ro.boot.qemu': adb(serial, ['shell', 'getprop', 'ro.boot.qemu']),
    'ro.product.model': adb(serial, ['shell', 'getprop', 'ro.product.model']),
    'ro.hardware': adb(serial, ['shell', 'getprop', 'ro.hardware']),
  };
  check(
    '故障注入仅允许在模拟器执行',
    isEmulatorDevice(serial, props) || options.allowRealDevice === true,
    `${serial || '未指定序列号'}${options.allowRealDevice === true ? ' · --allow-real-device' : ''}`,
  );

  let planTitle = existingTitle;
  const app = await launchAndConnect(serial, port);
  try {
    await waitForText(app.cdp.evaluate, '我的旅行计划');
    planTitle = await ensureLifecyclePlan(app.cdp.evaluate);
    check('故障注入验证计划已就绪', planTitle.length > 0, planTitle);

    check('切到设置入口（恢复故障）', await ensureGlobalShellThenTab(app.cdp.evaluate, '设置'));
    await waitForSelector(app.cdp.evaluate, SMOKE_SELECTORS.settingsPage);
    await waitForText(app.cdp.evaluate, '备份与恢复');
    const duplicateTitle = `重复主键故障夹具 ${Date.now()}`;
    const badBackup = buildDuplicatePlanBackup(duplicateTitle);
    const injected = await injectBackupJson(serial, app.cdp.evaluate, badBackup);
    check('注入含重复主键的备份 JSON', injected.ok && injected.size > 0, `${injected.size} 字节`);
    check('重复主键恢复确认已提交', await clickSelector(app.cdp.evaluate, SMOKE_SELECTORS.restoreConfirm));
    const alertText = await waitForSelectorMatch(
      app.cdp.evaluate,
      SMOKE_SELECTORS.backupError,
      /UNIQUE|constraint|主键|重复|约束/i,
      10000,
    );
    check('恢复事务失败并提示错误', true, alertText.slice(0, 90));
    check('切回计划 Tab（恢复失败后）', await ensureGlobalShellThenTab(app.cdp.evaluate, '我的计划'));
    await waitForText(app.cdp.evaluate, '我的旅行计划');
    const afterRestore = await waitForListedPlan(app.cdp.evaluate, planTitle);
    check('重复主键恢复失败后既有计划仍在且夹具未写入',
      !afterRestore.includes(duplicateTitle) && !afterRestore.includes(`${duplicateTitle}（重复主键）`), planTitle);
  } finally {
    app.cdp.close();
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'tripatlas-upgrade-fault-'));
  let originalDb;
  try {
    adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
    await sleep(800);
    originalDb = readDeviceDatabaseSnapshot(serial, WORKSPACE_DB_RELATIVE);
    check('读取设备工作空间数据库', originalDb.length > 0, `${originalDb.length} 字节`);
    const copyPath = join(tempDir, 'workspace.db');
    writeFileSync(copyPath, originalDb);
    mutateDbForUpgradeFailure(copyPath);
    removeDeviceFile(serial, `${WORKSPACE_DB_RELATIVE}-wal`);
    removeDeviceFile(serial, `${WORKSPACE_DB_RELATIVE}-shm`);
    writeDeviceFile(serial, WORKSPACE_DB_RELATIVE, readFileSync(copyPath));

    const broken = await launchAndConnect(serial, port);
    try {
      const errorText = await waitForText(broken.cdp.evaluate, '本地数据库升级失败', 15000);
      check('升级失败时显示明确提示', errorText.includes('本地数据库升级失败'));
      check('升级失败时停止加载业务数据', !errorText.includes(planTitle), `不应包含计划 ${planTitle}`);
    } finally {
      broken.cdp.close();
    }

    adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
    await sleep(800);
    const failedPath = join(tempDir, 'after-failure.db');
    writeFileSync(failedPath, readDeviceDatabaseSnapshot(serial, WORKSPACE_DB_RELATIVE));
    const version = readUserVersion(failedPath);
    check('升级失败后原数据库文件保留且版本未推进', version === 0, `user_version=${version}`);
  } finally {
    if (originalDb) {
      removeDeviceFile(serial, `${WORKSPACE_DB_RELATIVE}-wal`);
      removeDeviceFile(serial, `${WORKSPACE_DB_RELATIVE}-shm`);
      writeDeviceFile(serial, WORKSPACE_DB_RELATIVE, originalDb);
    }
    rmSync(tempDir, { recursive: true, force: true });
  }

  const recovered = await launchAndConnect(serial, port);
  try {
    const recoveredText = await waitForText(recovered.cdp.evaluate, planTitle, 20000);
    check('恢复原数据库后应用正常启动且数据完整', recoveredText.includes(planTitle), planTitle);
  } finally {
    recovered.cdp.close();
  }

  if (options.lowStorage) await runLowStorageFault(serial, port, check, planTitle);
}

export async function runDeviceSmoke(options) {
  const { serial, port } = options;
  if (options.lowStorage && adb(serial, ['shell', 'getprop', 'ro.kernel.qemu']) !== '1') {
    throw new Error('--low-storage 只能在隔离模拟器执行，不能通过 --allow-real-device 放行');
  }
  requireSmokeDevice(serial, options.allowRealDevice === true, '设备冒烟安装、写入与清空');
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail });
    if (!ok) throw new Error(`检查失败：${name}${detail ? `（${detail}）` : ''}`);
  };

  if (options.install) {
    const apkPath = resolveApkPath(options.apk);
    if (!existsSync(apkPath)) throw new Error(`APK 不存在：${apkPath}`);
    adb(serial, ['install', '-r', apkPath]);
  }

  const devices = adb(serial, ['devices']).split(/\r?\n/).slice(1).filter((line) => line.includes('\tdevice'));
  check('adb 已连接设备', devices.length > 0, serial || '未指定 --serial');

  adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
  adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
  await sleep(5000);
  const pid = adb(serial, ['shell', 'pidof', PACKAGE_NAME]);
  check('应用进程运行中', /^\d+$/.test(pid), pid);

  adb(serial, ['forward', `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`]);
  const cdp = await connectCdp(port);
  let lifecycleTitle = '';
  let writePlanTitle = '';
  try {
    const body = await waitForText(cdp.evaluate, '我的旅行计划');
    check('无账号本地模式直接进入共享 UI 计划列表', body.includes('新建计划') && body.includes('我的计划'));
    const tabs = await cdp.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${SMOKE_SELECTORS.tabbar} a`)})].map((el) => ({
      label: (el.textContent || '').trim(),
      href: el.getAttribute('href') || '',
    }))`);
    const tabLabels = (tabs ?? []).map((item) => item.label);
    const tabHrefs = (tabs ?? []).map((item) => item.href);
    const currentUser = await cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.currentUser)});
      if (!el) return null;
      return {
        tag: el.tagName,
        text: (el.textContent || '').trim(),
        title: el.getAttribute('title') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        href: el.getAttribute('href') || '',
      };
    })()`);
    check(
      '本地模式全局底栏仅显示我的计划/生成行程，设置走个人入口',
      tabLabels.length === 2 &&
        ['我的计划', '生成行程'].every((label) => tabLabels.includes(label)) &&
        !tabLabels.includes('设置') &&
        tabHrefs.every((href) => !href.includes('/admin') && !href.includes('/account') && !href.includes('/login')) &&
        Boolean(currentUser) &&
        (currentUser.ariaLabel === '设置' || currentUser.title === '设置') &&
        currentUser.href.includes('/settings'),
      `${tabLabels.map((label, index) => `${label}:${tabHrefs[index]}`).join(' | ')} · current-user=${JSON.stringify(currentUser)}`,
    );
    const localOnly = await cdp.evaluate(`(() => {
      const controls = [...document.querySelectorAll('a,button')]
        .map((el) => (el.textContent || '').trim())
        .filter((text) => /^(登录|注册)$/.test(text));
      return { loginControls: controls.length, hasPlatformAdmin: document.body.innerText.includes('平台管理') };
    })()`);
    check('本地模式无登录注册入口与平台管理入口', localOnly.loginControls === 0 && !localOnly.hasPlatformAdmin);

    const runtime = await cdp.evaluate(`(() => ({
      native: window.Capacitor?.isNativePlatform?.() === true,
      loggingDisabled: window.Capacitor?.isLoggingEnabled === false,
      plugins: ['TriAtlasSecure','TriAtlasPlatform','TriAtlasFiles','TriAtlasHttp','TriAtlasSyncHttp','CapacitorSQLite']
        .every((name) => Boolean(window.Capacitor?.Plugins?.[name])),
    }))()`);
    check('Capacitor 运行于原生容器', runtime.native);
    check('Capacitor 桥接日志已关闭', runtime.loggingDisabled);
    check('原生插件均已注册', runtime.plugins);

    const appLogcat = adb(serial, ['logcat', '-d', '--pid', pid, '-t', '1000']);
    const logLeaks = findSensitiveLogLeaks(appLogcat);
    check('logcat 不含令牌、密钥或授权头', logLeaks.length === 0, logLeaks.join(','));

    const clipboardToken = `tripatlas-smoke-${Date.now()}`;
    await cdp.evaluate(
      `window.Capacitor.Plugins.TriAtlasPlatform.copyText({ text: ${JSON.stringify(clipboardToken)} }).then(() => true)`,
    );
    check(
      '原生剪贴板插件写入系统剪贴板',
      await waitForClipboardLength(serial, clipboardToken.length),
      `期望长度 ${clipboardToken.length}`,
    );

    // 外部提示词需要已选计划；写入和故障场景在全新设备上也要先准备计划。
    lifecycleTitle = options.lifecycle || options.write || options.faults ? await ensureLifecyclePlan(cdp.evaluate) : '';
    if (options.lifecycle) {
      await ensureGlobalShellThenTab(cdp.evaluate, '我的计划');
      await waitForText(cdp.evaluate, '我的旅行计划');
      check('生命周期测试计划已就绪', lifecycleTitle.length > 0, lifecycleTitle);
      adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
      await sleep(1200);
      adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
      await sleep(1800);
      const resumed = await cdp.evaluate('document.body?.innerText ?? ""');
      check(
        '应用切到后台再回前台内容保留',
        typeof resumed === 'string' && resumed.includes('我的旅行计划') && resumed.includes(lifecycleTitle),
      );
    }

    check('切到生成行程 Tab', await ensureGlobalShellThenTab(cdp.evaluate, '生成行程'));
    await waitForSelector(cdp.evaluate, SMOKE_SELECTORS.generateModeTemplate);
    await waitForText(cdp.evaluate, '生成行程');
    check('切到交给外部 AI 模式', await clickSelector(cdp.evaluate, SMOKE_SELECTORS.generateModeTemplate));
    await waitForSelector(cdp.evaluate, SMOKE_SELECTORS.copyPrompt);
    const promptLength = await (async () => {
      const deadline = Date.now() + 30000;
      let length = 0;
      while (Date.now() < deadline) {
        length = Number(
          await cdp.evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.promptText)}); return String(el?.value ?? el?.textContent ?? '').length; })()`,
          ),
        );
        if (length > 100) return length;
        await sleep(300);
      }
      return length;
    })();
    check('外部 AI 提示词已生成', promptLength > 100, `${promptLength} 字`);
    check('点击复制提示词', await clickSelector(cdp.evaluate, SMOKE_SELECTORS.copyPrompt));
    await waitForText(cdp.evaluate, '已复制');
    check(
      '共享 UI 剪贴板端口经原生插件写入系统剪贴板',
      await waitForClipboardLength(serial, promptLength),
      `期望长度 ${promptLength}`,
    );

    check('切到设置入口', await ensureGlobalShellThenTab(cdp.evaluate, '设置'));
    await waitForSelector(cdp.evaluate, SMOKE_SELECTORS.settingsPage);
    await waitForText(cdp.evaluate, '备份与恢复');
    const settingsReady = await cdp.evaluate(`({
      exportButton: Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.backupExport)})),
      restoreButton: Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.backupRestore)})),
      backupCard: Boolean(document.querySelector('[data-testid="backup-settings-card"]')),
      syncPanel: Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.syncPanel)})),
    })`);
    check(
      '设置页包含备份导出/恢复与同步中心',
      settingsReady.exportButton && settingsReady.restoreButton && settingsReady.backupCard && settingsReady.syncPanel,
    );
    check('切回我的计划 Tab', await ensureGlobalShellThenTab(cdp.evaluate, '我的计划'));
    await waitForText(cdp.evaluate, '我的旅行计划');

    if (options.write) {
      writePlanTitle = await ensureLifecyclePlan(cdp.evaluate);
      check('写检查验证计划已就绪', writePlanTitle.length > 0, writePlanTitle);
      check('切到设置入口（写检查）', await ensureGlobalShellThenTab(cdp.evaluate, '设置'));
      await waitForSelector(cdp.evaluate, SMOKE_SELECTORS.settingsPage);
      await waitForText(cdp.evaluate, '备份与恢复');
      const exported = await exportBackupViaSaf(serial, cdp.evaluate);
      const exportedPlans = exported.parsed.tables?.plans?.length ?? 0;
      check(
        '通过系统保存界面导出备份文件',
        exported.filename.endsWith('.json') && exported.parsed.format === 'tripatlas-local-backup' &&
          exported.parsed.tables?.plans?.some((plan) => plan.title === writePlanTitle),
        `${exported.filename} · ${exportedPlans} 个计划`,
      );
      const injected = await injectBackupJson(serial, cdp.evaluate, exported.json);
      check('注入导出的备份文件进行恢复', injected.ok && injected.size > 0, `${injected.size} 字节`);
      await confirmRestoreAndWaitForReload(cdp.evaluate);
      check('显式确认备份恢复后设置页重载', true);
      await ensureGlobalShellThenTab(cdp.evaluate, '我的计划');
      await waitForListedPlan(cdp.evaluate, writePlanTitle);
      check('恢复备份重载后列表显示备份中的目标计划', true, writePlanTitle);
    }

    if (options.lifecycle) {
      const oldPid = pid;
      cdp.close();
      await forceStop(serial);
      const restarted = await restartAndConnect(serial, port, oldPid);
      try {
        const bodyAfter = await waitForText(restarted.cdp.evaluate, lifecycleTitle);
        check('进程强制停止并重建 WebView 后数据保留', bodyAfter.includes(lifecycleTitle), lifecycleTitle);
        const runtimeAfter = await restarted.cdp.evaluate(`(() => ({
          native: window.Capacitor?.isNativePlatform?.() === true,
          loggingDisabled: window.Capacitor?.isLoggingEnabled === false,
          plugins: ['TriAtlasSecure','TriAtlasPlatform','TriAtlasFiles','TriAtlasHttp','TriAtlasSyncHttp','CapacitorSQLite']
            .every((name) => Boolean(window.Capacitor?.Plugins?.[name])),
        }))()`);
        check('WebView 重建后 Capacitor 配置与插件保持', runtimeAfter.native && runtimeAfter.loggingDisabled && runtimeAfter.plugins);
      } finally {
        restarted.cdp.close();
      }
    }
  } finally {
    cdp.close();
  }
  if (options.faults) await runFaultChecks(options, check, lifecycleTitle || writePlanTitle);
  return checks;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const checks = await runDeviceSmoke(options);
  for (const item of checks) console.log(`✓ ${item.name}${item.detail ? `（${item.detail}）` : ''}`);
  console.log(`设备冒烟通过：${checks.length} 项`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
