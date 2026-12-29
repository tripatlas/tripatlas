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
 * 真机需要显式传入 `--allow-real-device`。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertSmokeDeviceAllowed } from './smokeDeviceGuard.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..', '..');
const PACKAGE_NAME = 'com.tripatlas.app';
const MAIN_ACTIVITY = `${PACKAGE_NAME}/.MainActivity`;
const SAMPLE_PATH = resolve(scriptDir, 'import-sample.json');

const adbBin =
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
    ? join(
        process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT,
        'platform-tools',
        process.platform === 'win32' ? 'adb.exe' : 'adb',
      )
    : 'adb';

export function parseArgs(argv) {
  const options = {
    serial: 'emulator-5554',
    port: 9222,
    apk: resolve(repoRoot, 'apps', 'mobile', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
    install: false,
    clear: false,
    allowRealDevice: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--serial') options.serial = argv[++i];
    else if (arg === '--port') options.port = Number(argv[++i]);
    else if (arg === '--apk') options.apk = resolve(argv[++i]);
    else if (arg === '--install') options.install = true;
    else if (arg === '--clear') options.clear = true;
    else if (arg === '--allow-real-device') options.allowRealDevice = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/layout-smoke.mjs [--serial emulator-5554] [--port 9222] [--apk <path>] [--install] [--clear] [--allow-real-device]',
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
  return { evaluate, send, close: () => ws.close() };
}

function requireSmokeDevice(serial, allowRealDevice, action) {
  const qemu = adb(serial, ['shell', 'getprop', 'ro.kernel.qemu']).trim();
  assertSmokeDeviceAllowed({ serial, qemu, allowRealDevice, action });
}

async function launchAndConnect(serial, port, options) {
  requireSmokeDevice(serial, options.allowRealDevice === true, '布局冒烟安装、清空与应用写入');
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
  const send = (method, params) => cdp.send(method, params);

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

  async function setViewport(width, height) {
    const dpr = Number(await evaluate('window.devicePixelRatio')) || 1;
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
    });
  }

  async function clearViewport() {
    await send('Emulation.clearDeviceMetricsOverride', {});
  }

  async function layoutMetrics() {
    return evaluate(`(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dpr = window.devicePixelRatio;
      const round = (value) => Math.round(value * 10) / 10;
      const isVisible = (el) => {
        if (!el) return false;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
      };
      const labelOf = (el) => (el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 60);
      const rectOf = (el) => {
        const r = el.getBoundingClientRect();
        return { top: round(r.top), bottom: round(r.bottom), left: round(r.left), right: round(r.right), width: round(r.width), height: round(r.height) };
      };
      const boxOf = (el) => {
        if (!el || !isVisible(el)) return null;
        const style = getComputedStyle(el);
        return {
          ...rectOf(el),
          label: labelOf(el),
          display: style.display,
          paddingTop: parseFloat(style.paddingTop) || 0,
          paddingBottom: parseFloat(style.paddingBottom) || 0,
          paddingLeft: parseFloat(style.paddingLeft) || 0,
          paddingRight: parseFloat(style.paddingRight) || 0,
          overflowY: style.overflowY,
          inert: el.hasAttribute('inert'),
        };
      };
      const controlBox = (selector) => {
        const el = document.querySelector(selector);
        return el && isVisible(el) ? { ...rectOf(el), label: labelOf(el), disabled: Boolean(el.disabled) } : null;
      };
      const globalTopbar = document.querySelector('.ta-topbar');
      const globalTabbar = document.querySelector('.ta-tabbar');
      const globalNav = document.querySelector('.ta-nav');
      const mobileTopbar = document.querySelector('.ta-plan-topbar');
      const desktopHeader = document.querySelector('.ta-plan-header');
      const headerRow = document.querySelector('.ta-plan-header__row');
      const planBottombar = document.querySelector('.ta-plan-bottombar');
      const workspaceHeader = document.querySelector('[data-testid="plan-workspace-header"]');
      const moreEl = document.querySelector('[data-testid="detail-more"]');
      const menuEl = document.querySelector('[data-testid="detail-more-menu"]');
      const targetSelector = '.MuiButtonBase-root, button, [role="button"]:not(.spot-link), .ta-tabbar a, a.ta-nav__item, a.ta-plan-nav__item, .ta-plan-tab, .ta-plan-back, [data-testid="admin-entry"]';
      // 触控目标按"真实可点区域"计算：紧凑视觉按钮（32px 等）用绝对定位的 ::before/::after
      // 透明热区向外扩展到 ≥44px（伪元素属于按钮自身，点它等同点按钮），这里把外扩并集纳入测量。
      const hitBox = (el) => {
        const r = el.getBoundingClientRect();
        let left = r.left;
        let top = r.top;
        let right = r.right;
        let bottom = r.bottom;
        for (const pseudo of ['::before', '::after']) {
          const style = getComputedStyle(el, pseudo);
          if (!style || style.content === 'none' || style.content === 'normal') continue;
          if (style.position !== 'absolute' || style.display === 'none' || style.visibility === 'hidden') continue;
          if (style.pointerEvents === 'none') continue;
          const insetTop = parseFloat(style.top);
          const insetRight = parseFloat(style.right);
          const insetBottom = parseFloat(style.bottom);
          const insetLeft = parseFloat(style.left);
          if (![insetTop, insetRight, insetBottom, insetLeft].every(Number.isFinite)) continue;
          // inset 为负值时向外扩展（如 inset:-6px 表示四边各扩 6px）。
          left = Math.min(left, r.left + insetLeft);
          top = Math.min(top, r.top + insetTop);
          right = Math.max(right, r.right - insetRight);
          bottom = Math.max(bottom, r.bottom - insetBottom);
        }
        return { width: right - left, height: bottom - top };
      };
      const targets = [...document.querySelectorAll(targetSelector)]
        .filter(isVisible)
        .map((el) => {
          const r = hitBox(el);
          return { label: labelOf(el), width: round(r.width), height: round(r.height) };
        });
      const under44 = targets.filter((item) => item.width < 43.5 || item.height < 43.5);
      const bottomTabs = [...document.querySelectorAll('.ta-plan-bottombar .ta-plan-tab, .ta-plan-nav a.ta-plan-nav__item')]
        .filter(isVisible)
        .map((el) => ({
          testid: el.getAttribute('data-testid') || '',
          label: labelOf(el),
          current: el.getAttribute('aria-current') || '',
          ...rectOf(el),
        }));
      const menuItems = menuEl
        ? [...menuEl.querySelectorAll('.MuiMenuItem-root')]
            .filter(isVisible)
            .map((el) => ({ testid: el.getAttribute('data-testid') || '', label: labelOf(el), ...rectOf(el) }))
        : [];
      const mobileVisible = isVisible(mobileTopbar);
      const desktopVisible = isVisible(desktopHeader);
      return {
        vw,
        vh,
        dpr,
        scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
        hash: window.location.hash,
        topbar: boxOf(globalTopbar),
        tabbar: boxOf(globalTabbar),
        nav: boxOf(globalNav),
        workspaceTopbar: mobileVisible ? boxOf(mobileTopbar) : desktopVisible ? boxOf(desktopHeader) : null,
        workspaceTopbarKind: mobileVisible ? 'mobile' : desktopVisible ? 'desktop' : null,
        workspaceTopbarRow: boxOf(headerRow),
        workspaceHeader: boxOf(workspaceHeader),
        workspaceBottombar: boxOf(planBottombar),
        back: controlBox('[data-testid="workspace-back"]'),
        more: moreEl && isVisible(moreEl)
          ? {
              ...rectOf(moreEl),
              label: labelOf(moreEl),
              ariaLabel: moreEl.getAttribute('aria-label') || '',
              ariaHasPopup: moreEl.getAttribute('aria-haspopup') || '',
              ariaExpanded: moreEl.getAttribute('aria-expanded') || '',
              ariaControls: moreEl.getAttribute('aria-controls') || '',
              disabled: Boolean(moreEl.disabled),
            }
          : null,
        bottomTabs,
        menu: boxOf(menuEl),
        menuItems,
        detailHead: Boolean(document.querySelector('.ta-detailhead')),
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
    setViewport,
    clearViewport,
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
  await page.waitFor(
    `window.location.hash.includes('/itinerary') && Boolean(document.querySelector('[data-testid="plan-workspace"]')) && Boolean(document.querySelector('[data-testid="plan-workspace-header"]')) && Boolean(document.querySelector('[data-testid="detail-tab-itinerary"]'))`,
    '计划行程工作区就绪',
    60000,
  );
  const planId = await page.evaluate(`(() => {
    const match = /plans\\/([^/]+)\\//.exec(window.location.hash);
    return match ? decodeURIComponent(match[1]) : null;
  })()`);
  if (!planId) throw new Error('无法从路由解析计划 ID');

  const sampleJson = readFileSync(SAMPLE_PATH, 'utf8');
  await page.navigateHash(`#/plans/${encodeURIComponent(planId)}/import`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="import-page"]')) && Boolean(document.querySelector('[data-testid="import-input"]'))`,
    '导入行程页',
  );
  await page.fill('[data-testid="import-input"]', sampleJson);
  await page.waitFor(
    `(() => {
      const button = document.querySelector('[data-testid="import-adopt"]');
      const result = document.querySelector('[data-testid="import-result"]');
      if (!button || button.disabled || !result) return false;
      const text = (button.textContent || '').trim();
      return text.includes('确认导入') || text.includes('重试采纳');
    })()`,
    '粘贴 JSON 后校验通过并可确认导入',
    120000,
  );
  await page.clickSelector('[data-testid="import-adopt"]');
  await page.waitFor(
    `window.location.hash.includes('/itinerary') && Boolean(document.querySelector('[data-testid="plan-workspace"]')) && Boolean(document.querySelector('[data-testid="plan-workspace-header"]')) && Boolean(document.querySelector('[data-testid="detail-tab-itinerary"]'))`,
    '导入确认后进入计划行程工作区',
    120000,
  );
  await page.waitFor(`Boolean(document.querySelector('.trip-render-host')) || (document.body?.innerText ?? '').includes('每日行程')`, '行程渲染完成');
  return { planId, title };
}

async function runLayoutChecks(serial, page, results, imported) {
  const record = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) throw new Error(`检查失败：${name} ${detail}`);
  };

  // 竖屏基线布局（计划工作区壳）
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
    '工作区不渲染全局顶栏/底栏与旧页内吸顶头',
    !portrait.topbar && !portrait.tabbar && !portrait.nav && !portrait.detailHead,
    `globalTopbar=${Boolean(portrait.topbar)} globalTabbar=${Boolean(portrait.tabbar)} detailHead=${portrait.detailHead}`,
  );
  record(
    '工作区移动顶栏预留顶部安全区且总高包含安全区',
    Boolean(portrait.workspaceTopbar) &&
      portrait.workspaceTopbarKind === 'mobile' &&
      portrait.workspaceTopbar.paddingTop >= 24 &&
      portrait.workspaceTopbar.height >= 52 + portrait.workspaceTopbar.paddingTop - 1 &&
      portrait.workspaceTopbar.top <= 1,
    `kind=${portrait.workspaceTopbarKind} paddingTop=${portrait.workspaceTopbar?.paddingTop ?? 'n/a'}px height=${portrait.workspaceTopbar?.height ?? 'n/a'}px top=${portrait.workspaceTopbar?.top ?? 'n/a'}px`,
  );
  record(
    '工作区移动底栏预留底部安全区且贴合视口底部',
    Boolean(portrait.workspaceBottombar) &&
      portrait.workspaceBottombar.display !== 'none' &&
      portrait.workspaceBottombar.paddingBottom >= 16 &&
      portrait.workspaceBottombar.height >= 60 + portrait.workspaceBottombar.paddingBottom - 1 &&
      portrait.workspaceBottombar.bottom <= portrait.vh + 1 &&
      portrait.workspaceBottombar.bottom >= portrait.vh - 2,
    `paddingBottom=${portrait.workspaceBottombar?.paddingBottom ?? 'n/a'}px height=${portrait.workspaceBottombar?.height ?? 'n/a'}px bottom=${portrait.workspaceBottombar?.bottom ?? 'n/a'} vh=${portrait.vh}`,
  );
  record(
    '竖屏触控目标不小于 44px',
    portrait.targetCount > 0 && portrait.under44.length === 0,
    portrait.under44.length === 0
      ? `checked=${portrait.targetCount}`
      : JSON.stringify(portrait.under44.slice(0, 6)),
  );
  const expectedBottomTabs = [
    'detail-tab-itinerary',
    'detail-tab-expenses',
    'detail-tab-team',
    'detail-tab-drafts',
  ];
  const bottomTabIds = portrait.bottomTabs.map((item) => item.testid);
  record(
    '工作区返回/更多与底栏分区项触控目标及顺序正确',
    Boolean(portrait.back) &&
      Boolean(portrait.more) &&
      portrait.back.width >= 43.5 &&
      portrait.back.height >= 43.5 &&
      !portrait.back.disabled &&
      portrait.more.width >= 43.5 &&
      portrait.more.height >= 43.5 &&
      !portrait.more.disabled &&
      bottomTabIds.join('|') === expectedBottomTabs.join('|') &&
      portrait.bottomTabs.every(
        (tab) =>
          tab.width >= 43.5 &&
          tab.height >= 43.5 &&
          tab.left >= -0.5 &&
          tab.right <= portrait.vw + 0.5,
      ) &&
      portrait.bottomTabs[0]?.current === 'page',
    JSON.stringify({
      back: portrait.back,
      more: portrait.more ? { ...portrait.more, ariaLabel: undefined } : null,
      tabs: portrait.bottomTabs.map((tab) => ({
        testid: tab.testid,
        width: tab.width,
        height: tab.height,
        current: tab.current,
      })),
    }),
  );
  record(
    '更多菜单初始关闭不渲染菜单项且触发器具备无障碍属性',
    !portrait.menu &&
      portrait.menuItems.length === 0 &&
      Boolean(portrait.more) &&
      portrait.more.ariaLabel === '更多操作' &&
      portrait.more.ariaHasPopup === 'menu' &&
      portrait.more.ariaControls === 'detail-more-menu' &&
      portrait.more.ariaExpanded === 'false',
    JSON.stringify({
      menuOpen: Boolean(portrait.menu),
      itemCount: portrait.menuItems.length,
      more: portrait.more
        ? {
            ariaLabel: portrait.more.ariaLabel,
            ariaHasPopup: portrait.more.ariaHasPopup,
            ariaExpanded: portrait.more.ariaExpanded,
            ariaControls: portrait.more.ariaControls,
          }
        : null,
    }),
  );

  // 打开「更多」菜单：验证菜单项顺序、触控目标、底栏 inert 与遮罩覆盖
  await page.clickSelector('[data-testid="detail-more"]');
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="detail-more-menu"]')) && document.querySelectorAll('[data-testid="detail-more-menu"] .MuiMenuItem-root').length > 0 && Boolean(document.querySelector('.ta-plan-bottombar')?.hasAttribute('inert'))`,
    '更多菜单打开并锁定底栏',
    15000,
  );
  await page.waitFor(
    `(() => {
      const item = document.querySelector('[data-testid="detail-more-menu"] .MuiMenuItem-root');
      if (!item) return false;
      const rect = item.getBoundingClientRect();
      return rect.width >= 43.5 && rect.height >= 43.5;
    })()`,
    '更多菜单动画结束且菜单项触控目标不小于 44px',
    5000,
  );
  const menuMetrics = await page.layoutMetrics();
  const menuCover = await page.evaluate(`(() => {
    const bar = document.querySelector('.ta-plan-bottombar');
    const tab = document.querySelector('.ta-plan-bottombar .ta-plan-tab');
    if (!bar || !tab) return null;
    const rect = tab.getBoundingClientRect();
    const x = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
    const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
    const hit = document.elementFromPoint(x, y);
    const menu = document.querySelector('[data-testid="detail-more-menu"]');
    return {
      hasHit: Boolean(hit),
      hitInsideBar: Boolean(hit && bar.contains(hit)),
      hitInsideMenu: Boolean(hit && menu && menu.contains(hit)),
      barInert: bar.hasAttribute('inert'),
      hitTag: hit ? hit.tagName + '.' + String(hit.className || '') : '',
    };
  })()`);
  const menuItemIds = menuMetrics.menuItems.map((item) => item.testid);
  record(
    '更多菜单项顺序固定、触控目标不小于 44px 且遮罩覆盖底栏',
    Boolean(menuMetrics.menu) &&
      menuItemIds.join('|') ===
        [
          'menu-archives', 'menu-ai-open', 'menu-profile',
          'menu-reuse-route', 'menu-offline-check', 'delete-plan',
        ].join('|') &&
      menuMetrics.menuItems.every((item) => item.width >= 43.5 && item.height >= 43.5) &&
      Boolean(menuMetrics.more) &&
      menuMetrics.more.ariaExpanded === 'true' &&
      Boolean(menuMetrics.workspaceBottombar) &&
      menuMetrics.workspaceBottombar.inert &&
      Boolean(menuCover) &&
      menuCover.hasHit &&
      !menuCover.hitInsideBar &&
      menuCover.barInert,
    JSON.stringify({
      items: menuItemIds,
      sizes: menuMetrics.menuItems.map((item) => ({
        testid: item.testid,
        width: item.width,
        height: item.height,
      })),
      cover: menuCover,
    }),
  );
  await page.evaluate(`(() => {
    const menu = document.querySelector('[data-testid="detail-more-menu"]');
    if (menu) {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return true;
    }
    const backdrop = document.querySelector('.MuiBackdrop-root');
    if (backdrop) {
      backdrop.click();
      return true;
    }
    return false;
  })()`);
  await page.waitFor(`!document.querySelector('[data-testid="detail-more-menu"]')`, '更多菜单关闭', 10000);
  const afterMenu = await page.layoutMetrics();
  record(
    '更多菜单关闭后移除菜单项并恢复底栏可交互',
    afterMenu.menuItems.length === 0 &&
      Boolean(afterMenu.workspaceBottombar) &&
      !afterMenu.workspaceBottombar.inert &&
      Boolean(afterMenu.more) &&
      afterMenu.more.ariaExpanded === 'false',
    JSON.stringify({
      items: afterMenu.menuItems.length,
      inert: afterMenu.workspaceBottombar?.inert ?? null,
      expanded: afterMenu.more?.ariaExpanded ?? '',
    }),
  );

  // 地图浮层：带地图凭证且联网时显示在线地图；无凭证/离线/加载失败时降级为自带示意图（不外链地图脚本）。
  const mapTriggered = await page.evaluate(`(() => {
    const button = document.querySelector('[data-testid="itinerary-map-toggle"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (!mapTriggered) throw new Error('行程页找不到可点击的地图入口');
  await page.waitFor(
    `(() => {
      const overlay = document.querySelector('[data-testid="trip-map-overlay"]');
      if (!overlay) return false;
      const degraded = overlay.querySelector('.ta-map-degraded');
      const sketch = overlay.querySelector('[data-testid="map-sketch"]');
      const sketchRect = sketch?.getBoundingClientRect();
      const sketchReady = Boolean(degraded && sketch && sketchRect.width > 100 && sketchRect.height > 100);
      const online = overlay.querySelector('.amap-container, .ta-mapview__online, .ta-mapview canvas');
      const onlineRect = online?.getBoundingClientRect();
      const onlineReady = Boolean(online && !degraded && onlineRect.width > 100 && onlineRect.height > 100);
      return sketchReady || onlineReady;
    })()`,
    '地图浮层就绪（在线地图或示意图）',
    25000,
  );
  const mapState = await page.evaluate(`(() => {
    const overlay = document.querySelector('[data-testid="trip-map-overlay"]');
    const degraded = overlay?.querySelector('.ta-map-degraded');
    const sketch = overlay?.querySelector('[data-testid="map-sketch"]');
    const online = overlay?.querySelector('.amap-container, .ta-mapview__online, .ta-mapview canvas');
    const onlineRect = online?.getBoundingClientRect();
    const onlineReady = Boolean(online && !degraded && onlineRect.width > 100 && onlineRect.height > 100);
    const sketchReady = Boolean(degraded && sketch);
    const external = [...document.querySelectorAll('script[src]')]
      .map((el) => el.getAttribute('src') || '')
      .filter((src) => /amap|qq\\.com|openstreetmap/i.test(src));
    const overlayRect = overlay?.getBoundingClientRect();
    return {
      online: onlineReady,
      degraded: Boolean(degraded),
      sketch: Boolean(sketch),
      visible:
        Boolean(overlayRect) &&
        overlayRect.width >= window.innerWidth - 1 &&
        overlayRect.height >= window.innerHeight - 1 &&
        (onlineReady || sketchReady),
      label: (degraded?.querySelector('.ta-sketch__legend')?.textContent || degraded?.textContent || '在线地图').replace(/\\s+/g, ' ').trim().slice(0, 80),
      external,
    };
  })()`);
  record(
    mapState.online ? '地图浮层显示在线地图' : '地图降级为示意图且无外链地图脚本',
    mapState.visible &&
      (mapState.online || (mapState.degraded && mapState.sketch && mapState.external.length === 0)),
    `mode=${mapState.online ? 'online' : 'sketch'} label=${mapState.label || 'n/a'} external=${JSON.stringify(mapState.external)}`,
  );
  const mapSafe = await page.evaluate(`(() => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top);visibility:hidden';
    document.body.appendChild(probe);
    const safeTop = probe.getBoundingClientRect().height;
    probe.remove();
    const stage = document.querySelector('.ta-map-overlay__stage')?.getBoundingClientRect();
    const close = document.querySelector('.ta-map-overlay__close')?.getBoundingClientRect();
    return { safeTop, stageTop: stage?.top ?? 0, closeTop: close?.top ?? 0 };
  })()`);
  record(
    '地图浮层避让顶部安全区',
    mapSafe.safeTop <= 1 || (mapSafe.stageTop >= mapSafe.safeTop - 1 && mapSafe.closeTop >= mapSafe.safeTop),
    `safeTop=${mapSafe.safeTop.toFixed(1)} stageTop=${mapSafe.stageTop.toFixed(1)} closeTop=${mapSafe.closeTop.toFixed(1)}`,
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

  // 横屏（桌面形态）
  setRotation(serial, 1);
  await page.waitFor(`window.innerWidth > window.innerHeight`, '横屏', 20000);
  await sleep(700);
  const landscape = await page.layoutMetrics();
  record(
    '横屏无横向溢出',
    landscape.scrollWidth <= landscape.vw + 1,
    `viewport=${landscape.vw}x${landscape.vh} scrollWidth=${landscape.scrollWidth}`,
  );
  const landscapeLeftPad =
    (landscape.workspaceTopbar?.paddingLeft ?? 0) + (landscape.workspaceTopbarRow?.paddingLeft ?? 0);
  const landscapeRightPad =
    (landscape.workspaceTopbar?.paddingRight ?? 0) + (landscape.workspaceTopbarRow?.paddingRight ?? 0);
  record(
    '横屏工作区使用桌面页头与分区链接导航且无底栏',
    Boolean(landscape.workspaceTopbar) &&
      landscape.workspaceTopbarKind === 'desktop' &&
      landscape.workspaceTopbar.height >= 55 &&
      landscapeLeftPad >= 24 &&
      landscapeRightPad >= 24 &&
      !landscape.workspaceBottombar &&
      !landscape.topbar &&
      !landscape.tabbar &&
      landscape.bottomTabs.length === 4 &&
      landscape.bottomTabs.every((item) => item.width >= 43.5 && item.height >= 43.5) &&
      landscape.bottomTabs[0]?.current === 'page',
    JSON.stringify({
      kind: landscape.workspaceTopbarKind,
      height: landscape.workspaceTopbar?.height,
      leftPad: landscapeLeftPad,
      rightPad: landscapeRightPad,
      bottomBar: Boolean(landscape.workspaceBottombar),
      tabs: landscape.bottomTabs.map((tab) => ({
        testid: tab.testid,
        width: tab.width,
        height: tab.height,
        current: tab.current,
      })),
    }),
  );
  record(
    '横屏触控目标不小于 44px',
    landscape.targetCount > 0 && landscape.under44.length === 0,
    landscape.under44.length === 0
      ? `checked=${landscape.targetCount}`
      : JSON.stringify(landscape.under44.slice(0, 6)),
  );

  // 恢复竖屏：在 360×800 下检查专注子页滚动与深链返回
  setRotation(serial, 0);
  await page.waitFor(`window.innerWidth < window.innerHeight`, '恢复竖屏', 20000);
  await page.setViewport(360, 800);
  try {
    await page.waitFor(`window.innerWidth === 360 && window.innerHeight === 800`, '360×800 视口', 10000);
    await sleep(300);

    await page.navigateHash(`#/plans/${encodeURIComponent(imported.planId)}/profile`);
    await page.waitFor(
      `Boolean(document.querySelector('[data-testid="profile-back"]')) && Boolean(document.querySelector('[data-testid="profile-save"]')) && Boolean(document.querySelector('[data-testid="profile-skip"]')) && document.querySelector('[data-testid="profile-title"]')?.value === ${JSON.stringify(imported.title)}`,
      '计划资料页（表单就绪）',
      60000,
    );
    const profileScroll = await page.evaluate(`(() => {
      // 计划资料在工作区子页是模态弹窗（手机全屏），滚动容器为 DialogContent；兼容旧专注壳滚动容器。
      const scroller =
        document.querySelector('.ta-profile-dialog .ta-profile-content') ||
        document.querySelector('.ta-focus-shell > .ta-content');
      if (!scroller) return { found: false, reason: 'missing focus scroll container' };
      const style = getComputedStyle(scroller);
      const save = document.querySelector('[data-testid="profile-save"]');
      const skip = document.querySelector('[data-testid="profile-skip"]');
      if (!save || !skip) return { found: false, reason: 'missing profile buttons' };
      const beforeTop = scroller.scrollTop;
      scroller.scrollTop = scroller.scrollHeight;
      const afterTop = scroller.scrollTop;
      const measure = (el) => {
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(
          Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2)),
          Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2)),
        );
        return {
          top: Math.round(rect.top * 10) / 10,
          bottom: Math.round(rect.bottom * 10) / 10,
          left: Math.round(rect.left * 10) / 10,
          right: Math.round(rect.right * 10) / 10,
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          disabled: Boolean(el.disabled),
          hit: Boolean(hit && (hit === el || el.contains(hit))),
          inViewport:
            rect.top >= -0.5 &&
            rect.bottom <= window.innerHeight + 0.5 &&
            rect.left >= -0.5 &&
            rect.right <= window.innerWidth + 0.5,
        };
      };
      return {
        found: true,
        vw: window.innerWidth,
        vh: window.innerHeight,
        overflowY: style.overflowY,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        scrollTopBefore: beforeTop,
        scrollTopAfter: afterTop,
        save: measure(save),
        skip: measure(skip),
      };
    })()`);
    const profileScrollable =
      profileScroll.found === true &&
      (profileScroll.overflowY === 'auto' || profileScroll.overflowY === 'scroll');
    const profileNeedsScroll =
      profileScroll.found === true && profileScroll.scrollHeight > profileScroll.clientHeight + 2;
    const profileSaveOk =
      profileScroll.found === true &&
      profileScroll.save.inViewport &&
      profileScroll.save.hit &&
      !profileScroll.save.disabled &&
      profileScroll.save.width >= 43.5 &&
      profileScroll.save.height >= 43.5;
    const profileSkipOk =
      profileScroll.found === true &&
      profileScroll.skip.inViewport &&
      profileScroll.skip.hit &&
      !profileScroll.skip.disabled &&
      profileScroll.skip.width >= 43.5 &&
      profileScroll.skip.height >= 43.5;
    record(
      '计划资料页 360×800 可滚到底并露出可点击的保存/跳过按钮',
      profileScrollable &&
        (!profileNeedsScroll || profileScroll.scrollTopAfter > profileScroll.scrollTopBefore) &&
        profileSaveOk &&
        profileSkipOk &&
        profileScroll.vw === 360 &&
        profileScroll.vh === 800,
      JSON.stringify(profileScroll),
    );
    await page.clickSelector('[data-testid="profile-back"]');
    await page.waitFor(
      `window.location.hash.includes('/itinerary') && !document.querySelector('[data-testid="profile-back"]') && Boolean(document.querySelector('[data-testid="plan-workspace"]')) && Boolean(document.querySelector('[data-testid="detail-tab-itinerary"]'))`,
      '资料页深链返回行程工作区',
      30000,
    );
    record('资料页深链返回回落到行程工作区而非退出应用', true, await page.evaluate('window.location.hash'));

    await page.navigateHash(`#/plans/${encodeURIComponent(imported.planId)}/conflicts`);
    await page.waitFor(
      `Boolean(document.querySelector('[data-testid="sync-conflicts-page"]')) && Boolean(document.querySelector('[data-testid="sync-conflicts-back"]'))`,
      '同步冲突页（深链）',
      30000,
    );
    await page.waitFor(
      `Boolean(document.querySelector('[data-testid="sync-conflicts-empty"]')) || document.querySelectorAll('.MuiPaper-root[data-testid^="sync-conflict-"]').length > 0 || Boolean(document.querySelector('[data-testid="sync-conflicts-error"]'))`,
      '冲突页加载完成',
      30000,
    );
    const conflictShell = await page.evaluate(`(() => {
      const scroller = document.querySelector('.ta-focus-shell > .ta-content');
      const style = scroller ? getComputedStyle(scroller) : null;
      const back = document.querySelector('[data-testid="sync-conflicts-back"]');
      const items = [...document.querySelectorAll('.MuiPaper-root[data-testid^="sync-conflict-"]')];
      return {
        hasScroll: Boolean(scroller) && (style.overflowY === 'auto' || style.overflowY === 'scroll'),
        overflowY: style?.overflowY ?? '',
        backVisible: Boolean(back && back.getBoundingClientRect().width > 0),
        empty: Boolean(document.querySelector('[data-testid="sync-conflicts-empty"]')),
        items: items.length,
      };
    })()`);
    record(
      '冲突页专注壳使用普通滚动容器且保留返回控件',
      conflictShell.hasScroll && conflictShell.backVisible,
      JSON.stringify(conflictShell),
    );
    await page.clickSelector('[data-testid="sync-conflicts-back"]');
    await page.waitFor(
      `window.location.hash.includes('/itinerary') && !document.querySelector('[data-testid="sync-conflicts-page"]') && Boolean(document.querySelector('[data-testid="detail-tab-itinerary"]'))`,
      '冲突页深链返回行程工作区',
      30000,
    );
    record('冲突页深链返回回落到行程工作区而非退出应用', true, await page.evaluate('window.location.hash'));

    await page.navigateHash(`#/plans/${encodeURIComponent(imported.planId)}/unknown-section`);
    await page.waitFor(
      `window.location.hash.includes('/itinerary') && Boolean(document.querySelector('[data-testid="plan-workspace"]')) && Boolean(document.querySelector('[data-testid="detail-tab-itinerary"]'))`,
      '未知分区深链归位到行程工作区',
      30000,
    );
    record('工作区未知子路径深链归位到行程分区', true, await page.evaluate('window.location.hash'));

    await page.navigateHash(`#/plans/${encodeURIComponent(imported.planId)}/import`);
    await page.waitFor(
      `Boolean(document.querySelector('[data-testid="import-page"]')) && Boolean(document.querySelector('.ta-tabbar a'))`,
      '导入页（全局壳）',
      30000,
    );
    const importShell = await page.evaluate(`(() => ({
      hasGlobalTabbar: Boolean(document.querySelector('.ta-tabbar a')),
      hasWorkspace: Boolean(document.querySelector('[data-testid="plan-workspace"]')),
      hasImportBack: Boolean(document.querySelector('[data-testid="import-back"]')),
    }))()`);
    record(
      '导入页属于全局壳并保留返回控件',
      importShell.hasGlobalTabbar && !importShell.hasWorkspace && importShell.hasImportBack,
      JSON.stringify(importShell),
    );
    await page.clickSelector('[data-testid="import-back"]');
    await page.waitFor(
      `window.location.hash.includes('/templates') && !document.querySelector('[data-testid="import-page"]')`,
      '导入页深链返回生成行程页',
      30000,
    );
    record('导入页深链返回不退出应用并回到生成行程页', true, await page.evaluate('window.location.hash'));
  } finally {
    try {
      await page.clearViewport();
    } catch {
      // 恢复视口失败不覆盖主错误。
    }
  }

  // 键盘测试（设置页）
  setRotation(serial, 0);
  await page.navigateHash('#/settings');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="settings-page"]'))`, '设置页');
  await page.waitFor(`Boolean(document.querySelector('[data-testid="workspace-name-input"]'))`, '空间名称输入框');
  const settingsHashBeforeBack = await page.evaluate('window.location.hash');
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
  // Android 动画中布局视口和 visualViewport 可能先后缩小，过渡帧会重复扣除键盘高度。
  // 只按视口稳定性决定采样时机，不以输入框是否可见为重试条件。
  const keyboard = await page.evaluate(`(async () => {
    const size = () => [innerHeight, window.visualViewport?.height, window.visualViewport?.offsetTop].join(':');
    const deadline = performance.now() + 3000;
    let previous = size();
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const current = size();
      if (current === previous) break;
      if (performance.now() >= deadline) throw new Error('键盘弹出后视口未稳定');
      previous = current;
    }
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
    keyboard.visualHeight < beforeKeyboard.innerHeight - 100 &&
      keyboard.inputTop >= keyboard.offsetTop &&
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
    hash: window.location.hash,
    hasSettings: Boolean(document.querySelector('[data-testid="settings-page"]')),
    keyboardOpen: document.body.dataset.keyboardOpen === 'true',
  })`);
  record(
    '键盘打开时 Back 只收键盘不离开当前页',
    restored.hasSettings && restored.hash === settingsHashBeforeBack && !restored.keyboardOpen,
    JSON.stringify({ before: settingsHashBeforeBack, after: restored }),
  );
  record('收起软键盘后布局恢复', restored.visualHeight >= beforeKeyboard.innerHeight - 20, JSON.stringify({ beforeKeyboard, restored }));
  setShowIme(serial, false);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const results = [];
  let cdp;
  let keyboardChanged = false;
  let launched = false;
  try {
    console.log(`[1/3] 启动应用并连接 WebView（${options.serial} :${options.port}）`);
    const connected = await launchAndConnect(options.serial, options.port, options);
    launched = true;
    cdp = connected.cdp;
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
    await runLayoutChecks(options.serial, page, results, imported);
    keyboardChanged = false;

    console.log(`\n全部通过：${results.length} 项布局检查`);
  } finally {
    if (launched) {
      try {
        setRotation(options.serial, 0);
      } catch {
        // 恢复旋转失败不覆盖主错误。
      }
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
