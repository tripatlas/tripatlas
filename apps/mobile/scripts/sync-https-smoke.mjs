/**
 * 双端 HTTPS 同步设备冒烟（本机模拟器 + 可配置 HTTPS 测试服务端）。
 *
 * 覆盖：登录不改远端 → 首次绑定预览/确认与确认要点 → 第二端换机预览拉取 →
 * 预览过期（409）自动重预览 → 双端一致 → 断网本地修改后恢复收敛 →
 * 双端并发修改冲突可见且在界面选择候选解决 → 解绑后本地仍可用且远端保留 →
 * 备份恢复后为未绑定空间。
 *
 * 测试服务器地址只通过脚本参数传给模拟器界面，不写入正式包或源码常量。
 * 冒烟默认只允许在模拟器执行安装、清空、写入等操作；真机需显式传入 `--allow-real-device`。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { startTestHttpsServer } from './sync-https-server.mjs';
import { SMOKE_SELECTORS as SEL } from './smokeSelectors.mjs';
import { assertSmokeDeviceAllowed } from './smokeDeviceGuard.mjs';

function js(selector) {
  return JSON.stringify(selector);
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..', '..');
const PACKAGE_NAME = 'com.tripatlas.app';
const MAIN_ACTIVITY = `${PACKAGE_NAME}/.MainActivity`;

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export function parseArgs(argv) {
  const options = {
    serialA: 'emulator-5554',
    serialB: 'emulator-5556',
    portA: 9222,
    portB: 9223,
    apk: resolve(repoRoot, 'apps', 'mobile', 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
    install: false,
    clear: false,
    allowRealDevice: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--serial-a') options.serialA = argv[++i];
    else if (arg === '--serial-b') options.serialB = argv[++i];
    else if (arg === '--port-a') options.portA = Number(argv[++i]);
    else if (arg === '--port-b') options.portB = Number(argv[++i]);
    else if (arg === '--apk') options.apk = resolve(argv[++i]);
    else if (arg === '--install') options.install = true;
    else if (arg === '--clear') options.clear = true;
    else if (arg === '--interrupt-cleanup') options.interruptCleanup = true;
    else if (arg === '--invite') options.invite = true;
    else if (arg === '--allow-real-device') options.allowRealDevice = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/sync-https-smoke.mjs [--serial-a <id>] [--serial-b <id>] [--port-a 9222] [--port-b 9223] [--apk <path>] [--install] [--clear] [--interrupt-cleanup | --invite] [--allow-real-device]');
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

const adbBin =
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
    ? join(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
    : 'adb';

function adb(serial, args, timeout = 120000) {
  const result = spawnSync(adbBin, ['-s', serial, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`adb ${args.join(' ')} 失败（${result.status}）：${(result.stderr || result.stdout || '').trim().slice(0, 500)}`);
  }
  return result.stdout ?? '';
}

function requireSmokeDevice(serial, allowRealDevice, action) {
  const qemu = adb(serial, ['shell', 'getprop', 'ro.kernel.qemu']).trim();
  assertSmokeDeviceAllowed({ serial, qemu, allowRealDevice, action });
}

function findAndroidNodeCenter(xml, resourceId) {
  for (const match of xml.matchAll(/<node\b[^>]*\/?>/g)) {
    const tag = match[0];
    if (!tag.includes(`resource-id="${resourceId}"`)) continue;
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
    if (!bounds) continue;
    return {
      x: Math.round((Number(bounds[1]) + Number(bounds[3])) / 2),
      y: Math.round((Number(bounds[2]) + Number(bounds[4])) / 2),
    };
  }
  return null;
}

function findAndroidTextNodeCenter(xml, text) {
  for (const match of xml.matchAll(/<node\b[^>]*\/?>/g)) {
    const tag = match[0];
    if (!tag.includes(`text="${text}"`) && !tag.includes(`content-desc="${text}"`)) continue;
    const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
    if (!bounds) continue;
    const [, x1, y1, x2, y2] = bounds;
    return {
      x: Math.round((Number(x1) + Number(x2)) / 2),
      y: Math.round((Number(y1) + Number(y2)) / 2),
    };
  }
  return null;
}

async function waitForAndroidTextNode(serial, text, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  const dumpPath = '/sdcard/tripatlas-sync-smoke-restore-ui.xml';
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      adb(serial, ['shell', 'rm', '-f', dumpPath], 10000);
      const dumped = adb(serial, ['shell', 'uiautomator', 'dump', dumpPath], 15000);
      if (dumped.includes('dumped to')) {
        const xml = adb(serial, ['exec-out', 'cat', dumpPath], 10000);
        const center = findAndroidTextNodeCenter(xml, text);
        if (center) return center;
      }
    } catch (cause) {
      lastError = cause;
    }
    await sleep(600);
  }
  throw new Error(
    `[${serial}] 等待系统界面文本超时：${text}${lastError ? ` (${lastError.message})` : ''}`,
  );
}

async function waitForAndroidNode(serial, resourceId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  const dumpPath = '/sdcard/tripatlas-sync-smoke-ui.xml';
  while (Date.now() < deadline) {
    try {
      adb(serial, ['shell', 'rm', '-f', dumpPath], 10000);
      const dumped = adb(serial, ['shell', 'uiautomator', 'dump', dumpPath], 15000);
      if (dumped.includes('dumped to')) {
        const xml = adb(serial, ['exec-out', 'cat', dumpPath], 10000);
        const center = findAndroidNodeCenter(xml, resourceId);
        if (center) return center;
      }
    } catch {
      // DocumentsUI 切换过程中可能短暂无法 dump，继续轮询。
    }
    await sleep(600);
  }
  throw new Error(`[${serial}] 等待系统界面节点超时：${resourceId}`);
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

async function connectCdp(port, evaluateTimeoutMs = 60000) {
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

function queryServer(server, sql, params = []) {
  const db = new DatabaseSync(server.dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

async function waitForServer(predicate, description, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = predicate();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(400);
  }
  throw new Error(`等待服务端状态超时：${description}（最后结果：${last instanceof Error ? last.message : JSON.stringify(last)}）`);
}

function createDeviceDriver(serial, port, cdp, name, allowRealDevice = false) {
  const evaluate = (expression) => cdp.evaluate(expression);

  async function waitFor(expression, description, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await evaluate(`(() => { try { return (${expression}); } catch (error) { return null; } })()`);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      await sleep(300);
    }
    const body = await evaluate('document.body?.innerText ?? ""').catch(() => '');
    throw new Error(`[${name}] 等待超时：${description}\n页面：${String(body).slice(0, 1200)}`);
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
      const clicked = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el || el.disabled) return false; el.click(); return true; })()`);
      if (clicked) return true;
      await sleep(250);
    }
    throw new Error(`[${name}] 无法点击元素 ${selector}\n页面：${(await bodyText()).slice(0, 800)}`);
  }

  async function clickTestIdBeforeReturn(testId, timeoutMs = 30000) {
    const selector = `[data-testid="${testId}"]`;
    await waitFor(
      `(() => { const el = document.querySelector(${js(selector)}); return Boolean(el) && !el.disabled; })()`,
      `返回控件 ${testId}`,
      timeoutMs,
    );
    await clickSelector(selector);
    await waitFor(`Boolean(document.querySelector(${js(selector)})) === false`, `离开 ${testId} 所在页面`, timeoutMs);
    await sleep(300);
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
    if (!filled) throw new Error(`[${name}] 找不到输入框 ${selector}`);
  }

  async function getText(selector) {
    return String((await evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)) ?? '');
  }

  /** 回到全局壳（含全局底栏与个人入口）；返回控件一律按 testid 定位，不依赖「返回」文字。 */
  async function ensureNav() {
    const deadline = Date.now() + 25000;
    let inGlobal = false;
    while (Date.now() < deadline) {
      inGlobal = await evaluate(
        `Boolean([...document.querySelectorAll(${js(`${SEL.tabbar} a`)})].find((a) => (a.textContent || '').trim() === '我的计划')) && Boolean(document.querySelector(${js(SEL.currentUser)}))`,
      );
      if (inGlobal) return;
      const clicked = await evaluate(`(() => {
        const ids = ${JSON.stringify([
          'workspace-back',
          'profile-back',
          'sync-conflicts-back',
          'archive-preview-back',
          'draft-workspace-back',
          'import-back',
          'plan-no-access-back',
        ])};
        for (const id of ids) {
          const el = document.querySelector('[data-testid="' + id + '"]');
          if (el && !el.disabled) {
            el.click();
            return id;
          }
        }
        return '';
      })()`);
      await sleep(clicked ? 350 : 250);
    }
    if (!inGlobal) {
      throw new Error(`[${name}] 无法回到全局壳\n页面：${(await bodyText()).slice(0, 800)}`);
    }
  }

  async function gotoTab(label) {
    await ensureNav();
    if (label === '设置') {
      const clicked = await evaluate(`(() => {
        const el = document.querySelector(${js(SEL.currentUser)});
        if (!el || el.disabled) return false;
        el.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`[${name}] 找不到全局壳个人/设置入口（current-user）`);
    } else {
      const clicked = await evaluate(`(() => {
        const a = [...document.querySelectorAll(${js(`${SEL.tabbar} a`)})].find((el) => (el.textContent || '').trim() === ${JSON.stringify(label)});
        if (!a) return false;
        a.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`[${name}] 找不到底部导航「${label}」`);
    }
    await sleep(500);
  }

  async function gotoPlans() {
    await gotoTab('我的计划');
    await waitFor(
      `document.querySelector(${js(SEL.pageTitle)})?.textContent?.trim() === '我的旅行计划' &&
       (Boolean(document.querySelector(${js(SEL.planTitle)})) ||
         Boolean(document.querySelector('[data-testid="empty-state"]')?.textContent?.includes('还没有旅行计划')))`,
      '计划列表已加载（计划卡片或空状态）',
    );
  }

  /** 打开同步中心：设置页（本地档案）或账号页（账号档案）都经全局壳个人入口进入。 */
  async function gotoSettings() {
    await ensureNav();
    if (!(await evaluate(`Boolean(document.querySelector(${js(SEL.syncPanel)}))`))) {
      await gotoTab('设置');
    }
    await waitFor(`Boolean(document.querySelector(${js(SEL.syncPanel)}))`, '同步中心面板');
  }

  /** 进入本机空间与备份设置页（账号模式下先经个人管理页的二级入口）。 */
  async function gotoLocalSettings() {
    await ensureNav();
    if (!(await evaluate(`Boolean(document.querySelector(${js(SEL.settingsPage)}))`))) {
      if (await evaluate(`Boolean(document.querySelector(${js(SEL.accountPage)}))`)) {
        await waitFor(`Boolean(document.querySelector(${js(SEL.accountSettingsLink)}))`, '个人管理页本机数据入口');
        await clickSelector(SEL.accountSettingsLink);
        await sleep(500);
      } else {
        await gotoTab('设置');
      }
    }
    if (await evaluate(`Boolean(document.querySelector(${js(SEL.accountPage)}))`)) {
      await waitFor(`Boolean(document.querySelector(${js(SEL.accountSettingsLink)}))`, '个人管理页本机数据入口');
      await clickSelector(SEL.accountSettingsLink);
      await sleep(500);
    }
    await waitFor(`Boolean(document.querySelector(${js(SEL.settingsPage)}))`, '本机空间与备份设置页');
  }

  async function leaveConflicts() {
    if (!(await evaluate(`Boolean(document.querySelector(${js(SEL.syncConflictsPage)}))`))) return;
    await clickTestIdBeforeReturn('sync-conflicts-back');
  }

  async function openSyncCenter() {
    if (await evaluate(`Boolean(document.querySelector(${js(SEL.syncPanel)}))`)) return;
    if (await evaluate(`Boolean(document.querySelector(${js(SEL.syncConflictsPage)}))`)) {
      await leaveConflicts();
    }
    if (!(await evaluate(`Boolean(document.querySelector(${js(SEL.syncPanel)}))`))) {
      await gotoSettings();
    }
    await waitFor(`Boolean(document.querySelector(${js(SEL.syncPanel)}))`, '同步面板');
  }

  async function closeOverlays() {
    await ensureNav();
  }

  async function openPlanListAndRead() {
    await gotoPlans();
    return evaluate(`[...document.querySelectorAll(${js(SEL.planTitle)})].map((el) => (el.textContent || '').trim())`);
  }

  async function waitPlanTitle(expected, timeoutMs = 60000) {
    await gotoPlans();
    const deadline = Date.now() + timeoutMs;
    let titles = [];
    while (Date.now() < deadline) {
      titles = await evaluate(`[...document.querySelectorAll(${js(SEL.planTitle)})].map((el) => (el.textContent || '').trim())`);
      if (Array.isArray(titles) && titles.includes(expected)) return titles;
      await sleep(400);
    }
    throw new Error(`[${name}] 计划列表未出现「${expected}」（当前：${JSON.stringify(titles)}）`);
  }

  async function createPlan(title) {
    await gotoPlans();
    await clickSelector(SEL.createPlan);
    await waitFor(`Boolean(document.querySelector(${js(SEL.wizardTitle)}))`, '新建计划表单');
    await fill(SEL.wizardTitle, title);
    await clickSelector(SEL.wizardSubmit);
    await waitFor(
      `document.querySelector(${js(SEL.profileTitle)})?.value === ${JSON.stringify(title)}`,
      '进入计划资料页',
    );
    await clickSelector(SEL.profileSave);
    await waitFor(
      `location.hash.includes('/itinerary') && Boolean(document.querySelector(${js(SEL.workspace)})) && Boolean(document.querySelector(${js(SEL.workspaceHeader)})) && Boolean(document.querySelector(${js(SEL.detailTabItinerary)}))`,
      '保存资料后进入行程工作区',
    );
    await gotoPlans();
    await waitPlanTitle(title);
  }

  async function openPlan(title) {
    await gotoPlans();
    const opened = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('.ta-plancard')];
      const card = cards.find((item) => (item.querySelector(${js(SEL.planTitle)})?.textContent || '').trim() === ${JSON.stringify(title)});
      const button = card?.querySelector(${js(SEL.openItinerary)});
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (!opened) throw new Error(`[${name}] 找不到计划「${title}」`);
    await waitFor(
      `location.hash.includes('/itinerary') && Boolean(document.querySelector(${js(SEL.workspace)})) && Boolean(document.querySelector(${js(SEL.workspaceHeader)})) && Boolean(document.querySelector(${js(SEL.detailTabItinerary)}))`,
      '计划行程工作区',
    );
  }

  async function openPlanProfile(oldTitle) {
    await gotoPlans();
    const dialog = '[data-testid="profile-dialog"]';
    const opened = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('.ta-plancard')];
      const card = cards.find((item) => (item.querySelector(${js(SEL.planTitle)})?.textContent || '').trim() === ${JSON.stringify(oldTitle)});
      const more = card?.querySelector(${js(SEL.planMore)});
      if (!more) return false;
      more.click();
      return true;
    })()`);
    if (!opened) throw new Error(`[${name}] 找不到计划「${oldTitle}」`);
    await waitFor(`Boolean(document.querySelector(${js(SEL.planEditProfile)}))`, '计划更多菜单');
    await clickSelector(SEL.planEditProfile);
    await waitFor(
      `document.querySelector(${js(`${dialog} ${SEL.profileTitle}`)})?.value === ${js(oldTitle)}`,
      '列表中的计划资料弹窗',
    );
    return dialog;
  }

  async function editPlanTitle(oldTitle, newTitle) {
    const dialog = await openPlanProfile(oldTitle);
    await fill(`${dialog} ${SEL.profileTitle}`, newTitle);
    await clickSelector(`${dialog} ${SEL.profileSave}`);
    await waitFor(
      `!document.querySelector(${js(dialog)})`,
      '保存后资料弹窗关闭',
    );
    await waitFor(
      `(() => {
        const titles = [...document.querySelectorAll(${js(SEL.planTitle)})].map((el) => el.textContent?.trim());
        return document.querySelector(${js(SEL.pageTitle)})?.textContent?.trim() === '我的旅行计划' &&
          titles.includes(${js(newTitle)}) && !titles.includes(${js(oldTitle)});
      })()`,
      `留在计划列表并以「${newTitle}」替换「${oldTitle}」`,
    );
  }

  function isSignedInExpression() {
    return `Boolean(document.querySelector(${js(SEL.syncBindBegin)})) || Boolean(document.querySelector(${js(SEL.syncNow)}))`;
  }

  async function connectAndLogin(url, email, password, deviceLabel) {
    await openSyncCenter();
    await waitFor(
      `Boolean(document.querySelector(${js(SEL.syncConnectForm)})) || Boolean(document.querySelector(${js(SEL.syncLoginForm)})) || ${isSignedInExpression()}`,
      '同步连接/登录界面',
    );
    if (await evaluate(`Boolean(document.querySelector(${js(SEL.syncConnectForm)}))`)) {
      await fill(SEL.syncServerUrl, url);
      await clickSelector(SEL.syncConnectSubmit);
      await waitFor(
        `Boolean(document.querySelector(${js(SEL.syncLoginForm)})) || ${isSignedInExpression()}`,
        '连接协商完成后出现登录表单',
        30000,
      );
    }
    if (!(await evaluate(isSignedInExpression()))) {
      await waitFor(
        `(() => { const b = document.querySelector(${js(SEL.syncSigninSubmit)}); return b && !b.disabled; })()`,
        '登录表单可提交',
        30000,
      );
      await fill(SEL.syncEmail, email);
      await fill(SEL.syncPassword, password);
      await evaluate(`(() => {
        const inputs = [...document.querySelectorAll(${js(`${SEL.syncLoginForm} input`)})];
        const el = inputs[2];
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(deviceLabel)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      await clickSelector(SEL.syncSigninSubmit);
      await waitFor(isSignedInExpression(), '登录成功', 30000);
      await waitFor(
        `(document.body.innerText || '').includes('登录成功；绑定前不会上传或合并任何数据')`,
        '登录完成提示',
        30000,
      );
    }
    await sleep(300);
    return bodyText();
  }

  async function beginBindPreview() {
    await openSyncCenter();
    await waitFor(`Boolean(document.querySelector(${js(SEL.syncBindBegin)}))`, '开始绑定预览按钮', 30000);
    await clickSelector(SEL.syncBindBegin);
    await waitFor(
      `(() => {
        const el = document.querySelector(${js(SEL.syncBindPreview)});
        return Boolean(el) && (el.getAttribute('data-preview-hash') || '').length > 0 && Boolean(document.querySelector(${js(SEL.syncBindPreviewStats)}));
      })()`,
      '绑定预览',
      40000,
    );
    const token = String(
      await evaluate(`document.querySelector(${js(SEL.syncBindPreview)})?.getAttribute('data-preview-hash') || ''`),
    ).trim();
    const previewText = String(await getText(SEL.syncBindPreview));
    const stats = String(await getText(SEL.syncBindPreviewStats));
    return { token, text: await bodyText(), previewText, stats, warning: previewText };
  }

  async function confirmBindSuccess() {
    await evaluate(`(() => {
      window.__syncSmokeBindCapture = { result: '', summary: '' };
      const scan = () => {
        const result = document.querySelector(${js(SEL.syncBindResult)});
        const summary = document.querySelector(${js(SEL.syncConnectionSummary)});
        if (result && result.textContent) window.__syncSmokeBindCapture.result = result.textContent;
        if (summary && summary.textContent) window.__syncSmokeBindCapture.summary = summary.textContent;
      };
      scan();
      if (window.__syncSmokeBindObserver) window.__syncSmokeBindObserver.disconnect();
      window.__syncSmokeBindObserver = new MutationObserver(scan);
      window.__syncSmokeBindObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
      return true;
    })()`);
    await clickSelector(SEL.syncBindConfirm);
    const deadline = Date.now() + 180000;
    let sawResult = '';
    let sawBound = false;
    while (Date.now() < deadline) {
      try {
        const state = await evaluate(`(() => {
          const result = document.querySelector(${js(SEL.syncBindResult)});
          const summary = document.querySelector(${js(SEL.syncConnectionSummary)});
          return {
            result: result?.textContent || '',
            summary: summary?.textContent || '',
            captured: window.__syncSmokeBindCapture ?? { result: '', summary: '' },
            panel: Boolean(document.querySelector(${js(SEL.syncPanel)})),
          };
        })()`);
        const mergedResult = state?.result || state?.captured?.result || '';
        const mergedSummary = state?.summary || state?.captured?.summary || '';
        if (mergedResult) sawResult = mergedResult;
        if (mergedSummary.includes('已绑定')) sawBound = true;
        if (
          sawBound &&
          mergedResult.includes('绑定成功') &&
          mergedResult.includes('基线操作')
        ) {
          break;
        }
        if (!state?.panel && state?.captured?.result) break;
        if (!state?.panel && !sawBound) break;
      } catch {
        // 能力档案切换触发路由重挂时短暂上下文失效，继续轮询。
      }
      await sleep(60);
    }
    if (!sawBound) {
      await openSyncCenter();
      await waitFor(
        `(document.querySelector(${js(SEL.syncConnectionSummary)})?.textContent || '').includes('已绑定')`,
        '状态显示已绑定',
        60000,
      );
    }
    await sleep(400);
    const text = await bodyText();
    return sawResult && !text.includes(sawResult) ? `${text}\n${sawResult}` : text;
  }

  async function confirmBindExpectStale(previousToken) {
    await clickSelector(SEL.syncBindConfirm);
    await waitFor(
      `(() => {
        const err = document.querySelector(${js(SEL.syncError)})?.textContent || '';
        const preview = document.querySelector(${js(SEL.syncBindPreview)});
        const hash = preview?.getAttribute('data-preview-hash') || '';
        return err.includes('绑定预览已过期') && hash.length > 0 && hash !== ${JSON.stringify(previousToken)};
      })()`,
      '409 PREVIEW_STALE 自动重新预览',
      120000,
    );
    const token = String(
      await evaluate(`document.querySelector(${js(SEL.syncBindPreview)})?.getAttribute('data-preview-hash') || ''`),
    ).trim();
    return {
      token,
      error: await getText(SEL.syncError),
      notice: await getText(SEL.syncNotice),
      previewText: await getText(SEL.syncBindPreview),
    };
  }

  async function syncNowAndWait() {
    await openSyncCenter();
    await waitFor(
      `(() => { const b = document.querySelector(${js(SEL.syncNow)}); return b && !b.disabled; })()`,
      '可点击立即同步',
      30000,
    );
    await clickSelector(SEL.syncNow);
    await sleep(500);
    await waitFor(
      `(() => {
        const b = document.querySelector(${js(SEL.syncNow)});
        if (!b) return false;
        const text = (b.textContent || '');
        return !b.disabled && text.includes('立即同步');
      })()`,
      '同步完成',
      120000,
    );
    await sleep(500);
    const summary = await getText(SEL.syncConnectionSummary);
    const pass = await getText(SEL.syncPassResult);
    const error = await getText(SEL.syncError);
    return { summary, pass, error, text: await bodyText() };
  }

  async function conflictCount() {
    const text = await getText(SEL.syncConnectionSummary);
    const match = /冲突[^0-9]*(\d+)/.exec(text);
    return match ? Number(match[1]) : null;
  }

  async function openConflicts() {
    await openSyncCenter();
    const linkSelector = `${SEL.syncPanel} a[href*="/conflicts"]`;
    await waitFor(`Boolean(document.querySelector(${js(linkSelector)}))`, '查看同步冲突入口', 30000);
    await clickSelector(linkSelector);
    await waitFor(`Boolean(document.querySelector(${js(SEL.syncConflictsPage)}))`, '冲突列表页');
    await sleep(500);
  }

  async function waitConflictsPresent(titles, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await evaluate(`(() => {
        const items = [...document.querySelectorAll(${js(SEL.conflictItem)})];
        return { count: items.length, text: items.map((el) => el.textContent || '').join('\\n') };
      })()`);
      if (state?.count > 0 && titles.every((title) => state.text.includes(title))) return state;
      await sleep(400);
    }
    throw new Error(`[${name}] 未出现预期同步冲突候选 ${titles.join(' / ')}\n页面：${(await bodyText()).slice(0, 1200)}`);
  }

  async function resolveConflictKeeping(title) {
    const clicked = await evaluate(`(() => {
      const buttons = [...document.querySelectorAll(${js(SEL.conflictCandidate)})];
      const target = buttons.find((button) => {
        if (button.disabled) return false;
        const paper = button.closest('.MuiPaper-root');
        const text = (paper?.textContent || '') + ' ' + (button.textContent || '');
        return text.includes(${JSON.stringify(title)});
      });
      if (!target) return false;
      target.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`[${name}] 找不到候选「${title}」或按钮不可用`);
    await waitConflictsEmptyOnCurrentPage(40000);
    await sleep(600);
    return bodyText();
  }

  async function ensureConflictsEmpty() {
    const onPage = await evaluate(`Boolean(document.querySelector(${js(SEL.syncConflictsPage)}))`);
    if (!onPage) await openConflicts();
    await waitConflictsEmptyOnCurrentPage(30000);
  }

  /** 冲突页使用普通滚动壳：滚到容器底部后最后一条冲突完整落在可视区且不被裁切。 */
  async function checkConflictLastVisible() {
    return evaluate(`(() => {
      const scroller = document.querySelector('.ta-focus-shell > .ta-content');
      if (!scroller) return { ok: false, reason: 'missing focus scroll container' };
      const style = getComputedStyle(scroller);
      const items = [...document.querySelectorAll(${js(SEL.conflictItem)})];
      if (items.length === 0) return { ok: false, reason: 'no conflict items', overflowY: style.overflowY };
      const last = items[items.length - 1];
      const beforeTop = scroller.scrollTop;
      scroller.scrollTop = scroller.scrollHeight;
      last.scrollIntoView({ block: 'end', inline: 'nearest' });
      const rect = last.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const hitTarget = document.elementFromPoint(
        Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2)),
        Math.min(window.innerHeight - 1, Math.max(0, rect.top + Math.min(rect.height / 2, 24))),
      );
      return {
        ok:
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          rect.top >= Math.max(scrollerRect.top, 0) - 1 &&
          rect.bottom <= Math.min(scrollerRect.bottom, window.innerHeight) + 1 &&
          rect.height > 0 &&
          Boolean(hitTarget && (hitTarget === last || last.contains(hitTarget))),
        overflowY: style.overflowY,
        itemCount: items.length,
        beforeTop: Math.round(beforeTop),
        afterTop: Math.round(scroller.scrollTop),
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        lastTop: Math.round(rect.top),
        lastBottom: Math.round(rect.bottom),
        scrollerBottom: Math.round(scrollerRect.bottom),
        vh: window.innerHeight,
      };
    })()`);
  }

  async function waitConflictsEmptyOnCurrentPage(timeoutMs = 45000) {
    await waitFor(
      `Boolean(document.querySelector(${js(`${SEL.syncConflictsPage} ${SEL.syncConflictsEmpty}`)}))`,
      '当前冲突页自动刷新为空',
      timeoutMs,
    );
    await sleep(400);
    return bodyText();
  }

  async function unbindOnline() {
    await openSyncCenter();
    await clickSelector(SEL.syncUnbind);
    await waitFor(`Boolean(document.querySelector(${js(SEL.syncUnbindConfirm)}))`, '解绑确认框');
    const points = String(await evaluate(`document.querySelector('[role="dialog"]')?.innerText ?? ''`));
    await clickSelector(SEL.syncUnbindConfirm);
    await waitFor(
      `(document.querySelector(${js(SEL.syncConnectionSummary)})?.textContent || '').includes('未绑定')`,
      '状态变为未绑定',
      30000,
    );
    await waitFor(
      `Boolean(document.querySelector(${js(SEL.syncNotice)})) || Boolean(document.querySelector(${js(SEL.syncBindBegin)})) || (Boolean(document.querySelector(${js(SEL.syncPanel)})) && (document.querySelector(${js(SEL.syncConnectionSummary)})?.textContent || '').includes('未绑定'))`,
      '解绑完成',
      30000,
    );
    await sleep(400);
    return { points, text: await bodyText(), summary: await getText(SEL.syncConnectionSummary) };
  }

  async function generateBackupSnapshot() {
    await gotoLocalSettings();
    await clickSelector(SEL.backupExport);
    const saveButton = await waitForAndroidNode(serial, 'android:id/button1', 25000);
    adb(serial, ['shell', 'input', 'tap', String(saveButton.x), String(saveButton.y)]);
    await waitFor(
      `(document.querySelector(${js(SEL.backupNotice)})?.textContent || '').includes('已导出备份：')`,
      '备份导出完成',
      30000,
    );
    const notice = String(await getText(SEL.backupNotice)).trim();
    const match = /已导出备份：\s*(\S+\.json)/.exec(notice);
    if (!match) throw new Error(`[${name}] 无法从提示中解析备份文件名：${notice}`);
    const filename = match[1];
    const deadline = Date.now() + 15000;
    let backupJson = '';
    while (Date.now() < deadline) {
      try {
        backupJson = adb(serial, ['exec-out', 'cat', `/sdcard/Download/${filename}`], 30000);
      } catch {
        backupJson = '';
      }
      if (backupJson.includes('tripatlas-local-backup')) return backupJson;
      await sleep(300);
    }
    throw new Error(`[${name}] 导出的备份文件内容不完整：${backupJson.slice(0, 120)}`);
  }

  async function restoreBackup(json, interruptCleanup) {
    requireSmokeDevice(serial, allowRealDevice, '备份文件恢复写入');
    await gotoLocalSettings();
    const remoteName = `tripatlas-sync-smoke-restore-${process.pid}-${Date.now()}.json`;
    const remotePath = `/sdcard/Download/${remoteName}`;
    const tempDir = mkdtempSync(join(tmpdir(), 'tripatlas-sync-smoke-restore-'));
    const tempPath = join(tempDir, remoteName);
    try {
      writeFileSync(tempPath, json, 'utf8');
      adb(serial, ['push', tempPath, remotePath], 30000);
      await clickSelector(SEL.backupRestore);
      const fileNode = await waitForAndroidTextNode(serial, remoteName, 20000);
      adb(serial, ['shell', 'input', 'tap', String(fileNode.x), String(fileNode.y)]);
      await waitFor(
        `document.querySelector(${js(SEL.restoreDialog)})?.textContent?.includes(${js(remoteName)})`,
        '选定备份的恢复预检弹窗',
        20000,
      );
      await evaluate('window.__syncSmokeRestoreMarker = true');
      if (interruptCleanup) {
        // 仅在本次 WebView 内挂起提交后并行的两项清理，不改 APK 或数据库。
        await evaluate(`(async () => {
          const cap = window.Capacitor;
          const native = cap.nativePromise.bind(cap);
          const blocked = window.__cleanupBlocked = {};
          cap.nativePromise = (plugin, method, args) => {
            // 文件选择器回前台会触发同步 GC；等恢复取得附件锁、准备清理记录时才写入。
            if (method === 'query' && (args.statement ?? args.sql ?? '').includes('SELECT account_id FROM sync_shared_copies WHERE account_id IS NOT NULL LIMIT 1')) {
              return native('TriAtlasFiles', 'put', { id: 'smoke-obsolete', base64: 'AQID' })
                .then(() => native(plugin, method, args));
            }
            if (plugin === 'TriAtlasFiles' && method === 'delete' && args.id === 'smoke-obsolete') {
              blocked.file = true;
            } else if (plugin === 'TriAtlasSecure' && method === 'remove' && args.key.startsWith('sync:')) {
              blocked.credential = true;
            } else return native(plugin, method, args);
            return new Promise(() => {});
          };
        })()`);
      }
      await clickSelector(`${SEL.restoreDialog} ${SEL.restoreConfirm}`);
      if (interruptCleanup) {
        await waitFor('window.__cleanupBlocked?.file && window.__cleanupBlocked?.credential', '提交后附件与凭证清理同时挂起');
        return;
      }
      await waitFor(
        `window.__syncSmokeRestoreMarker === undefined && Boolean(document.querySelector(${js(SEL.settingsPage)}))`,
        '显式确认后设置页在新文档中重载',
        60000,
      );
    } finally {
      try {
        adb(serial, ['shell', 'rm', '-f', remotePath], 10000);
      } catch {
        // 保留原始失败原因。
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async function foregroundRefresh() {
    adb(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
    await sleep(1200);
    adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
    await sleep(2500);
  }

  return {
    serial,
    port,
    cdp,
    name,
    evaluate,
    waitFor,
    bodyText,
    waitText,
    clickSelector,
    fill,
    getText,
    ensureNav,
    gotoTab,
    gotoPlans,
    gotoSettings,
    gotoLocalSettings,
    leaveConflicts,
    openSyncCenter,
    closeOverlays,
    openPlanListAndRead,
    waitPlanTitle,
    createPlan,
    openPlan,
    openPlanProfile,
    editPlanTitle,
    connectAndLogin,
    beginBindPreview,
    confirmBindSuccess,
    confirmBindExpectStale,
    syncNowAndWait,
    conflictCount,
    openConflicts,
    waitConflictsPresent,
    waitConflictsEmptyOnCurrentPage,
    resolveConflictKeeping,
    ensureConflictsEmpty,
    checkConflictLastVisible,
    unbindOnline,
    generateBackupSnapshot,
    restoreBackup,
    foregroundRefresh,
  };
}

async function launchApp(serial, port, { apk, install, clear, allowRealDevice = false }) {
  requireSmokeDevice(serial, allowRealDevice, 'HTTPS 同步冒烟安装、清空与应用写入');
  adb(serial, ['shell', 'am', 'force-stop', PACKAGE_NAME]);
  await sleep(500);
  if (install) {
    if (!existsSync(apk)) throw new Error(`APK 不存在：${apk}`);
    const installResult = spawnSync(adbBin, ['-s', serial, 'install', '-r', apk], {
      encoding: 'utf8',
      timeout: 180000,
    });
    if (installResult.status !== 0) {
      throw new Error(`安装 APK 失败：${(installResult.stderr || installResult.stdout || '').trim().slice(0, 500)}`);
    }
  }
  if (clear) {
    try {
      adb(serial, ['shell', 'pm', 'clear', PACKAGE_NAME]);
    } catch {
      // 首次安装前清除失败可忽略。
    }
  }
  adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
  await sleep(6000);
  // Android 17（API 37）本地网络保护：debug 构建声明，仅本地模拟器冒烟访问 10.0.2.2 前授予。
  // 安装/清空后包状态可能尚未就绪，启动后再重试授予。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      adb(serial, ['shell', 'pm', 'grant', PACKAGE_NAME, 'android.permission.ACCESS_LOCAL_NETWORK']);
      break;
    } catch {
      await sleep(500);
    }
  }
  let pid = '';
  const launchDeadline = Date.now() + 25000;
  let relaunched = false;
  while (Date.now() < launchDeadline) {
    try {
      const pidOut = adb(serial, ['shell', 'pidof', PACKAGE_NAME]).trim();
      pid = /^\d+/.exec(pidOut)?.[0] ?? '';
    } catch {
      pid = '';
    }
    if (pid) break;
    if (!relaunched && Date.now() > launchDeadline - 18000) {
      relaunched = true;
      adb(serial, ['shell', 'am', 'start', '-n', MAIN_ACTIVITY]);
    }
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

/** 双账号独立场景。用应用内路由传递邀请，不测试系统外链唤起。 */
async function checkInvitation(server, owner, guest, email, password, title, record) {
  const guestEmail = `guest-${email}`;
  const registration = await server.apiRequest('POST', '/api/auth/register', {
    email: guestEmail, password, display_name: '受邀成员',
  });
  record('注册独立的受邀账号', registration.status === 201);
  await owner.createPlan(title);
  for (const device of [owner, guest]) {
    await device.connectAndLogin(server.emulatorUrl, device === owner ? email : guestEmail, password, `手机${device.name}`);
    await device.beginBindPreview();
    await device.confirmBindSuccess();
    await device.gotoPlans();
  }
  const [{ id: planId }] = queryServer(server, 'SELECT id FROM plans WHERE name = ?', [title]);
  const members = () => queryServer(server, 'SELECT member_id, role FROM plan_members WHERE plan_id = ?', [planId]);
  const team = (device) => device.evaluate(`location.hash = ${js(`#/plans/${planId}/team`)}; true`);
  await team(owner);
  await owner.clickSelector('[data-testid="invite-member"]');
  await owner.clickSelector('[data-testid="generate-invite-link"]');
  const link = await owner.waitFor(`document.querySelector('[data-testid="invite-link"] .ta-notice__body')?.innerText`, '生成邀请链接');
  const route = link.match(/\/invite\/[^?#\s]+/)?.[0];
  record('A 生成计划邀请', Boolean(route));
  await owner.clickSelector('[data-testid="invite-close"]');
  await guest.evaluate(`location.hash = ${js(`#${route}`)}; true`);
  const preview = await guest.waitFor(`document.querySelector('[data-testid="invite-preview"]')?.innerText`, '邀请预览');
  record('B 预览计划和角色，尚未入组', preview.includes(title) && preview.includes('参与') && members().length === 1);
  await guest.clickSelector('[data-testid="invite-accept"]');
  await guest.clickSelector('[data-testid="invite-open-plan"]');
  await guest.waitText(title);
  const memberId = members().find((row) => row.role === 'participant')?.member_id;
  record('B 接受后直接打开共享计划', Boolean(memberId) && members().length === 2);
  await owner.gotoPlans();
  await owner.syncNowAndWait();
  await owner.gotoPlans();
  await team(owner);
  const row = js(`[data-testid="member-row-${memberId}"]`);
  const roleControl = `document.querySelector(${row})?.querySelector('[role="combobox"]')`;
  await owner.waitFor(`Boolean(${roleControl})`, '账号成员可调整角色');
  record('A 识别账号成员，未误标匿名', !(await owner.evaluate(`document.querySelector(${row}).innerText`)).includes('匿名'));
  for (const role of ['admin', 'participant']) {
    await owner.evaluate(`${roleControl}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`);
    await owner.clickSelector(`[role="option"][data-value="${role}"]`);
    await waitForServer(() => members().some((m) => m.member_id === memberId && m.role === role), `A 修改角色为 ${role}`);
    await guest.gotoPlans();
    await guest.syncNowAndWait();
    await guest.gotoPlans();
    await team(guest);
    const label = role === 'admin' ? '管理' : '参与';
    await guest.waitFor(`document.querySelector(${row})?.innerText.includes(${js(label)})`, `B 本人角色为${label}`);
    const canInvite = await guest.evaluate(`Boolean(document.querySelector('[data-testid="invite-member"]'))`);
    record(`B 切换为${label}后邀请权限一致`, canInvite === (role === 'admin'));
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.invite && (!options.clear || options.interruptCleanup)) {
    throw new Error('--invite 需要 --clear 且不能与 --interrupt-cleanup 合用');
  }
  if (!options.serialA || !options.serialB || options.serialA === options.serialB || options.portA === options.portB) {
    throw new Error('双端冒烟需要不同的设备序列号和不同的 CDP 端口');
  }
  requireSmokeDevice(options.serialA, options.allowRealDevice === true, 'HTTPS 同步冒烟安装、清空与应用写入');
  requireSmokeDevice(options.serialB, options.allowRealDevice === true, 'HTTPS 同步冒烟安装、清空与应用写入');
  if (options.invite && [options.serialA, options.serialB].some((serial) => adb(serial, ['shell', 'getprop', 'ro.kernel.qemu']).trim() !== '1')) {
    throw new Error('--invite 仅可在隔离模拟器上执行');
  }
  if (options.interruptCleanup && (!options.clear || adb(options.serialB, ['shell', 'getprop', 'ro.kernel.qemu']).trim() !== '1')) {
    throw new Error('--interrupt-cleanup 仅可在 --clear 的隔离模拟器上执行');
  }
  const results = [];
  const record = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) throw new Error(`检查失败：${name} ${detail}`);
  };

  console.log('[1/9] 启动可配置 HTTPS 测试服务端（production 模式 + 测试证书 TLS 终止代理）');
  const server = await startTestHttpsServer();
  let deviceA;
  let deviceB;
  let cdpA;
  let cdpB;
  try {
    // 对齐服务端测试 harness，仅初始化本次冒烟新建的临时库，不覆盖已有策略。
    const fixtureDb = new DatabaseSync(server.dbPath);
    try {
      fixtureDb.exec(`INSERT INTO platform_registration_policy (id, mode, email_verification_enabled)
        VALUES ('singleton', 'open', 0) ON CONFLICT (id) DO NOTHING`);
    } finally {
      fixtureDb.close();
    }
    const suffix = Date.now().toString(36);
    const email = `sync-smoke-${suffix}@example.com`;
    const password = 'SmokePass!12345';
    const reg = await server.apiRequest('POST', '/api/auth/register', {
      email,
      password,
      display_name: '同步冒烟账号',
    });
    if (reg.status !== 201 || !reg.json?.user?.id) {
      throw new Error(`注册测试账号失败：${reg.status} ${reg.text.slice(0, 400)}`);
    }
    const accountId = String(reg.json.user.id);
    const resetServer = () => {
      const serverSnapshots = {
        libraries: Number(queryServer(server, 'SELECT COUNT(*) AS c FROM plan_libraries WHERE account_user_id = ?', [accountId])[0]?.c ?? 0),
        plans: queryServer(server, 'SELECT id, name FROM plans ORDER BY created_at ASC, id ASC'),
        ops: Number(queryServer(server, 'SELECT COUNT(*) AS c FROM sync_ops')[0]?.c ?? 0),
      };
      return serverSnapshots;
    };
    const serverName = () => queryServer(server, 'SELECT name FROM plans ORDER BY created_at ASC, id ASC')[0]?.name ?? null;
    const waitServerName = (expected, timeoutMs = 45000) =>
      waitForServer(() => serverName() === expected, `远端计划名为「${expected}」（当前「${serverName()}」）`, timeoutMs);

    console.log(`[2/9] 双端清空数据并安装启动（${options.serialA} / ${options.serialB}）`);
    const launchedA = await launchApp(options.serialA, options.portA, options);
    cdpA = launchedA.cdp;
    const launchedB = await launchApp(options.serialB, options.portB, options);
    cdpB = launchedB.cdp;
    deviceA = createDeviceDriver(options.serialA, options.portA, cdpA, 'A', options.allowRealDevice === true);
    deviceB = createDeviceDriver(options.serialB, options.portB, cdpB, 'B', options.allowRealDevice === true);
    await deviceA.waitText('TripAtlas', 120000);
    await deviceB.waitText('TripAtlas', 120000);

    // 设备 A 预置一个本地计划；设备 B 保持干净的新手机空间。
    const seedTitle = `冒烟计划 ${suffix}`;
    if (options.invite) {
      await checkInvitation(server, deviceA, deviceB, email, password, seedTitle, record);
      console.log(`双账号邀请全部通过：${results.length} 项检查`);
      return;
    }
    const boundTitle = `远端初始标题 ${suffix}`;
    const pulledTitle = `换机拉取标题 ${suffix}`;
    const offlineTitle = `断网修改标题 ${suffix}`;
    const conflictATitle = `并发候选A ${suffix}`;
    const conflictBTitle = `并发候选B ${suffix}`;
    await deviceA.createPlan(seedTitle);
    record('设备 A 创建本地计划（绑定前）', (await deviceA.openPlanListAndRead()).includes(seedTitle), seedTitle);
    const seedTitlesB = await deviceB.openPlanListAndRead();
    record('设备 B 为空白新手机空间', Array.isArray(seedTitlesB) && seedTitlesB.length === 0, JSON.stringify(seedTitlesB));

    console.log('[3/9] 登录不改变远端：设备 A 连接并登录；本地修改在确认绑定前不上传');
    const loginTextA = await deviceA.connectAndLogin(server.emulatorUrl, email, password, '冒烟手机A');
    record(
      '设备 A 登录成功',
      loginTextA.includes('退出登录') && loginTextA.includes('登录成功；绑定前不会上传或合并任何数据'),
      '已建立会话与设备凭证',
    );
    const afterLoginA = resetServer();
    record(
      '仅登录不创建远端计划库/不上传计划',
      afterLoginA.libraries === 0 && afterLoginA.plans.length === 0 && afterLoginA.ops === 0,
      `libraries=${afterLoginA.libraries} plans=${afterLoginA.plans.length} ops=${afterLoginA.ops}`,
    );
    await deviceA.waitPlanTitle(seedTitle, 15000).catch(() => deviceA.openPlanListAndRead());
  record('仅登录不改变本地计划', (await deviceA.openPlanListAndRead()).includes(seedTitle));
    await deviceA.editPlanTitle(seedTitle, boundTitle);
    const afterPrebindEdit = resetServer();
    record(
      '登录后、确认绑定前本地修改不上传远端',
      afterPrebindEdit.libraries === 0 && afterPrebindEdit.plans.length === 0 && afterPrebindEdit.ops === 0,
      `libraries=${afterPrebindEdit.libraries} plans=${afterPrebindEdit.plans.length}`,
    );
    await deviceA.waitPlanTitle(boundTitle, 15000).catch(() => deviceA.openPlanListAndRead());
  record('登录前后本地空间保持不变（仅本地改名）', (await deviceA.openPlanListAndRead()).includes(boundTitle), boundTitle);

    console.log('[4/9] 设备 A 首次绑定：预览哈希/配额/合并统计/确认要点 → 确认绑定');
    const previewA = await deviceA.beginBindPreview();
    record('设备 A 生成绑定预览哈希', previewA.token.length >= 16, previewA.token.slice(0, 12) + '…');
    record(
      '预览展示合并统计/配额/上传预计/确认要点',
      ['合并此空间并开启同步', '本地计划', '远端独有', '预计上传', '配额'].every((word) => previewA.previewText.includes(word)),
      previewA.stats,
    );
    record(
      '存在本地数据时显示整个本地空间上传提示',
      previewA.previewText.includes('整个本地空间') && previewA.previewText.includes('账号计划库'),
      previewA.previewText.slice(0, 42) + '…',
    );
    const bindTextA = await deviceA.confirmBindSuccess();
    record('设备 A 确认绑定成功并显示绑定结果', bindTextA.includes('绑定成功') && bindTextA.includes('基线操作'), '');
    const afterBindA = await waitForServer(() => {
      const snapshot = resetServer();
      return snapshot.libraries === 1 && snapshot.plans.length === 1 && snapshot.ops > 0 ? snapshot : false;
    }, '设备 A 首次绑定后远端建立库与计划');
    record(
      '远端已建立账号计划库并收到初始计划',
      Boolean(afterBindA) && afterBindA.plans[0]?.name === boundTitle,
      `libraries=${afterBindA.libraries} ops=${afterBindA.ops} name=${afterBindA.plans[0]?.name}`,
    );
    const planId = String(afterBindA.plans[0]?.id ?? '');
    let localTitlesAfterBind = [];
    try {
      localTitlesAfterBind = await deviceA.waitPlanTitle(boundTitle, 15000);
    } catch {
      localTitlesAfterBind = await deviceA.openPlanListAndRead();
    }
    record('绑定后设备 A 本地计划仍在', localTitlesAfterBind.includes(boundTitle));

    console.log('[5/9] 设备 B 换机：预览展示远端计划 → A 推送期间确认触发 409 并自动重预览 → 确认后拉取');
    const proxyB = await server.createProxy();
    await deviceB.connectAndLogin(proxyB.url, email, password, '冒烟手机B');
    const previewB1 = await deviceB.beginBindPreview();
    record(
      '新手机预览显示远端独有计划且本地为 0',
      /远端独有\s*1/.test(previewB1.previewText) && /本地计划\s*0/.test(previewB1.previewText),
      previewB1.stats,
    );
    await deviceA.editPlanTitle(boundTitle, pulledTitle);
    await deviceA.syncNowAndWait();
    await waitServerName(pulledTitle);
    record('设备 A 在线修改并同步到远端', (await serverName()) === pulledTitle, pulledTitle);

    const staleB = await deviceB.confirmBindExpectStale(previewB1.token);
    record(
      '设备 B 旧预览确认触发 409 PREVIEW_STALE 并自动重预览',
      staleB.token !== previewB1.token &&
        staleB.error.includes('绑定预览已过期') &&
        staleB.notice.includes('绑定预览已更新'),
      staleB.error.slice(0, 80),
    );
    const bindTextB = await deviceB.confirmBindSuccess();
    record('设备 B 重新预览后确认绑定成功', bindTextB.includes('绑定成功') && bindTextB.includes('基线操作'), '');
    await deviceB.waitPlanTitle(pulledTitle, 45000);
    record('设备 B 换机拉取到最新计划', (await deviceB.openPlanListAndRead()).includes(pulledTitle), pulledTitle);
    record('双端计划列表一致', JSON.stringify(await deviceA.openPlanListAndRead()) === JSON.stringify(await deviceB.openPlanListAndRead()));

    console.log('[6/9] 断网收敛：A 本地修改不丢，网络恢复后同步到服务端与设备 B');
    server.setEnabled(false);
    const pendingTitle = `离线待发 ${suffix}`;
    await deviceA.editPlanTitle(pulledTitle, pendingTitle);
    record('离线写入立即可见', (await deviceA.openPlanListAndRead()).includes(pendingTitle));
    proxyB.setEnabled(false);
    async function restartOffline(device, title) {
      const { serial, port, name } = device;
      device.cdp.close();
      const { cdp } = await launchApp(serial, port, { ...options, clear: false, install: false });
      const cold = createDeviceDriver(serial, port, cdp, name, options.allowRealDevice === true);
      try {
        await cold.waitText('TripAtlas', 120000);
        await cold.waitPlanTitle(title);
        const dialog = await cold.openPlanProfile(title);
        await cold.clickSelector(`${dialog} [data-testid="profile-skip"]`);
        await cold.waitFor(`!document.querySelector(${js(dialog)})`, '关闭离线计划资料');
        await cold.openPlan(title);
        await cold.waitFor(
          `document.querySelector(${js(SEL.workspaceHeader)})?.textContent.includes(${js(title)}) &&
            Boolean(document.querySelector('[data-testid="empty-generate-button"], article.daycard'))`,
          '离线行程显示本地计划标题及行程内容或可编辑空态',
        );
        record(`设备 ${name} 离线冷启动可进入资料和行程`, !(await cold.bodyText()).includes('不是有效成员'));
        return cold;
      } catch (error) {
        cdp.close();
        throw error;
      }
    }
    deviceA = await restartOffline(deviceA, pendingTitle);
    cdpA = deviceA.cdp;
    deviceB = await restartOffline(deviceB, pulledTitle);
    cdpB = deviceB.cdp;
    await deviceA.editPlanTitle(pendingTitle, offlineTitle);
    record('断网时设备 A 本地修改立即可见', (await deviceA.openPlanListAndRead()).includes(offlineTitle), offlineTitle);
    record('断网期间服务端仍为旧值', (await serverName()) === pulledTitle, String(await serverName()));
    server.setEnabled(true);
    await deviceA.foregroundRefresh();
    await waitServerName(offlineTitle);
    record('网络恢复后设备 A 待发修改推送到服务端', (await serverName()) === offlineTitle, offlineTitle);
    proxyB.setEnabled(true);
    await deviceB.foregroundRefresh();
    await deviceB.waitPlanTitle(offlineTitle, 45000);
    record('设备 B 同步后收敛到断网修改', (await deviceB.openPlanListAndRead()).includes(offlineTitle), offlineTitle);
    record('双端再次一致', JSON.stringify(await deviceA.openPlanListAndRead()) === JSON.stringify(await deviceB.openPlanListAndRead()));

    const conflictARegister = 'plan/title';
    console.log('[7/9] 并发冲突：A 断网期间 B 改名并同步 → A 在未知 B 修改时离线改名后同步形成并发冲突 → 双端可见 → 界面解决 → 双端收敛');
    server.setEnabled(false);
    await deviceB.editPlanTitle(offlineTitle, conflictBTitle);
    record('A 断网期间 B 保留本机修改', (await deviceB.openPlanListAndRead()).includes(conflictBTitle), conflictBTitle);
    await deviceB.syncNowAndWait();
    await waitServerName(conflictBTitle);
    record('设备 B 在线推送并发基线修改', (await serverName()) === conflictBTitle, conflictBTitle);
    record('A 断网期间本地仍为旧内容（未拉取 B 修改）', (await deviceA.openPlanListAndRead()).includes(offlineTitle), offlineTitle);

    await deviceA.editPlanTitle(offlineTitle, conflictATitle);
    record('设备 A 在未拉取 B 修改时保留离线改名', (await deviceA.openPlanListAndRead()).includes(conflictATitle), conflictATitle);
    server.setEnabled(true);
    await deviceA.foregroundRefresh();
    const aConflictSync = await deviceA.syncNowAndWait();
    record(
      '设备 A 恢复联网同步未报错',
      aConflictSync.error === '' && aConflictSync.pass.includes('同步结果'),
      aConflictSync.pass.slice(0, 100),
    );
    await waitForServer(
      () => queryServer(server, "SELECT COUNT(*) AS c FROM sync_conflicts WHERE status = 'open' AND register = ?", [conflictARegister])[0]?.c > 0,
      '服务端记录并发冲突（open）',
      45000,
    );
    const serverConflict = queryServer(server, "SELECT conflict_id, register, status, candidates_json FROM sync_conflicts WHERE status = 'open' AND register = ?", [conflictARegister])[0];
    record('服务端并发冲突保留双方候选', Boolean(serverConflict) && String(serverConflict.candidates_json).includes(conflictATitle) && String(serverConflict.candidates_json).includes(conflictBTitle), String(serverConflict?.conflict_id ?? ''));
    await deviceB.syncNowAndWait();
    await deviceB.openConflicts();
    const conflictsB = await deviceB.waitConflictsPresent([conflictATitle, conflictBTitle]);
    record('设备 B 冲突列表同时保留双方候选', conflictsB.text.includes(conflictATitle) && conflictsB.text.includes(conflictBTitle), `冲突 ${conflictsB.count} 条`);
    const conflictScrollB = await deviceB.checkConflictLastVisible();
    record('冲突页可滚动到最后一条且完整可见', Boolean(conflictScrollB?.ok), JSON.stringify(conflictScrollB));
    await deviceB.leaveConflicts();
    await sleep(300);
    await deviceA.openConflicts();
    const conflictsA = await deviceA.waitConflictsPresent([conflictATitle, conflictBTitle]);
    record('设备 A 也可见同一冲突候选', conflictsA.text.includes(conflictATitle) && conflictsA.text.includes(conflictBTitle), `冲突 ${conflictsA.count} 条`);

    await deviceB.openConflicts();
    await deviceB.waitConflictsPresent([conflictATitle, conflictBTitle]);
    await deviceB.resolveConflictKeeping(conflictBTitle);
    await deviceB.ensureConflictsEmpty();
    await deviceB.gotoPlans();
    await deviceB.waitPlanTitle(conflictBTitle, 30000);
    record('设备 B 保留候选并解决后本地标题为所选值', (await deviceB.openPlanListAndRead()).includes(conflictBTitle), conflictBTitle);
    await waitServerName(conflictBTitle);

    await deviceA.foregroundRefresh();
    await deviceA.waitConflictsEmptyOnCurrentPage(45000);
    record('设备 A 回前台自动同步并刷新已打开的冲突页', true, '无需手动刷新冲突页');
    await deviceA.leaveConflicts();
    await sleep(300);
    await deviceA.waitPlanTitle(conflictBTitle, 45000);
    record('设备 A 拉取解决结果后冲突清空且标题收敛', (await deviceA.openPlanListAndRead()).includes(conflictBTitle), conflictBTitle);
    record('双端冲突解决后最终一致', JSON.stringify(await deviceA.openPlanListAndRead()) === JSON.stringify(await deviceB.openPlanListAndRead()), conflictBTitle);
    record('服务端最终计划标题为所选候选', (await serverName()) === conflictBTitle, String(await serverName()));

    console.log('[8/9] 解绑：A 在线解绑后本地仍可用且远端保留；本地修改不再上传');
    const unbindA = await deviceA.unbindOnline();
    record('解绑确认文案说明保留本地数据与远端计划库', unbindA.points.includes('本地') && unbindA.points.includes('保留'), '');
    await deviceA.waitPlanTitle(conflictBTitle, 30000);
    const afterUnbindTitle = `解绑后本地修改 ${suffix}`;
    await deviceA.editPlanTitle(conflictBTitle, afterUnbindTitle);
    record('解绑后本地仍可读写', (await deviceA.openPlanListAndRead()).includes(afterUnbindTitle), afterUnbindTitle);
    await sleep(800);
    record('解绑后本地修改不上传远端、远端计划库仍保留', (await serverName()) === conflictBTitle, String(await serverName()));
    record('服务端账号计划库仍存在', resetServer().libraries === 1);

    console.log('[9/9] 备份恢复：B 生成备份并恢复后成为未绑定空间，本地数据保留、远端保留');
    await deviceB.openSyncCenter();
    await deviceB.waitFor(
      `document.querySelector(${js(SEL.syncConnectionSummary)})?.textContent?.includes('绑定状态：已绑定')`,
      '恢复前设备 B 确实已绑定',
      30000,
    );
    const backupJson = await deviceB.generateBackupSnapshot();
    const backup = JSON.parse(backupJson);
    record(
      '设备 B 生成含目标计划的备份快照',
      backup.format === 'tripatlas-local-backup' && backup.formatVersion === 2 &&
        backup.tables?.plans?.some((plan) => plan.id === planId && plan.title === conflictBTitle),
      `${Buffer.byteLength(backupJson)} 字节`,
    );
    await deviceB.restoreBackup(backupJson, options.interruptCleanup);
    if (options.interruptCleanup) {
      console.log('提交后两项清理均已挂起，强停并冷启动设备 B 的应用');
      cdpB.close();
      ({ cdp: cdpB } = await launchApp(options.serialB, options.portB, { clear: false, install: false }));
      deviceB = createDeviceDriver(options.serialB, options.portB, cdpB, 'B');
      await deviceB.gotoPlans();
      const cleaned = await deviceB.evaluate(`(async () => {
        const cap = window.Capacitor;
        const { ids } = await cap.nativePromise('TriAtlasFiles', 'listIds', {});
        const { keys } = await cap.nativePromise('TriAtlasSecure', 'keys', {});
        return !ids.includes('smoke-obsolete') && !keys.some(key => key.startsWith('sync:'));
      })()`);
      record('提交后强停再启动，旧附件和同步凭证均已清理', cleaned);
    }
    await deviceB.openSyncCenter();
    await deviceB.waitFor(
      `document.querySelector(${js(SEL.syncConnectionSummary)})?.textContent?.includes('绑定状态：未绑定')`,
      '备份恢复后同步状态明确为未绑定',
      30000,
    );
    const restoredSummary = await deviceB.getText(SEL.syncConnectionSummary);
    record('备份恢复后同步状态为未绑定', restoredSummary.includes('未绑定'), restoredSummary.replace(/\s+/g, ' ').slice(0, 120));
    await deviceB.waitPlanTitle(conflictBTitle, 30000);
    record('备份恢复后本地计划数据保留', (await deviceB.openPlanListAndRead()).includes(conflictBTitle), conflictBTitle);
    record('备份恢复不清除远端账号计划库', resetServer().libraries === 1 && (await serverName()) === conflictBTitle, String(await serverName()));

    console.log(`\n全部通过：${results.length} 项检查`);
    console.log(`计划 ID=${planId} 账号=${email} 测试服务端=${server.emulatorUrl}`);
  } finally {
    try {
      cdpA?.close();
    } catch {
      // 关闭调试连接失败可忽略。
    }
    try {
      cdpB?.close();
    } catch {
      // 关闭调试连接失败可忽略。
    }
    if (!options.invite && (results.length === 0 || results.some((item) => !item.ok))) {
      console.error('--- 最近测试代理请求 ---');
      console.error(JSON.stringify(server.requests.slice(-20)));
      console.error('--- 测试服务端最近日志 ---');
      console.error(server.logs.slice(-3000));
    }
    await server.close().catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(String(error?.stack || error).replace(/(\/(?:invite|invitations)\/)[^\s/]+/g, '$1[已隐藏]'));
    process.exitCode = 1;
  });
}
