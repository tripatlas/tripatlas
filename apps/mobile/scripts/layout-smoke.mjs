/**
 * Android 宿主布局与触控冒烟（模拟器 + CDP）。
 *
 * 验证共享 UI 在 Android WebView 的宿主差异，而不是像素基线：
 * - 竖屏/横屏安全区与无横向溢出；
 * - 触控目标不小于 44px；
 * - 键盘弹出时输入框保持在 visualViewport 内，收起后恢复；
 * - 无外部地图凭证时行程页地图降级为示意图。
 *
 * 本脚本需要已启动的模拟器与 debug APK，不进入默认 `npm run verify`。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..', '..');
const PACKAGE_NAME = 'com.tripatlas.app';
const MAIN_ACTIVITY = `${PACKAGE_NAME}/.MainActivity`;
const SAMPLE_PATH = resolve(
  repoRoot,
  'apps',
  'web',
  'test',
  'support',
  'data',
  'fixtures',
  'reference-sample.json',
);

const adbBin =
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
    ? join(
        process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT,
        'platform-tools',
        process.platform === 'win32' ? 'adb.exe' : 'adb',
      )
    : 'adb';

function parseArgs(argv) {
  const options = {
    serial: 'emulator-5554',
    port: 9222,
    apk: resolve(repoRoot, 'apps', 'mobile', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
    install: false,
    clear: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--serial') options.serial = argv[++i];
    else if (arg === '--port') options.port = Number(argv[++i]);
    else if (arg === '--apk') options.apk = resolve(argv[++i]);
    else if (arg === '--install') options.install = true;
    else if (arg === '--clear') options.clear = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/layout-smoke.mjs [--serial emulator-5554] [--port 9222] [--apk <path>] [--install] [--clear]',
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function adb(serial, args, timeout = 120000) {
  const result = spawnSync(adbBin, ['-s', serial, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`adb ${args.join(' ')} 失败（${result.status}）：${(result.stderr || result.stdout || '').trim().slice(0, 500)}`);
  }
  return result.stdout ?? '';
}

async function waitForCdpTarget(port, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`);
      if (response.ok) {
        const targets = await response.json();
        const target = targets.find((item) => typeof item.url === 'string' && item.url.startsWith('https://localhost'));
        if (target) return target;
      }
      lastError = new Error(`CDP 端点等待 WebView：${port}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(300);
  }
  throw lastError instanceof Error ? lastError : new Error(`CDP 端点不可用：${port}`);
}

async function connectCdp(port, timeoutMs = 60000) {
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
      }, timeoutMs);
      pending.set(id, { resolveCall, rejectCall, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? '页面脚本执行失败');
    }
    return result.result?.value;
  }
  return { evaluate, close: () => ws.close() };
}

async function launchAndConnect(serial, port, options) {
  if (!existsSync(options.apk) && options.install) throw new Error(`APK 不存在：${options.apk}`);
  adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
  await sleep(500);
  if (options.install) {
    const install = spawnSync(adbBin, ['-s', serial, 'install', '-r', options.apk], {
      encoding: 'utf8',
      timeout: 180000,
    });
    if (install.status !== 0) {
      throw new Error(`安装 APK 失败：${(install.stderr || install.stdout || '').trim().slice(0, 500)}`);
    }
  }
  if (options.clear) {
    try {
      adb(serial, ['shell', 'pm', 'clear', PACKAGE_NAME]);
    } catch {
      // 首次安装前清空失败可忽略。
    }
  }
  adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
  let pid = '';
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const out = adb(serial, ['shell', 'pidof', PACKAGE_NAME]).trim();
      pid = /^\d+/.exec(out)?.[0] ?? '';
    } catch {
      pid = '';
    }
    if (pid) break;
    await sleep(500);
  }
  if (!pid) throw new Error(`[${serial}] 应用未启动`);
  try {
    adb(serial, ['forward', '--remove', `tcp:${port}`]);
  } catch {
    // 端口未转发时忽略。
  }
  adb(serial, ['forward', `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`]);
  const cdp = await connectCdp(port);
  return { pid, cdp };
}

function createPage(cdp) {
  const evaluate = (expression) => cdp.evaluate(expression);

  async function waitFor(expression, description, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await evaluate(`(() => { try { return (${expression}); } catch { return null; } })()`);
        if (last) return last;
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
      }
      await sleep(300);
    }
    const body = await evaluate('document.body?.innerText ?? ""').catch(() => '');
    throw new Error(`等待超时：${description}\n页面：${String(body).slice(0, 800)}`);
  }

  async function bodyText() {
    return String((await evaluate('document.body?.innerText ?? ""')) ?? '');
  }

  async function waitText(text, timeoutMs = 60000) {
    return waitFor(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`, `文案「${text}」`, timeoutMs);
  }

  async function clickSelector(selector, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const clicked = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled) return false;
        el.click();
        return true;
      })()`);
      if (clicked) return true;
      await sleep(250);
    }
    throw new Error(`无法点击元素 ${selector}\n页面：${(await bodyText()).slice(0, 800)}`);
  }

  async function fill(selector, value) {
    const filled = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!filled) throw new Error(`找不到输入框 ${selector}`);
  }

  async function navigateHash(hash) {
    await evaluate(`(() => { window.location.hash = ${JSON.stringify(hash)}; return true; })()`);
  }

  async function layoutMetrics() {
    return evaluate(`(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dpr = window.devicePixelRatio;
      const isVisible = (el) => {
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
      };
      const topbar = document.querySelector('.ta-topbar');
      const tabbar = document.querySelector('.ta-tabbar');
      const nav = document.querySelector('.ta-nav');
      const topStyle = topbar ? getComputedStyle(topbar) : null;
      const tabStyle = tabbar ? getComputedStyle(tabbar) : null;
      const navStyle = nav ? getComputedStyle(nav) : null;
      const targetSelector = '.MuiButtonBase-root, button, [role="button"]:not(.spot-link), .ta-tabbar a, a.ta-nav__item, [data-testid="admin-entry"]';
      const targets = [...document.querySelectorAll(targetSelector)]
        .filter(isVisible)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            label: (el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 36),
            width: Math.round(rect.width * 10) / 10,
            height: Math.round(rect.height * 10) / 10,
          };
        });
      const under44 = targets.filter((item) => item.width < 43.5 || item.height < 43.5);
      return {
        vw,
        vh,
        dpr,
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
        hash: window.location.hash,
        topbar: topbar && topStyle
          ? {
              display: topStyle.display,
              paddingTop: parseFloat(topStyle.paddingTop) || 0,
              paddingLeft: parseFloat(topStyle.paddingLeft) || 0,
              paddingRight: parseFloat(topStyle.paddingRight) || 0,
              height: Math.round(topbar.getBoundingClientRect().height * 10) / 10,
            }
          : null,
        tabbar: tabbar && tabStyle
          ? {
              display: tabStyle.display,
              paddingBottom: parseFloat(tabStyle.paddingBottom) || 0,
              top: Math.round(tabbar.getBoundingClientRect().top * 10) / 10,
              bottom: Math.round(tabbar.getBoundingClientRect().bottom * 10) / 10,
            }
          : null,
        nav: nav && navStyle
          ? {
              display: navStyle.display,
              paddingLeft: parseFloat(navStyle.paddingLeft) || 0,
              paddingRight: parseFloat(navStyle.paddingRight) || 0,
            }
          : null,
        targetCount: targets.length,
        under44,
      };
    })()`);
  }

  return {
    evaluate,
    waitFor,
    bodyText,
    waitText,
    clickSelector,
    fill,
    navigateHash,
    layoutMetrics,
  };
}

function setRotation(serial, rotation) {
  adb(serial, ['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0']);
  adb(serial, ['shell', 'settings', 'put', 'system', 'user_rotation', String(rotation)]);
  try {
    adb(serial, ['shell', 'wm', 'user-rotation', 'lock', String(rotation)]);
  } catch {
    // 旧系统使用 settings 即可。
  }
}

function setShowIme(serial, enabled) {
  adb(serial, ['shell', 'settings', 'put', 'secure', 'show_ime_with_hard_keyboard', enabled ? '1' : '0']);
}

function tapSelectorCenter(page, selector) {
  const center = page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const rect = el.getBoundingClientRect();
    return {
      x: (rect.left + rect.width / 2) * window.devicePixelRatio,
      y: (rect.top + rect.height / 2) * window.devicePixelRatio,
    };
  })()`);
  return center;
}

async function createPlanAndImport(page) {
  const title = `布局验收计划 ${Date.now().toString(36)}`;
  await page.waitFor(`Boolean(document.querySelector('[data-testid="create-plan-button"]')) || (document.body?.innerText ?? '').includes('我的旅行计划')`, '计划列表');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="create-plan-button"]'))`, '新建计划按钮');
  await page.clickSelector('[data-testid="create-plan-button"]');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="wizard-title"]'))`, '新建计划表单');
  await page.fill('[data-testid="wizard-title"]', title);
  await page.clickSelector('[data-testid="wizard-submit"]');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="profile-title"]'))`, '计划资料页');
  await page.clickSelector('[data-testid="profile-save"]');
  await page.waitFor(`window.location.hash.includes('/itinerary') && Boolean(document.querySelector('[data-testid="detail-tabs"]'))`, '计划行程页', 60000);
  const planId = await page.evaluate(`(() => {
    const match = /plans\\/([^/]+)\\//.exec(window.location.hash);
    return match ? decodeURIComponent(match[1]) : null;
  })()`);
  if (!planId) throw new Error('无法从路由解析计划 ID');

  const sampleJson = readFileSync(SAMPLE_PATH, 'utf8');
  await page.navigateHash(`#/plans/${encodeURIComponent(planId)}/import`);
  await page.waitFor(`Boolean(document.querySelector('[data-testid="import-page"]'))`, '导入行程页');
  const injected = await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="import-file"]');
    if (!input) return { ok: false, reason: 'missing import-file input' };
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(sampleJson)}], 'reference-sample.json', { type: 'application/json' }));
    Object.defineProperty(input, 'files', { configurable: true, value: transfer.files });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, size: transfer.files[0]?.size ?? 0 };
  })()`);
  if (!injected?.ok) throw new Error(`无法注入导入样例：${JSON.stringify(injected)}`);

  await page.waitFor(`(() => {
    const button = document.querySelector('[data-testid="inbox-adopt"]');
    if (!button || button.disabled) return false;
    const text = (button.textContent || '').trim();
    return text.includes('确认导入') || text.includes('重试采纳');
  })()`, '导入识别完成并可确认导入', 120000);

  const deadline = Date.now() + 60000;
  let imported = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate(`(() => ({
      hash: window.location.hash,
      hasAdopt: Boolean(document.querySelector('[data-testid="inbox-adopt"]')),
    }))()`);
    if (state.hash.includes('/itinerary') && !state.hasAdopt) {
      imported = true;
      break;
    }
    if (state.hasAdopt) {
      await page
        .evaluate(`(() => {
          const button = document.querySelector('[data-testid="inbox-adopt"]');
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()`)
        .catch(() => false);
    }
    await sleep(400);
  }
  if (!imported) throw new Error(`导入确认未进入行程页：${await page.bodyText()}`);
  await page.waitFor(`Boolean(document.querySelector('[data-testid="detail-tabs"]'))`, '行程详情页 Tabs');
  await page.waitFor(`Boolean(document.querySelector('.trip-render-host')) || (document.body?.innerText ?? '').includes('每日行程')`, '行程渲染完成');
  return { planId, title };
}

async function runLayoutChecks(serial, page, results) {
  const record = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) throw new Error(`检查失败：${name} ${detail}`);
  };

  // 竖屏基线布局
  setRotation(serial, 0);
  await page.waitFor(`window.innerWidth < window.innerHeight`, '竖屏', 20000);
  await sleep(600);
  const portrait = await page.layoutMetrics();
  record(
    '竖屏无横向溢出',
    portrait.scrollWidth <= portrait.vw + 1,
    `viewport=${portrait.vw}x${portrait.vh} scrollWidth=${portrait.scrollWidth}`,
  );
  record(
    '竖屏顶栏预留顶部安全区',
    Boolean(portrait.topbar) && portrait.topbar.paddingTop >= 24,
    `topbar paddingTop=${portrait.topbar?.paddingTop ?? 'n/a'}px height=${portrait.topbar?.height ?? 'n/a'}px`,
  );
  record(
    '竖屏底部导航预留底部安全区',
    Boolean(portrait.tabbar) && portrait.tabbar.display !== 'none' && portrait.tabbar.paddingBottom >= 16,
    `tabbar paddingBottom=${portrait.tabbar?.paddingBottom ?? 'n/a'}px bottom=${portrait.tabbar?.bottom ?? 'n/a'}`,
  );
  record(
    '竖屏触控目标不小于 44px',
    portrait.targetCount > 0 && portrait.under44.length === 0,
    portrait.under44.length === 0
      ? `checked=${portrait.targetCount}`
      : JSON.stringify(portrait.under44.slice(0, 6)),
  );

  // 地图降级：窄屏打开全屏地图浮层，无外部地图凭证/外链脚本时渲染示意图
  const mapTriggered = await page.evaluate(`(() => {
    const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '地图');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!mapTriggered) throw new Error('行程页找不到可点击的「地图」入口');
  await page.waitFor(
    `(() => {
      const overlay = document.querySelector('[data-testid="trip-map-overlay"]');
      const degraded = overlay?.querySelector('.ta-map-degraded');
      const sketch = overlay?.querySelector('[data-testid="map-sketch"]');
      if (!degraded || !sketch) return false;
      const rect = degraded.getBoundingClientRect();
      return rect.width > 100 && rect.height > 100;
    })()`,
    '地图浮层示意图降级完成',
    20000,
  );
  const mapState = await page.evaluate(`(() => {
    const overlay = document.querySelector('[data-testid="trip-map-overlay"]');
    const degraded = overlay?.querySelector('.ta-map-degraded');
    const sketch = overlay?.querySelector('[data-testid="map-sketch"]');
    const external = [...document.querySelectorAll('script[src]')]
      .map((el) => el.getAttribute('src') || '')
      .filter((src) => /amap|qq\\.com|openstreetmap/i.test(src));
    const overlayRect = overlay?.getBoundingClientRect();
    return {
      degraded: Boolean(degraded),
      sketch: Boolean(sketch),
      visible:
        Boolean(overlayRect) &&
        overlayRect.width >= window.innerWidth - 1 &&
        overlayRect.height >= window.innerHeight - 1 &&
        (degraded?.getBoundingClientRect().width ?? 0) > 100,
      label: (degraded?.querySelector('.ta-sketch__legend')?.textContent || degraded?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      external,
    };
  })()`);
  record(
    '地图降级为示意图且无外链地图脚本',
    mapState.degraded && mapState.sketch && mapState.visible && mapState.external.length === 0,
    `label=${mapState.label || 'n/a'} external=${JSON.stringify(mapState.external)}`,
  );
  const overlayMetrics = await page.layoutMetrics();
  record(
    '地图浮层触控目标不小于 44px',
    overlayMetrics.targetCount > 0 && overlayMetrics.under44.length === 0,
    overlayMetrics.under44.length === 0
      ? `checked=${overlayMetrics.targetCount}`
      : JSON.stringify(overlayMetrics.under44.slice(0, 6)),
  );
  await page.clickSelector('[data-testid="trip-map-close"]');
  await page.waitFor(`!document.querySelector('[data-testid="trip-map-overlay"]')`, '关闭地图浮层', 10000);

  // 横屏
  setRotation(serial, 1);
  await page.waitFor(`window.innerWidth > window.innerHeight`, '横屏', 20000);
  await sleep(700);
  const landscape = await page.layoutMetrics();
  record(
    '横屏无横向溢出',
    landscape.scrollWidth <= landscape.vw + 1,
    `viewport=${landscape.vw}x${landscape.vh} scrollWidth=${landscape.scrollWidth}`,
  );
  record(
    '横屏顶栏预留顶部与侧边安全区',
    Boolean(landscape.topbar) && landscape.topbar.paddingTop >= 24 && landscape.topbar.paddingLeft >= 24,
    `paddingTop=${landscape.topbar?.paddingTop ?? 'n/a'}px paddingLeft=${landscape.topbar?.paddingLeft ?? 'n/a'}px`,
  );
  record(
    '横屏触控目标不小于 44px',
    landscape.targetCount > 0 && landscape.under44.length === 0,
    landscape.under44.length === 0
      ? `checked=${landscape.targetCount}`
      : JSON.stringify(landscape.under44.slice(0, 6)),
  );

  // 恢复竖屏并测试键盘
  setRotation(serial, 0);
  await page.waitFor(`window.innerWidth < window.innerHeight`, '恢复竖屏', 20000);
  await page.navigateHash('#/settings');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="settings-page"]'))`, '设置页');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="workspace-name-input"]'))`, '空间名称输入框');
  setShowIme(serial, true);
  await sleep(500);
  const beforeKeyboard = await page.evaluate(`({
    innerHeight: window.innerHeight,
    visualHeight: window.visualViewport?.height ?? window.innerHeight,
  })`);
  const center = await tapSelectorCenter(page, '[data-testid="workspace-name-input"]');
  if (!center) throw new Error('找不到空间名称输入框位置');
  adb(serial, ['shell', 'input', 'tap', String(Math.round(center.x)), String(Math.round(center.y))]);
  await page.waitFor(
    `Boolean(document.activeElement && document.activeElement.getAttribute('data-testid') === 'workspace-name-input')`,
    '输入框获得焦点',
    10000,
  );
  await page.waitFor(
    `(window.visualViewport?.height ?? window.innerHeight) < ${Math.round(beforeKeyboard.innerHeight - 100)}`,
    '软键盘弹出并压缩可视区域',
    15000,
  );
  const keyboard = await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="workspace-name-input"]');
    const rect = input.getBoundingClientRect();
    const viewport = window.visualViewport;
    return {
      innerHeight: window.innerHeight,
      visualHeight: Math.round((viewport?.height ?? window.innerHeight) * 10) / 10,
      offsetTop: Math.round((viewport?.offsetTop ?? 0) * 10) / 10,
      inputTop: Math.round(rect.top * 10) / 10,
      inputBottom: Math.round(rect.bottom * 10) / 10,
    };
  })()`);
  record(
    '软键盘弹出时输入框仍在可视区域内',
    keyboard.inputTop >= 0 &&
      keyboard.inputBottom <= keyboard.offsetTop + keyboard.visualHeight + 1,
    JSON.stringify(keyboard),
  );
  adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
  await page.waitFor(
    `(window.visualViewport?.height ?? window.innerHeight) >= ${Math.round(beforeKeyboard.innerHeight - 20)}`,
    '收起软键盘后可视区域恢复',
    15000,
  );
  const restored = await page.evaluate(`({
    innerHeight: window.innerHeight,
    visualHeight: Math.round((window.visualViewport?.height ?? window.innerHeight) * 10) / 10,
  })`);
  record('收起软键盘后布局恢复', restored.visualHeight >= beforeKeyboard.innerHeight - 20, JSON.stringify({ beforeKeyboard, restored }));
  setShowIme(serial, false);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const results = [];
  let cdp;
  let keyboardChanged = false;
  try {
    const qemu = adb(options.serial, ['shell', 'getprop', 'ro.kernel.qemu']).trim();
    if (qemu !== '1') throw new Error(`布局冒烟仅允许在模拟器运行，当前设备 ${options.serial} ro.kernel.qemu=${qemu || '空'}`);

    console.log(`[1/3] 启动应用并连接 WebView（${options.serial} :${options.port}）`);
    const launched = await launchAndConnect(options.serial, options.port, options);
    cdp = launched.cdp;
    const page = createPage(cdp);
    await page.waitFor(`document.readyState === 'complete'`, '页面加载完成', 60000);
    await page.waitFor(
      `Boolean(document.querySelector('.ta-shell')) || (document.body?.innerText ?? '').includes('我的旅行计划')`,
      '共享 UI 壳层渲染',
      60000,
    );

    console.log('[2/3] 创建计划并导入样例行程（用于行程页与地图降级检查）');
    const imported = await createPlanAndImport(page);
    console.log(`      计划=${imported.planId} 标题=${imported.title}`);

    console.log('[3/3] 执行竖屏 / 横屏 / 触控 / 地图降级 / 键盘布局检查');
    keyboardChanged = true;
    await runLayoutChecks(options.serial, page, results);
    keyboardChanged = false;

    console.log(`\n全部通过：${results.length} 项布局检查`);
  } finally {
    try {
      setRotation(options.serial, 0);
    } catch {
      // 恢复旋转失败不覆盖主错误。
    }
    if (keyboardChanged) {
      try {
        setShowIme(options.serial, false);
      } catch {
        // 恢复输入法设置失败不覆盖主错误。
      }
    }
    try {
      cdp?.close();
    } catch {
      // 关闭调试连接失败可忽略。
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
