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
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--serial') options.serial = argv[++i] ?? '';
    else if (arg === '--port') options.port = Number(argv[++i] ?? 9222);
    else if (arg === '--apk') options.apk = argv[++i] ?? options.apk;
    else if (arg === '--install') options.install = true;
    else if (arg === '--write') options.write = true;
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
      check('切回计划 Tab', await clickButton(cdp.evaluate, '计划'));
      await waitForText(cdp.evaluate, '我的旅行计划');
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
