/**
 * Android 设备冒烟验收脚本：通过 adb + WebView DevTools（CDP）检查已安装的 debug APK。
 *
 * 用法：连接模拟器或真机并启动应用后执行 `npm run device:smoke --workspace=@tripatlas/mobile`。
 * 可选参数：--serial <adb序列号>、--port <调试端口>、--apk <路径>（先 adb install -r）、
 * --install、--write（生成一次备份快照验证写入链路）、--lifecycle（前后台切换与进程重启恢复）、
 * --faults（仅模拟器：升级失败与恢复事务失败故障注入）、--low-storage（需同时给 --faults：填满 /data 验证写入失败与恢复）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { findSensitiveLogLeaks } from './check-release-secrets.mjs';
import { SMOKE_SELECTORS } from './smokeSelectors.mjs';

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

/** 构造一份能通过字段白名单校验、但插入时触发重复主键失败的备份 JSON。 */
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
    formatVersion: 1,
    exportedAt: now,
    workspace: { id: 'local', name: '我的旅行空间', createdAt: now, mode: 'local' },
    tables: { plans: [plan, { ...plan, title: `${planTitle}（重复主键）` }] },
    files: {},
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
export function parseDfAvailableKb(output) {
  const lines = String(output).trim().split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return 0;
  const row = lines[lines.length - 1].trim().split(/\s+/);
  const available = Number(row[3]);
  return Number.isFinite(available) && available > 0 ? available : 0;
}

function adb(serial, args, input) {
  const fullArgs = serial ? ['-s', serial, ...args] : args;
  return execFileSync('adb', fullArgs, {
    encoding: 'utf8',
    stdio: input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
  }).trim();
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

/** 等待页面文本满足条件。 */
async function waitForText(evaluate, needle, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await evaluate('document.body?.innerText ?? ""');
    if (typeof text === 'string' && text.includes(needle)) return text;
    await sleep(500);
  }
  throw new Error(`等待页面文案超时：${needle}`);
}

async function clickButton(evaluate, text) {
  return evaluate(`(() => {
    const target = [...document.querySelectorAll('button,[role=button]')]
      .find((el) => (el.textContent || '').trim().includes(${JSON.stringify(text)}));
    if (!target) return false;
    target.click();
    return true;
  })()`);
}

/** 读取 Android 系统剪贴板状态摘要，不输出剪贴板明文。 */
function readClipboardState(serial) {
  return adb(serial, ['shell', 'dumpsys', 'clipboard']);
}

/** 校验系统剪贴板最近一次写入来自本应用且内容长度匹配。 */
function clipboardMatches(serial, length) {
  const state = readClipboardState(serial);
  return state.includes('Primary Clip Package: com.tripatlas.app') && state.includes(`T(${length})`);
}

/** 通过新建计划表单创建指定标题的计划。 */
async function createPlanWithTitle(evaluate, title) {
  await clickButton(evaluate, '新建计划');
  const ready = await waitForText(evaluate, '新建计划');
  if (!ready) throw new Error('新建计划表单未打开');
  const filled = await evaluate(`(() => {
    const input = document.querySelector('input[placeholder^="例如：成都"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(title)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  if (!filled) throw new Error('未找到新建计划标题输入框');
  await clickButton(evaluate, '创建计划');
  await waitForText(evaluate, title);
  await clickButton(evaluate, '计划');
  await waitForText(evaluate, '我的旅行计划');
  return title;
}

/** 确保计划列表中存在至少一个计划，返回其标题。 */
async function ensureLifecyclePlan(evaluate) {
  const titles = await evaluate(`[...document.querySelectorAll(${JSON.stringify(SMOKE_SELECTORS.planTitle)})].map((el) => (el.textContent || '').trim()).filter(Boolean)`);
  if (Array.isArray(titles) && titles.length > 0) return String(titles[0]);
  const title = `设备冒烟计划 ${new Date().toISOString().slice(0, 10)}`;
  return createPlanWithTitle(evaluate, title);
}

/** 轮询页面上的错误提示元素，直到匹配期望文本。 */
async function waitForAlert(evaluate, pattern, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = String((await evaluate(`document.querySelector('[role=alert]')?.textContent ?? ''`)) ?? '');
    if (last && pattern.test(last)) return last;
    await sleep(400);
  }
  throw new Error(`等待错误提示超时：${last || '未出现 [role=alert] 文案'}`);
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

async function runLowStorageFault(serial, port, check, planTitle) {
  const fillRel = 'files/storage-fill.bin';
  const app = await launchAndConnect(serial, port);
  try {
    await waitForText(app.cdp.evaluate, 'TriAtlas');
    check('切到设置 Tab（低存储前）', await clickButton(app.cdp.evaluate, '设置'));
    await waitForText(app.cdp.evaluate, '备份与恢复');

    // SQLite 可能复用已有的空闲页，写满磁盘后单条小计划仍可能成功。
    // 先在内存中准备一份包含大量计划行的有效备份，再填满 /data，用恢复事务强制分配新页，稳定触发 SQLITE_FULL。
    check('生成低存储恢复备份', await clickButton(app.cdp.evaluate, '生成备份快照'));
    await waitForText(app.cdp.evaluate, '已生成备份快照');
    const prepared = await app.cdp.evaluate(`(() => {
      const preview = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.backupPreview)});
      const restore = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.restoreInput)});
      if (!preview || !restore) return null;
      const base = JSON.parse(preview.value);
      const template = base.tables?.plans?.[0];
      if (!template) return null;
      const plans = Array.from({ length: 3000 }, (_, index) => ({
        ...template,
        id: 'low-storage-bulk-' + String(index).padStart(5, '0'),
        title: '低存储恢复计划 ' + (index + 1),
      }));
      const snapshot = {
        format: base.format,
        formatVersion: base.formatVersion,
        exportedAt: base.exportedAt,
        workspace: base.workspace,
        tables: { meta: base.tables.meta ?? [], plans },
        files: {},
        missingFiles: [],
      };
      const text = JSON.stringify(snapshot);
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(restore, text);
      restore.dispatchEvent(new Event('input', { bubbles: true }));
      const box = restore.closest('.ta-card')?.querySelector('label.ta-check input[type="checkbox"]');
      if (box && !box.checked) box.click();
      return { length: text.length, checked: Boolean(box?.checked) };
    })()`);
    check(
      '准备低存储恢复数据',
      Boolean(prepared) && prepared.length > 1000000 && prepared.checked,
      prepared ? `${prepared.length} 字节` : '未找到备份或恢复输入框',
    );

    const availableKb = parseDfAvailableKb(adb(serial, ['shell', 'df', '-k', '/data']));
    check('读取 /data 可用空间', availableKb > 0, `${availableKb} KB`);
    const fillKb = availableKb;
    try {
      adb(serial, ['shell', `run-as ${PACKAGE_NAME} dd if=/dev/zero of=${fillRel} bs=1024 count=${fillKb}`]);
    } catch {
      // 写满文件系统时 dd 以非零状态退出，属于预期
    }
    adb(serial, ['shell', 'sync']);

    check('点击从备份恢复（低存储）', await clickButton(app.cdp.evaluate, '从备份恢复'));
    const alertText = await waitForAlert(
      app.cdp.evaluate,
      /database or disk is full|code 13|SQLITE_FULL/i,
      15000,
    );
    check('低存储写入失败并提示磁盘已满', true, alertText.slice(0, 90));
  } finally {
    try {
      removeDeviceFile(serial, fillRel);
      adb(serial, ['shell', 'sync']);
    } catch {
      // 清理尽力而为
    }
    app.cdp.close();
  }

  const recovered = await launchAndConnect(serial, port);
  try {
    await waitForText(recovered.cdp.evaluate, 'TriAtlas');
    await clickButton(recovered.cdp.evaluate, '计划');
    const listText = await waitForText(recovered.cdp.evaluate, '我的旅行计划');
    check('低存储故障后既有计划保持完好', listText.includes(planTitle), planTitle);
    const newTitle = `低存储恢复计划 ${Date.now()}`;
    await createPlanWithTitle(recovered.cdp.evaluate, newTitle);
    check('释放空间后可以重新创建计划', true, newTitle);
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
  check('故障注入仅允许在模拟器执行', isEmulatorDevice(serial, props), serial || '未指定序列号');

  let planTitle = existingTitle;
  const app = await launchAndConnect(serial, port);
  try {
    await waitForText(app.cdp.evaluate, 'TriAtlas');
    planTitle = await ensureLifecyclePlan(app.cdp.evaluate);
    check('故障注入验证计划已就绪', planTitle.length > 0, planTitle);

    check('切到设置 Tab（恢复故障）', await clickButton(app.cdp.evaluate, '设置'));
    await waitForText(app.cdp.evaluate, '备份与恢复');
    const badBackup = buildDuplicatePlanBackup(planTitle);
    const filled = await app.cdp.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(SMOKE_SELECTORS.restoreInput)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(badBackup)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    check('填入含重复主键的备份 JSON', filled);
    const checked = await app.cdp.evaluate(`(() => {
      const box = document.querySelector('label.ta-check input[type="checkbox"]');
      if (!box) return false;
      if (!box.checked) box.click();
      return box.checked;
    })()`);
    check('勾选恢复确认', checked);
    check('点击从备份恢复', await clickButton(app.cdp.evaluate, '从备份恢复'));
    const alertText = await waitForAlert(
      app.cdp.evaluate,
      /UNIQUE|constraint|主键|重复|约束/i,
      10000,
    );
    check('恢复事务失败并提示错误', true, alertText.slice(0, 90));
    check('切回计划 Tab（恢复失败后）', await clickButton(app.cdp.evaluate, '计划'));
    await waitForText(app.cdp.evaluate, '我的旅行计划');
    const afterRestore = await waitForText(app.cdp.evaluate, planTitle);
    check('恢复失败回滚后既有计划保持不变', afterRestore.includes(planTitle), planTitle);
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
  try {
    const body = await waitForText(cdp.evaluate, 'TriAtlas');
    check('首页为本地离线模式', body.includes('本地离线模式') && body.includes('数据仅保存在本机 SQLite'));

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
    await cdp.evaluate(`window.Capacitor.Plugins.TriAtlasPlatform.copyText({ text: ${JSON.stringify(clipboardToken)} }).then(() => true)`);
    check('原生剪贴板插件写入系统剪贴板', clipboardMatches(serial, clipboardToken.length), `期望长度 ${clipboardToken.length}`);

    lifecycleTitle = options.lifecycle ? await ensureLifecyclePlan(cdp.evaluate) : '';
    if (options.lifecycle) {
      await clickButton(cdp.evaluate, '计划');
      await waitForText(cdp.evaluate, '我的旅行计划');
      check('生命周期测试计划已就绪', lifecycleTitle.length > 0, lifecycleTitle);
      adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
      await sleep(1200);
      adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
      await sleep(1800);
      const resumed = await cdp.evaluate('document.body?.innerText ?? ""');
      check('应用切到后台再回前台内容保留', typeof resumed === 'string' && resumed.includes('TriAtlas'));
    }

    check('切到模板 Tab', await clickButton(cdp.evaluate, '模板'));
    await waitForText(cdp.evaluate, '本地行程模板');
    check('切到设置 Tab', await clickButton(cdp.evaluate, '设置'));
    await waitForText(cdp.evaluate, '备份与恢复');
    check('切到计划 Tab', await clickButton(cdp.evaluate, '计划'));
    await waitForText(cdp.evaluate, '我的旅行计划');

    if (options.write) {
      check('切到设置 Tab（写检查）', await clickButton(cdp.evaluate, '设置'));
      await waitForText(cdp.evaluate, '备份与恢复');
      const backupFields = await cdp.evaluate(`(() => ({
        restore: Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.restoreInput)})),
        syncEntry: Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.settingsSyncEntry)})),
      }))()`);
      check('设置页恢复文本域与同步入口选择器存在', backupFields.restore && backupFields.syncEntry);
      check('点击生成备份快照', await clickButton(cdp.evaluate, '生成备份快照'));
      await waitForText(cdp.evaluate, '已生成备份快照');
      check(
        '备份预览文本域存在',
        await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(SMOKE_SELECTORS.backupPreview)})?.value)`),
      );
      check('备份快照生成成功', true);
      const backupLength = await cdp.evaluate(`document.querySelector(${JSON.stringify(SMOKE_SELECTORS.backupPreview)})?.value?.length ?? 0`);
      await cdp.evaluate(`(() => {
        try { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }); } catch {}
        return true;
      })()`);
      check('点击复制备份 JSON', await clickButton(cdp.evaluate, '复制备份 JSON'));
      await waitForText(cdp.evaluate, '备份 JSON 已复制');
      check(
        'WebView 剪贴板受限时改走原生剪贴板',
        clipboardMatches(serial, backupLength),
        `期望长度 ${backupLength}`,
      );
      check('切回计划 Tab', await clickButton(cdp.evaluate, '计划'));
      await waitForText(cdp.evaluate, '我的旅行计划');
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
  if (options.faults) await runFaultChecks(options, check, lifecycleTitle);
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
