#!/usr/bin/env node
/* global process, console, fetch, WebSocket, setTimeout, clearTimeout */
/**
 * Android 设备冒烟验收脚本：通过 adb + WebView DevTools（CDP）检查已安装的 debug APK。
 *
 * 用法：连接模拟器或真机并启动应用后执行 `npm run device:smoke --workspace=@tripatlas/mobile`。
 * 可选参数：--serial <adb序列号>、--port <调试端口>、--apk <路径>（先 adb install -r）、
 * --install、--write（生成一次备份快照验证写入链路）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** 将默认 APK 相对路径按仓库根目录解析，兼容从工作区目录执行 npm 脚本。 */
export function resolveApkPath(apkPath) {
  return isAbsolute(apkPath) ? apkPath : resolve(REPO_ROOT, apkPath);
}

export const PACKAGE_NAME = 'com.tripatlas.app';
export const MAIN_ACTIVITY = `${PACKAGE_NAME}/.MainActivity`;

/** 解析命令行参数。 */
export function parseArgs(argv) {
  const options = {
    serial: '',
    port: 9222,
    apk: 'apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk',
    install: false,
    write: false,
    lifecycle: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--serial') options.serial = argv[++i] ?? '';
    else if (arg === '--port') options.port = Number(argv[++i] ?? 9222);
    else if (arg === '--apk') options.apk = argv[++i] ?? options.apk;
    else if (arg === '--install') options.install = true;
    else if (arg === '--write') options.write = true;
    else if (arg === '--lifecycle') options.lifecycle = true;
  }
  if (!Number.isInteger(options.port) || options.port <= 0) {
    throw new Error('--port 必须是正整数');
  }
  return options;
}

function adb(serial, args, input) {
  const fullArgs = serial ? ['-s', serial, ...args] : args;
  return execFileSync('adb', fullArgs, {
    encoding: 'utf8',
    stdio: input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function connectCdp(port, evaluateTimeoutMs = 15000) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const target = targets.find((item) => typeof item.url === 'string' && item.url.startsWith('https://localhost'));
  if (!target) throw new Error('未找到 WebView 调试页面 https://localhost');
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

/** 确保计划列表中存在至少一个计划，返回其标题。 */
async function ensureLifecyclePlan(evaluate) {
  const titles = await evaluate(`[...document.querySelectorAll('.ta-plan-title')].map((el) => (el.textContent || '').trim()).filter(Boolean)`);
  if (Array.isArray(titles) && titles.length > 0) return String(titles[0]);
  const title = `设备冒烟计划 ${new Date().toISOString().slice(0, 10)}`;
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
  try {
    const body = await waitForText(cdp.evaluate, 'TriAtlas');
    check('首页为本地离线模式', body.includes('本地离线模式') && body.includes('数据仅保存在本机 SQLite'));

    const runtime = await cdp.evaluate(`(() => ({
      native: window.Capacitor?.isNativePlatform?.() === true,
      loggingDisabled: window.Capacitor?.isLoggingEnabled === false,
      plugins: ['TriAtlasSecure','TriAtlasPlatform','TriAtlasFiles','TriAtlasHttp','CapacitorSQLite']
        .every((name) => Boolean(window.Capacitor?.Plugins?.[name])),
    }))()`);
    check('Capacitor 运行于原生容器', runtime.native);
    check('Capacitor 桥接日志已关闭', runtime.loggingDisabled);
    check('原生插件均已注册', runtime.plugins);

    const clipboardToken = `tripatlas-smoke-${Date.now()}`;
    await cdp.evaluate(`window.Capacitor.Plugins.TriAtlasPlatform.copyText({ text: ${JSON.stringify(clipboardToken)} }).then(() => true)`);
    check('原生剪贴板插件写入系统剪贴板', clipboardMatches(serial, clipboardToken.length), `期望长度 ${clipboardToken.length}`);

    const lifecycleTitle = options.lifecycle ? await ensureLifecyclePlan(cdp.evaluate) : '';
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
      check('点击生成备份快照', await clickButton(cdp.evaluate, '生成备份快照'));
      await waitForText(cdp.evaluate, '已生成备份快照');
      check('备份快照生成成功', true);
      const backupLength = await cdp.evaluate(`document.querySelector('textarea[aria-label="备份内容预览"]')?.value?.length ?? 0`);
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
          plugins: ['TriAtlasSecure','TriAtlasPlatform','TriAtlasFiles','TriAtlasHttp','CapacitorSQLite']
            .every((name) => Boolean(window.Capacitor?.Plugins?.[name])),
        }))()`);
        check('WebView 重建后 Capacitor 配置与插件保持', runtimeAfter.native && runtimeAfter.loggingDisabled && runtimeAfter.plugins);
      } finally {
        restarted.cdp.close();
      }
      return checks;
    }
  } finally {
    cdp.close();
  }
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
