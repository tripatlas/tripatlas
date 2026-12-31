/**
 * 共享 UI 确定性视觉回归。
 *
 * 使用固定 fixture、能力档案、会话、字体、时钟、视口与动画禁用状态，
 * 在独立 Vite 应用内渲染共享 `OnlineApp`，由 Playwright 截图后与自身历史基线做像素对比。
 *
 * 注意：基线必须在同一渲染环境（同一 Playwright 浏览器镜像）生成与比对；
 * 不与 Android WebView 或其它浏览器做跨平台像素比较。
 *
 * 用法：
 *   node tools/visual/run.mjs                    # 对比当前基线
 *   node tools/visual/run.mjs --update           # 显式更新基线
 *   node tools/visual/run.mjs --check-only       # 只跑布局与交互检查，不截图或写入基线
 *   node tools/visual/run.mjs --target=desktop   # 仅 desktop / mobile / mobile-360
 *   node tools/visual/run.mjs --page=plans,import
 * 本地可用 VISUAL_CHANNEL=msedge 使用系统 Edge 快速预览（不要用 Edge 生成 CI 基线）。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join, relative as pathRelative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

import { expenseScenario } from '../fixtures/expenseScenario.mjs';
import { resolveVisualRunTimeoutMs } from './config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const DIST_DIR = join(HERE, 'dist');
const BASELINE_DIR = join(HERE, 'baseline');
const ARTIFACT_DIR = join(HERE, 'artifacts');
const FIXED_TIME = '2031-05-01T09:30:00+08:00';

const TARGETS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'mobile', viewport: { width: 411, height: 923 } },
  { name: 'mobile-360', viewport: { width: 360, height: 800 } },
];

const STANDARD_TARGETS = ['desktop', 'mobile'];
const MOBILE_TARGETS = ['mobile', 'mobile-360'];
const KEY_TARGETS = ['desktop', 'mobile', 'mobile-360'];

const DEFAULT_CHECKS = [{ type: 'no-horizontal-overflow' }];
const PLACE_MAP_ACTION = '#daylist :is(.ta-place-map-action, .spot[data-map-card])';
const LOCATED_MAP = {
  desktop: '.ta-route-stops__view',
  mobile: '[data-testid="trip-map-days"] [data-day-no="1"][aria-pressed="true"]',
  'mobile-360': '[data-testid="trip-map-days"] [data-day-no="1"][aria-pressed="true"]',
};

const workspaceChromeCheck = ({ requireBackdrop = false } = {}) => ({
  type: 'chrome-geometry',
  shell: 'workspace',
  targets: MOBILE_TARGETS,
  ...(requireBackdrop ? { requireBackdrop: true } : {}),
});

const focusChromeCheck = () => ({
  type: 'chrome-geometry',
  shell: 'focus',
  targets: MOBILE_TARGETS,
});

const mobileHeaderCheck = ({ header, back, title, top = 0 }) => ({
  type: 'mobile-header-bar',
  targets: MOBILE_TARGETS,
  header,
  back,
  title,
  top,
});

const PAGES = [
  {
    name: 'login',
    path: '/login',
    ready: '[data-testid="login-submit"]',
    targets: KEY_TARGETS,
  },
  {
    name: 'invite',
    path: '/invite/visual',
    ready: '[data-testid="invite-accept"]',
    targets: KEY_TARGETS,
    checks: [{ type: 'visible-within-viewport', selector: '[data-testid="invite-accept"]' }],
  },
  {
    name: 'settings',
    path: '/settings',
    ready: '[data-testid="settings-ai-card"]',
    targets: KEY_TARGETS,
  },
  {
    name: 'settings-ai-test',
    path: '/settings',
    fixture: 'settings-ai-test',
    ready: '[data-testid="settings-ai-card"]',
    steps: [
      { fill: { selector: '[data-testid="settings-ai-base-url"]', value: 'https://example.com/v1' } },
      { fill: { selector: '[data-testid="settings-ai-model"]', value: 'example-model' } },
      { fill: { selector: '[data-testid="settings-ai-api-key"]', value: 'not-a-real-key' } },
      { click: '[data-testid="settings-ai-test"]' },
      { waitFor: '[data-testid="settings-ai-test-result"]:has-text("连接成功")' },
      { scrollTo: '[data-testid="settings-ai-test-result"]' },
    ],
    targets: KEY_TARGETS,
    checks: [{ type: 'visible-within-viewport', selector: '[data-testid="settings-ai-test-result"]' }],
  },
  {
    name: 'account-deletion',
    path: '/account',
    ready: '[data-testid="account-deletion-request"]',
    steps: [{ click: '[data-testid="account-deletion-request"]' }],
    readyAfter: '[data-testid="account-deletion-confirm"]',
    targets: KEY_TARGETS,
  },
  {
    name: 'web-startup',
    ready: '.ta-boot__track',
    targets: KEY_TARGETS,
    checks: [{ type: 'visible-within-viewport', selector: '.ta-boot__track' }],
  },
  {
    name: 'plans',
    path: '/plans',
    ready: '[data-testid="plan-card-p1"]',
    targets: STANDARD_TARGETS,
    checks: [{ type: 'plan-expense-total' }],
  },
  {
    name: 'itinerary',
    path: '/plans/p1/itinerary',
    ready: '[data-testid="plan-workspace-header"]',
    readyAfter: '[data-testid="itinerary-canvas"]',
    settle: { ms: 500 },
    targets: KEY_TARGETS,
    checks: [
      workspaceChromeCheck(),
      { type: 'sticky-head-visible' },
      { type: 'compact-toolbar', targets: MOBILE_TARGETS },
      mobileHeaderCheck({
        header: '.ta-plan-topbar',
        back: '.ta-plan-back--mobile',
        title: '.ta-plan-topbar__title',
      }),
    ],
  },
  {
    name: 'share-scope',
    path: '/plans/p1/team',
    ready: '[data-testid="create-share-link"]',
    steps: [{ click: '[data-testid="create-share-link"]' }, { click: '[data-testid="share-mode-frozen"]' }],
    readyAfter: '[data-testid="share-preview"]',
    targets: STANDARD_TARGETS,
  },
  {
    name: 'budget-review',
    path: '/plans/p1/itinerary',
    fixture: 'budget-review',
    ready: '[data-testid="itinerary-canvas"]',
    steps: [
      { click: 'text="预算"' },
      { click: '.ta-review__toggle' },
      { click: '.ta-review summary' },
    ],
    readyAfter: '.ta-review__bill',
    targets: KEY_TARGETS,
  },
  {
    name: 'route-reuse',
    path: '/plans/p1/itinerary',
    ready: '[data-testid="itinerary-canvas"]',
    steps: [{ click: '[data-testid="detail-more"]' }, { click: '[data-testid="menu-reuse-route"]' }],
    readyAfter: '[aria-label="路线预览"]',
    targets: STANDARD_TARGETS,
  },
  {
    name: 'itinerary-place-map',
    path: '/plans/p1/itinerary',
    ready: PLACE_MAP_ACTION,
    steps: [{ press: { selector: PLACE_MAP_ACTION, key: 'Enter' } }],
    readyAfterByTarget: LOCATED_MAP,
    targets: KEY_TARGETS,
    checks: [
      { type: 'visible-within-viewport', selector: '[data-testid="trip-map-overlay"]', targets: MOBILE_TARGETS },
    ],
  },
  {
    name: 'itinerary-loading',
    path: '/plans/p1/itinerary',
    fixture: 'plans-opening',
    ready: '[data-testid="plan-loading"] .ta-skeleton',
    targets: KEY_TARGETS,
    checks: [{ type: 'visible-within-viewport', selector: '[data-testid="plan-loading"]' }],
  },
  {
    name: 'expenses',
    path: '/plans/p1/expenses',
    ready: '[data-testid="plan-workspace-header"]',
    readyAfter: '[data-testid="expense-card-e1"], [data-testid="expense-row-e1"]',
    targets: KEY_TARGETS,
    checks: [
      workspaceChromeCheck(),
      { type: 'visible-within-viewport', selector: '[data-testid="add-expense"]' },
      { type: 'visible-within-viewport', selector: '[data-testid^="expense-card-"], [data-testid^="expense-row-"]' },
      { type: 'expense-ledger' },
      mobileHeaderCheck({
        header: '.ta-plan-topbar',
        back: '.ta-plan-back--mobile',
        title: '.ta-plan-topbar__title',
      }),
    ],
  },
  {
    name: 'team',
    path: '/plans/p1/team',
    ready: '[data-testid="plan-workspace-header"]',
    readyAfter: '[data-testid="share-links-section"]',
    settle: { ms: 400 },
    targets: KEY_TARGETS,
    checks: [
      workspaceChromeCheck(),
      mobileHeaderCheck({
        header: '.ta-plan-topbar',
        back: '.ta-plan-back--mobile',
        title: '.ta-plan-topbar__title',
      }),
    ],
  },
  {
    name: 'team-share',
    path: '/plans/p1/team',
    ready: '[data-testid="plan-workspace-header"]',
    readyAfter: '[data-testid="share-links-section"]',
    steps: [{ scrollTo: '[data-testid="share-links-section"]' }],
    settle: { ms: 400 },
    targets: KEY_TARGETS,
    checks: [
      workspaceChromeCheck(),
      mobileHeaderCheck({
        header: '.ta-plan-topbar',
        back: '.ta-plan-back--mobile',
        title: '.ta-plan-topbar__title',
      }),
    ],
  },
  {
    name: 'import',
    path: '/plans/p1/import',
    ready: '[data-testid="import-page"]',
    targets: STANDARD_TARGETS,
    checks: [
      mobileHeaderCheck({
        header: '.ta-import-page > .ta-page-header',
        back: '.ta-back-button',
        title: '.ta-page-header__title',
      }),
    ],
  },
  {
    // 粘贴一大段 JSON：手机端必须是固定视口任务页，只有内容区单一滚动（问题 15 回归守卫）。
    name: 'import-pasted',
    path: '/plans/p1/import',
    ready: '[data-testid="import-page"]',
    targets: MOBILE_TARGETS,
    steps: [
      {
        fill: {
          selector: '[data-testid="import-input"]',
          value: Array.from(
            { length: 36 },
            (_, index) => `  "line_${index}": "粘贴的一大段行程 JSON 内容 ${index}",`,
          ).join('\n'),
        },
      },
    ],
    checks: [{ type: 'fixed-import-layout', targets: MOBILE_TARGETS }],
  },
  {
    name: 'offline-missing',
    path: '/plans/p1/itinerary',
    fixture: 'offline-missing',
    ready: '[data-testid="detail-more"]',
    steps: [{ click: '[data-testid="detail-more"]' }, { click: '[data-testid="menu-offline-check"]' }],
    readyAfter: '[role="dialog"] li',
    targets: ['mobile'],
  },
  {
    name: 'conflicts-loading',
    path: '/plans/p1/conflicts',
    fixture: 'conflicts-loading',
    ready: '[data-testid="sync-conflicts-page"] [role="status"]:has-text("正在核对处理权限")',
    targets: ['mobile'],
  },
  {
    name: 'conflicts-denied',
    path: '/plans/p1/conflicts',
    fixture: 'conflicts-denied',
    ready: '[data-testid="plan-no-access-back"]',
    targets: ['mobile'],
  },
  {
    name: 'conflicts-readonly',
    path: '/plans/p1/conflicts',
    fixture: 'profile-participant',
    ready: '[data-testid="sync-conflict-unresolvable"]',
    targets: ['mobile'],
  },
  {
    name: 'conflicts-long',
    path: '/plans/p1/conflicts',
    fixture: 'conflicts-long',
    ready: '[data-testid="sync-conflict-conf-visual-6"]',
    steps: [{ click: '[data-testid="sync-conflict-candidate-op_b-6"]' }],
    readyAfter: '[data-testid="sync-conflict-conf-visual-6"] [role="alert"]',
    targets: KEY_TARGETS,
    checks: [{ type: 'visible-within-viewport', selector: '[data-testid="sync-conflict-conf-visual-6"] [role="alert"]' }],
  },
  {
    name: 'conflicts',
    path: '/plans/p1/conflicts',
    ready: '[data-testid="sync-conflicts-back"]',
    readyAfter: '[data-testid="sync-conflict-conf-visual-1"]',
    targets: KEY_TARGETS,
    checks: [
      focusChromeCheck(),
      mobileHeaderCheck({
        header: '.ta-page-header',
        back: '.ta-back-button',
        title: '.ta-page-header__title',
      }),
    ],
  },
  {
    name: 'draft',
    path: '/plans/p1/drafts/draft-visual-1',
    ready: '[data-testid="draft-workspace"]',
    readyAfter: '[data-testid="draft-itinerary-pane"]',
    settle: { ms: 500 },
    targets: KEY_TARGETS,
    checks: [
      focusChromeCheck(),
      mobileHeaderCheck({
        header: '.ta-workspace__head',
        back: '.ta-page-header .ta-back-button',
        title: '.ta-workspace__trip-title',
      }),
    ],
  },
  {
    name: 'draft-place-map',
    path: '/plans/p1/drafts/draft-visual-1',
    ready: PLACE_MAP_ACTION,
    steps: [{ press: { selector: PLACE_MAP_ACTION, key: 'Space' } }],
    readyAfterByTarget: LOCATED_MAP,
    targets: KEY_TARGETS,
    checks: [
      { type: 'visible-within-viewport', selector: '[data-testid="trip-map-overlay"]', targets: MOBILE_TARGETS },
    ],
  },
  {
    name: 'draft-place-map-editing',
    path: '/plans/p1/drafts/draft-visual-1',
    ready: '[data-testid="draft-edit-toggle"]',
    steps: [{ click: '[data-testid="draft-edit-toggle"]' }],
    readyAfter: '[data-ta-editing="1"] .ta-place-map-action',
    targets: MOBILE_TARGETS,
    checks: [{ type: 'place-map-touch-target' }],
  },
  {
    name: 'draft-compare',
    path: '/plans/p1/drafts/draft-visual-1',
    ready: '[data-testid="draft-workspace"]',
    steps: [
      {
        waitFor: '[data-testid="draft-mode-compare"]',
        click: '[data-testid="draft-mode-compare"]',
      },
    ],
    readyAfter: '[data-testid="draft-compare-pane"]',
    settle: { ms: 500 },
    targets: STANDARD_TARGETS,
    checks: [
      focusChromeCheck(),
      mobileHeaderCheck({
        header: '.ta-workspace__head',
        back: '.ta-page-header .ta-back-button',
        title: '.ta-workspace__trip-title',
      }),
    ],
  },
  {
    name: 'archives',
    path: '/plans/p1/itinerary',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [
      { click: '[data-testid="archives-open"]', targets: ['desktop'] },
      { click: '[data-testid="detail-more"]', targets: MOBILE_TARGETS },
      {
        waitFor: '[data-testid="menu-archives"]',
        click: '[data-testid="menu-archives"]',
        targets: MOBILE_TARGETS,
      },
    ],
    readyAfter: '[data-testid="archives-panel"]',
    settle: { ms: 500 },
    targets: KEY_TARGETS,
    checks: [
      workspaceChromeCheck({ requireBackdrop: true }),
      mobileHeaderCheck({
        header: '.ta-archives-head',
        back: '.ta-sheet-head__close',
        title: '.ta-archives-head__title',
      }),
    ],
  },
  {
    name: 'archive-preview',
    path: '/plans/p1/archives/archive-visual-1',
    ready: '[data-testid="archive-preview-page"]',
    readyAfter: '[data-testid="archive-preview-title"]',
    settle: { ms: 400 },
    targets: KEY_TARGETS,
    checks: [
      mobileHeaderCheck({
        header: '.ta-archive-head',
        back: '.ta-back-button',
        title: '.ta-share-head__title',
      }),
    ],
  },
  {
    name: 'template',
    path: '/templates',
    ready: '[data-testid="template-back"]',
    settle: { ms: 400 },
    targets: KEY_TARGETS,
    checks: [
      mobileHeaderCheck({
        header: '.ta-page-header',
        back: '.ta-back-button',
        title: '.ta-page-header__title',
        top: 48,
      }),
    ],
  },
  {
    name: 'share',
    path: '/s/visual-share',
    ready: '.ta-share-trip article.daycard',
    settle: { ms: 500 },
    targets: STANDARD_TARGETS,
  },
  {
    name: 'plans-empty',
    path: '/plans',
    fixture: 'plans-empty',
    ready: '[data-testid="empty-state"]',
    targets: STANDARD_TARGETS,
  },
  {
    name: 'plans-error',
    path: '/plans',
    fixture: 'plans-error',
    ready: '[data-testid="plan-list-error"]',
    targets: STANDARD_TARGETS,
  },
  {
    name: 'plans-loading',
    path: '/plans',
    fixture: 'plans-loading',
    ready: '.ta-skeleton',
    targets: STANDARD_TARGETS,
  },
  {
    name: 'plans-opening',
    path: '/plans',
    fixture: 'plans-opening',
    ready: '[data-testid="open-itinerary"]',
    pauseClock: true,
    steps: [{ click: '[data-testid="open-itinerary"]', advanceClockMs: 500 }],
    readyAfter: '[data-testid="plan-card-p1"]',
    targets: KEY_TARGETS,
  },
  {
    name: 'plans-delete-confirm',
    path: '/plans',
    ready: '[data-testid="plan-card-p1"]',
    steps: [
      { waitFor: '[data-testid="plan-more"]', click: '[data-testid="plan-more"]' },
      { waitFor: '[data-testid="plan-delete"]', click: '[data-testid="plan-delete"]' },
    ],
    readyAfter: '[role="dialog"]',
    checks: [{ type: 'visible-within-viewport', selector: '[role="dialog"]' }],
    targets: STANDARD_TARGETS,
  },
  {
    name: 'receipt-long',
    path: '/plans/p1/expenses',
    fixture: 'receipt-long',
    ready: '[data-testid="expense-card-e1"]',
    steps: [
      { click: '[data-testid="expense-card-e1"]' },
      { click: '[data-testid="receipt-expense-e1"]:visible' },
      { click: '[data-testid="receipt-file-pick"]' },
    ],
    readyAfter: '[data-testid="receipt-upload-submit"]:enabled',
    targets: MOBILE_TARGETS,
  },
  {
    name: 'expenses-detail',
    path: '/plans/p1/expenses',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [{ waitFor: '[data-testid="expense-card-e1"]', click: '[data-testid="expense-card-e1"]' }],
    readyAfter: '[data-testid="expense-detail"]',
    targets: MOBILE_TARGETS,
    checks: [workspaceChromeCheck({ requireBackdrop: true }), { type: 'sheet-drag' }],
  },
  {
    name: 'expenses-confirm-delete',
    path: '/plans/p1/expenses',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [
      { waitFor: '[data-testid="expense-card-e1"], [data-testid="expense-row-e1"] .ta-ledger__open',
        click: '[data-testid="expense-card-e1"], [data-testid="expense-row-e1"] .ta-ledger__open' },
      { waitFor: '[data-testid="delete-expense-e1"]', click: '[data-testid="delete-expense-e1"]' },
    ],
    readyAfter: '[role="alertdialog"]',
    settle: { ms: 500 },
    targets: KEY_TARGETS,
    checks: [workspaceChromeCheck({ requireBackdrop: true }),
      { type: 'visible-within-viewport', selector: '[role="alertdialog"]' }, { type: 'expense-confirm-delete' }],
  },
  {
    name: 'expenses-create-after-delete',
    path: '/plans/p1/expenses',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [
      { waitFor: '[data-testid="expense-card-e1"]', click: '[data-testid="expense-card-e1"]' },
      { waitFor: '[data-testid="delete-expense-e1"]', click: '[data-testid="delete-expense-e1"]' },
      { waitFor: '[data-testid="expense-delete-confirm"]', click: '[data-testid="expense-delete-confirm"]' },
      { waitFor: '[data-testid="add-expense"]', click: '[data-testid="add-expense"]' },
    ],
    readyAfter: '.ta-expense-drawer [data-testid="expense-submit"]',
    targets: MOBILE_TARGETS,
    checks: [{ type: 'expense-sheet-after-delete' }],
  },
  {
    name: 'expenses-create',
    path: '/plans/p1/expenses',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [
      { waitFor: '[data-testid="add-expense"]', click: '[data-testid="add-expense"]' },
    ],
    readyAfter: '[role="dialog"]',
    settle: { ms: 500 },
    targets: KEY_TARGETS,
    checks: [
      { type: 'sheet-drag', targets: MOBILE_TARGETS },
      workspaceChromeCheck({ requireBackdrop: true }),
      { type: 'visible-within-viewport', selector: '[role="dialog"]' },
    ],
  },
  {
    name: 'expenses-confirm-discard',
    path: '/plans/p1/expenses',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [
      { waitFor: '[data-testid="add-expense"]', click: '[data-testid="add-expense"]' },
      { fill: { selector: '[data-testid="expense-unit-price"]', value: '12.34' } },
      { click: '[data-testid="expense-dialog-close"]' },
    ],
    readyAfter: '[role="alertdialog"]',
    targets: MOBILE_TARGETS,
    checks: [{ type: 'visible-within-viewport', selector: '[role="alertdialog"]' }],
  },
  {
    name: 'itinerary-record',
    path: '/plans/p1/itinerary',
    ready: '[data-testid="plan-workspace-header"]',
    steps: [
      { waitFor: '[data-testid="record-button"]', click: '[data-testid="record-button"]' },
    ],
    readyAfter: '[data-testid="record-panel"]',
    settle: { ms: 500 },
    targets: KEY_TARGETS,
    checks: [
      { type: 'sheet-drag', targets: MOBILE_TARGETS },
      workspaceChromeCheck({ requireBackdrop: true }),
      {
        type: 'visible-within-viewport',
        selector: '[data-testid="record-panel"]',
        targets: MOBILE_TARGETS,
      },
    ],
  },
  {
    name: 'profile',
    path: '/plans/p1/profile',
    fixture: 'profile-saving',
    ready: '[data-testid="profile-back"]',
    readyAfter: '[data-testid="profile-save"]',
    settle: { ms: 300 },
    targets: KEY_TARGETS,
    // 计划资料已改为工作区上的任务弹窗（桌面居中 / 移动全屏 sheet），不再走专注子页壳。
    checks: [
      { type: 'visible-within-viewport', selector: '[data-testid="profile-dialog"]' },
      mobileHeaderCheck({
        header: '.ta-profile-head',
        back: '.ta-sheet-head__close',
        title: '.ta-profile-head__title',
      }),
    ],
  },
  {
    name: 'profile-participant',
    path: '/plans/p1/profile',
    fixture: 'profile-participant',
    ready: '[data-testid="profile-back"]',
    readyAfter: '[data-testid="profile-readonly"]',
    settle: { ms: 300 },
    targets: KEY_TARGETS,
    checks: [
      { type: 'visible-within-viewport', selector: '[data-testid="profile-dialog"]' },
      mobileHeaderCheck({
        header: '.ta-profile-head',
        back: '.ta-sheet-head__close',
        title: '.ta-profile-head__title',
      }),
    ],
  },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function parseArgs(argv) {
  const options = { update: false, checkOnly: false, targets: null, pages: null };
  for (const arg of argv) {
    if (arg === '--update') options.update = true;
    else if (arg === '--check-only') options.checkOnly = true;
    else if (arg.startsWith('--target=')) {
      options.targets = arg.slice('--target='.length).split(',').filter(Boolean);
    } else if (arg.startsWith('--page=')) {
      options.pages = arg.slice('--page='.length).split(',').filter(Boolean);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (options.update && options.checkOnly) {
    throw new Error('--update 与 --check-only 不能同时使用');
  }
  for (const target of options.targets ?? []) {
    if (!TARGETS.some((item) => item.name === target)) {
      throw new Error(`未知 target：${target}`);
    }
  }
  for (const page of options.pages ?? []) {
    if (!PAGES.some((item) => item.name === page)) {
      throw new Error(`未知 page：${page}`);
    }
  }
  return options;
}

function resolveViteBin() {
  // vite 声明在 apps/web；npm 可能把它提升到根 node_modules，也可能留在 apps/web/node_modules
  const webRequire = createRequire(join(REPO_ROOT, 'apps', 'web', 'package.json'));
  const viteRoot = dirname(webRequire.resolve('vite/package.json'));
  return join(viteRoot, 'bin', 'vite.js');
}

function buildFixtureApp() {
  const viteBin = resolveViteBin();
  const result = spawnSync(process.execPath, [viteBin, 'build', '--logLevel', 'warn'], {
    cwd: HERE,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'production' },
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`视觉 fixture 构建失败（exit ${result.status}）`);
}

function relativeFromDist(file) {
  const rel = pathRelative(DIST_DIR, file);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel;
}

function readMaxDiffPixels() {
  const raw = (process.env.VISUAL_MAX_DIFF_PIXELS ?? '0').trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`VISUAL_MAX_DIFF_PIXELS 必须是非负整数：${raw}`);
  }
  return Number(raw);
}

function startStaticServer() {
  const server = createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = resolve(DIST_DIR, relative);
      if (relativeFromDist(file) === null || !existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const body = readFileSync(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(error instanceof Error ? error.message : String(error));
    }
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        rejectListen(new Error('无法获取视觉测试静态服务器端口'));
        return;
      }
      resolveListen({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}

async function openWebStartup(page, url) {
  // 用真实 Web 外壳，留住入口脚本接管前的短暂状态。
  await page.route(`${url}/web-startup`, (route) => route.fulfill({
    path: join(REPO_ROOT, 'apps/web/index.html'),
    contentType: 'text/html; charset=utf-8',
  }));
  await page.route(`${url}/favicon.svg`, (route) => route.fulfill({
    path: join(REPO_ROOT, 'apps/web/public/favicon.svg'),
  }));
  await page.route(`${url}/src/main.tsx`, (route) => route.fulfill({
    body: '',
    contentType: 'text/javascript',
  }));
  await page.goto(`${url}/web-startup`);
  const visibility = await page.locator('.ta-boot').evaluate((element) => {
    const [reveal] = element.getAnimations();
    reveal.pause();
    reveal.currentTime = 399;
    const before = getComputedStyle(element).visibility;
    reveal.currentTime = 401;
    return [before, getComputedStyle(element).visibility];
  });
  if (visibility[0] !== 'hidden' || visibility[1] !== 'visible') {
    throw new Error(`Web 启动提示应在 400ms 后显示，实际状态：${visibility.join(' → ')}`);
  }
}

function readPng(file) {
  return PNG.sync.read(readFileSync(file));
}

function comparePng(actualFile, baselineFile, diffFile, maxDiff) {
  const actual = readPng(actualFile);
  const baseline = readPng(baselineFile);
  if (actual.width !== baseline.width || actual.height !== baseline.height) {
    return {
      ok: false,
      reason: `尺寸不一致 actual=${actual.width}x${actual.height} baseline=${baseline.width}x${baseline.height}`,
      diffPixels: null,
    };
  }
  const diff = new PNG({ width: actual.width, height: actual.height });
  const diffPixels = pixelmatch(actual.data, baseline.data, diff.data, actual.width, actual.height, {
    threshold: 0.1,
    includeAA: false,
    alpha: 0.5,
    diffColor: [255, 0, 0],
  });
  if (diffPixels > maxDiff) {
    mkdirSync(dirname(diffFile), { recursive: true });
    writeFileSync(diffFile, PNG.sync.write(diff));
    return { ok: false, reason: `像素差异 ${diffPixels}（允许 ${maxDiff}）`, diffPixels };
  }
  return { ok: true, reason: '', diffPixels };
}

function resolveForTarget(value, targetName) {
  if (!value) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return typeof value[targetName] === 'string' ? value[targetName] : undefined;
  }
  return undefined;
}

async function readChromeGeometry(page, shellOption) {
  return page.evaluate((requestedShell) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isVisible = (element) => {
      if (!(element instanceof Element)) return false;
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };
    const visibleElements = (selector) =>
      [...document.querySelectorAll(selector)].filter((element) => isVisible(element));
    const boxOf = (element) => {
      const box = element.getBoundingClientRect();
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const zIndexOf = (element) => {
      let highest = 0;
      for (let current = element; current; current = current.parentElement) {
        const value = Number.parseInt(getComputedStyle(current).zIndex, 10);
        if (Number.isFinite(value)) highest = Math.max(highest, value);
      }
      return highest;
    };
    const describe = (selector) => {
      const element = visibleElements(selector)[0];
      if (!element) return null;
      return {
        selector,
        className: typeof element.className === 'string' ? element.className : '',
        testId: element.getAttribute('data-testid') ?? '',
        rect: boxOf(element),
        zIndex: zIndexOf(element),
      };
    };
    const countVisible = (selector) => visibleElements(selector).length;
    // 覆盖层子页（存档预览 / 草稿工作台）压在工作区之上：工作区保持挂载但按 focus 壳检查，
    // 其顶栏 / 底栏被覆盖且 inert，不计入专注页的常驻 chrome 违规。
    const overlayVisible = countVisible('.ta-plan-overlay') > 0;
    const workspaceVisible = !overlayVisible && countVisible('.ta-plan-shell') > 0;
    const focusVisible = countVisible('.ta-focus-shell') > 0;
    const detectedShell = workspaceVisible ? 'workspace' : focusVisible ? 'focus' : 'none';
    const chromeCount = (selector) => (overlayVisible ? 0 : countVisible(selector));
    const shell = requestedShell && requestedShell !== 'auto' ? requestedShell : detectedShell;
    const focusMain = describe('.ta-focus-shell > main.ta-content');
    const focusMainElement = visibleElements('.ta-focus-shell > main.ta-content')[0] ?? null;
    const focusChildren = focusMainElement
      ? [...focusMainElement.children].filter((child) => isVisible(child)).map((child) => ({
          className: typeof child.className === 'string' ? child.className : '',
          rect: boxOf(child),
        }))
      : [];
    const backdrops = [...document.querySelectorAll('.MuiBackdrop-root, .ta-rec__backdrop')]
      .filter((element) => isVisible(element))
      .map((element) => ({
        className: typeof element.className === 'string' ? element.className : '',
        rect: boxOf(element),
        zIndex: zIndexOf(element),
      }));
    const persistentChrome = [...document.querySelectorAll(
      '.ta-topbar, .ta-tabbar, .ta-plan-topbar, .ta-plan-header, .ta-plan-bottombar',
    )]
      .filter((element) => isVisible(element))
      .map((element) => (typeof element.className === 'string' ? element.className : ''));
    return {
      vw,
      vh,
      shell,
      detectedShell,
      bodyShell: document.body.dataset.planShell ?? '',
      counts: {
        globalTopbar: chromeCount('.ta-topbar'),
        globalTabbar: chromeCount('.ta-tabbar'),
        planTopbar: chromeCount('.ta-plan-topbar'),
        planHeader: chromeCount('.ta-plan-header'),
        planBottombar: chromeCount('.ta-plan-bottombar'),
        planNav: chromeCount('.ta-plan-nav'),
        detailTabs: chromeCount('[data-testid="detail-tabs"]'),
        workspaceHeader: chromeCount('[data-testid="plan-workspace-header"]'),
      },
      workspaceHeader: describe('[data-testid="plan-workspace-header"]'),
      bottomBar: describe('.ta-plan-bottombar'),
      bottomNav: describe('.ta-plan-bottombar[data-testid="detail-tabs"]'),
      content: describe('.ta-plan-shell > main.ta-plan-body'),
      focusShell: describe('.ta-focus-shell'),
      focusMain,
      focusMainOverflowY: focusMainElement ? getComputedStyle(focusMainElement).overflowY : '',
      focusChildren,
      backdrops,
      persistentChrome,
    };
  }, shellOption ?? 'auto');
}

function assertRectInsideViewport(errors, label, rect, vw, vh) {
  const epsilon = 1;
  if (!rect) {
    errors.push(`未找到 ${label}`);
    return;
  }
  if (
    rect.left < -epsilon ||
    rect.top < -epsilon ||
    rect.right > vw + epsilon ||
    rect.bottom > vh + epsilon
  ) {
    errors.push(
      `${label} 超出视口 ` +
        `(${Math.round(rect.left)},${Math.round(rect.top)})–` +
        `(${Math.round(rect.right)},${Math.round(rect.bottom)})，视口 ${vw}×${vh}`,
    );
  }
}

function assertBackdropCoverage(errors, backdrops, behindRect, behindZ, label) {
  const epsilon = 1;
  if (!behindRect) return;
  const covered = backdrops.some(
    (backdrop) =>
      backdrop.rect.left <= behindRect.left + epsilon &&
      backdrop.rect.right >= behindRect.right - epsilon &&
      backdrop.rect.top <= behindRect.top + epsilon &&
      backdrop.rect.bottom >= behindRect.bottom - epsilon &&
      backdrop.zIndex > behindZ,
  );
  if (!covered) {
    errors.push(`${label} 的遮罩未覆盖底栏或层级未高于底栏`);
  }
}

async function runChromeGeometryCheck(page, check) {
  const geometry = await readChromeGeometry(page, check.shell);
  const { vw, vh, shell, counts } = geometry;
  const errors = [];
  const epsilon = 1;

  if (shell === 'workspace') {
    if (geometry.detectedShell !== 'workspace') errors.push('未检测到计划工作区壳 .ta-plan-shell');
    if (geometry.bodyShell !== 'workspace') {
      errors.push(`body data-plan-shell 应为 workspace，实际为「${geometry.bodyShell || '未设置'}」`);
    }
    if (counts.globalTopbar > 0 || counts.globalTabbar > 0) {
      errors.push('计划工作区内出现全局顶栏或全局底栏');
    }
    if (vw <= 768) {
      if (counts.planTopbar !== 1 || !geometry.workspaceHeader) {
        errors.push('移动端工作区缺少 plan-workspace-header 顶栏');
      }
      if (counts.planHeader !== 0 || counts.planNav !== 0) {
        errors.push('移动端工作区出现桌面端头部或桌面分区导航');
      }
      if (counts.planBottombar !== 1 || !geometry.bottomBar) {
        errors.push('移动端工作区缺少底部分区栏 .ta-plan-bottombar');
      }
      if (!geometry.bottomNav || counts.detailTabs !== 1) {
        errors.push(`移动端工作区底栏应恰有一个 detail-tabs，实际 ${counts.detailTabs} 个`);
      }
      const expectedChrome = ['ta-plan-bottombar', 'ta-plan-topbar'];
      const actualChrome = geometry.persistentChrome
        .map((className) => expectedChrome.find((token) => className.split(/\s+/).includes(token)))
        .filter(Boolean)
        .sort();
      if (
        geometry.persistentChrome.length !== 2 ||
        actualChrome[0] !== expectedChrome[0] ||
        actualChrome[1] !== expectedChrome[1]
      ) {
        errors.push(
          `移动端工作区常驻 chrome 应只有顶栏与底栏，实际为 [${geometry.persistentChrome.join(', ')}]`,
        );
      }
      assertRectInsideViewport(errors, '工作区顶栏', geometry.workspaceHeader?.rect, vw, vh);
      assertRectInsideViewport(errors, '工作区底栏', geometry.bottomBar?.rect, vw, vh);
      assertRectInsideViewport(errors, '正文滚动区', geometry.content?.rect, vw, vh);
      if (geometry.bottomBar) {
        if (geometry.bottomBar.rect.bottom < vh - 2) {
          errors.push(`工作区底栏未贴底：bottom=${Math.round(geometry.bottomBar.rect.bottom)}，视口高 ${vh}`);
        }
        if (geometry.bottomBar.rect.left > 1 || geometry.bottomBar.rect.right < vw - 1) {
          errors.push('工作区底栏未横跨视口宽度');
        }
      }
      if (geometry.workspaceHeader && geometry.content) {
        if (geometry.content.rect.top < geometry.workspaceHeader.rect.bottom - epsilon) {
          errors.push('正文滚动区与工作区顶栏重叠');
        }
      }
      if (geometry.content && geometry.bottomBar) {
        if (geometry.content.rect.bottom > geometry.bottomBar.rect.top + epsilon) {
          errors.push(
            `正文滚动区与底栏重叠：content.bottom=${Math.round(geometry.content.rect.bottom)}，` +
              `bottomBar.top=${Math.round(geometry.bottomBar.rect.top)}`,
          );
        }
      }
      if (geometry.bottomBar) {
        if (check.requireBackdrop && geometry.backdrops.length === 0) {
          errors.push('期望出现覆盖底栏的弹层遮罩，但未找到可见 backdrop');
        }
        if (geometry.backdrops.length > 0) {
          assertBackdropCoverage(
            errors,
            geometry.backdrops,
            geometry.bottomBar.rect,
            geometry.bottomBar.zIndex,
            '工作区弹层',
          );
        }
      }
    } else {
      if (counts.planHeader !== 1 || !geometry.workspaceHeader) {
        errors.push('桌面端工作区缺少 plan-workspace-header');
      }
      if (counts.planBottombar !== 0) errors.push('桌面端工作区不应出现移动底栏');
    }
  } else if (shell === 'focus') {
    if (geometry.detectedShell !== 'focus') errors.push('未检测到专注子页壳 .ta-focus-shell');
    if (geometry.bodyShell !== 'focus') {
      errors.push(`body data-plan-shell 应为 focus，实际为「${geometry.bodyShell || '未设置'}」`);
    }
    if (
      counts.globalTopbar > 0 ||
      counts.globalTabbar > 0 ||
      counts.planTopbar > 0 ||
      counts.planHeader > 0 ||
      counts.planBottombar > 0 ||
      counts.planNav > 0
    ) {
      errors.push('专注子页壳不应包含全局或计划常驻顶栏/底栏');
    }
    assertRectInsideViewport(errors, '专注壳', geometry.focusShell?.rect, vw, vh);
    if (geometry.focusShell) {
      if (geometry.focusShell.rect.bottom < vh - 2) {
        errors.push(`专注壳未占满视口高度：bottom=${Math.round(geometry.focusShell.rect.bottom)}`);
      }
    }
    assertRectInsideViewport(errors, '专注壳滚动区', geometry.focusMain?.rect, vw, vh);
    if (geometry.focusMain) {
      if (geometry.focusMain.rect.bottom < vh - 2) {
        errors.push(`专注壳滚动区未占满视口高度：bottom=${Math.round(geometry.focusMain.rect.bottom)}`);
      }
      if (geometry.focusMainOverflowY === 'hidden') {
        for (const child of geometry.focusChildren) {
          if (child.rect.bottom > geometry.focusMain.rect.bottom + epsilon) {
            errors.push(
              `专注壳 flush 直接子元素超出视口底部：.${child.className || '(无类名)'} ` +
                `bottom=${Math.round(child.rect.bottom)} > ${Math.round(geometry.focusMain.rect.bottom)}`,
            );
          }
        }
      }
    }
  } else {
    errors.push(`无法识别壳类型（期望 ${check.shell ?? 'workspace/focus'}）`);
  }

  if (errors.length > 0) {
    throw new Error(`布局检查失败（chrome-geometry）：${errors.join('；')}`);
  }
}

// 只格式化手算期望，不调用被测的金额格式化函数。
function expectedYuan(cents, fixed = false) {
  const yuan = (cents / 100).toFixed(2);
  return `¥${fixed ? yuan : yuan.replace(/\.00$/, '')}`;
}

async function assertVisibleText(scope, text) {
  await scope.getByText(text, { exact: true }).waitFor({ state: 'visible', timeout: 3000 });
}

async function checkExpenseLedger(page, mobile) {
  const { members, expected } = expenseScenario;
  const nameByRole = Object.fromEntries(members.map(({ role, display_name }) => [role, display_name]));
  const assertDetail = async (bill, expenseId) => {
    const row = page.getByTestId(`expense-${mobile ? 'card' : 'row'}-${expenseId}`);
    const billExpected = expected.bills[bill];
    const total = expectedYuan(billExpected.amountCents, true);
    await assertVisibleText(row, total);
    await assertVisibleText(row, `我承担 ${expectedYuan(billExpected.shares.owner, true)}`);
    await (mobile ? row : row.getByRole('button').filter({ hasText: total })).click();
    const detail = page.getByTestId('expense-detail');
    await assertVisibleText(detail.locator('.ta-bill-detail__total'), total);
    for (const { role, display_name } of members) {
      const share = detail.locator('.ta-bill-pair').filter({
        has: page.getByText(new RegExp(`^${display_name}(?:（我）)?(?: · 含尾差 1 分)?$`)),
      });
      await assertVisibleText(share, expectedYuan(billExpected.shares[role], true));
    }
    await page.getByRole('button', { name: '返回账单', exact: true }).click();
    await detail.waitFor({ state: 'hidden', timeout: 3000 });
  };

  if (mobile) {
    const compact = page.locator('.ta-ledger__compact');
    await assertVisibleText(compact, `全程共同支出 ${expectedYuan(expected.totalCents, true)}`);
    await assertVisibleText(compact, expectedYuan(expected.totalCents, true));
    await compact.getByRole('button', { name: '查看结算' }).click();
  }
  const summary = page.locator('.ta-expense-page__summary');
  await assertVisibleText(summary.getByText('团队总支出（全部记录金额）', { exact: true }).locator('+ div'), expectedYuan(expected.totalCents));
  await assertVisibleText(summary.getByText('全部记录人均（÷3）', { exact: true }).locator('+ div'), expectedYuan(expected.averageCents));

  const panel = page.getByTestId('settlement-panel');
  for (const { role, display_name } of members) {
    const row = panel.locator('.ta-settle-grid > div').filter({
      has: page.getByText(display_name, { exact: true }),
    });
    const cells = row.locator(':scope > div');
    const net = expected.net[role];
    for (const [index, text] of [
      display_name,
      expectedYuan(expected.due[role]),
      expectedYuan(expected.paid[role]),
      `${net > 0 ? '应收' : '应付'} ${expectedYuan(Math.abs(net))}`,
    ].entries()) {
      await assertVisibleText(cells.nth(index), text);
    }
  }
  const transfers = panel.getByRole('listitem');
  const expectedTransfers = expected.transfers.map(({ from, to, amount }) =>
    `${nameByRole[from]} → ${nameByRole[to]} ${expectedYuan(amount)}`);
  for (const transfer of expectedTransfers) await assertVisibleText(panel, transfer);
  assert.deepEqual(await transfers.allInnerTexts(), expectedTransfers, '结算建议须逐笔匹配手算结果');
  if (mobile) {
    await page.getByRole('button', { name: '收起结算' }).click();
    await panel.waitFor({ state: 'hidden', timeout: 3000 });
  }

  await assertDetail('lunch', 'e1');
  await assertDetail('shuttle', 'e2');
}

async function runLayoutChecks(page, pageDef, targetName) {
  const checks = [...DEFAULT_CHECKS, ...(pageDef.checks ?? [])];
  for (const check of checks) {
    if (check.targets && !check.targets.includes(targetName)) continue;
    if (check.type === 'plan-expense-total') {
      await assertVisibleText(page.getByTestId('plan-card-p1'), `团队支出 ${expectedYuan(expenseScenario.expected.totalCents)}`);
      continue;
    }
    if (check.type === 'expense-ledger') {
      // 展开结算、打开详情会改变滚动和焦点；在独立页面断言，不打扰原截图。
      const ledger = await page.context().newPage();
      try {
        await ledger.goto(page.url());
        await ledger.waitForSelector(pageDef.readyAfter, { timeout: 15000 });
        await checkExpenseLedger(ledger, MOBILE_TARGETS.includes(targetName));
      } finally {
        await ledger.close();
      }
      continue;
    }
    if (check.type === 'no-horizontal-overflow') {
      const metrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const body = document.body;
        return {
          viewportWidth: window.innerWidth,
          scrollWidth: Math.max(doc.scrollWidth, body?.scrollWidth ?? 0),
        };
      });
      if (metrics.scrollWidth > metrics.viewportWidth + 1) {
        throw new Error(
          `布局检查失败：页面横向溢出，内容宽 ${metrics.scrollWidth}px，视口 ${metrics.viewportWidth}px`,
        );
      }
      continue;
    }
    if (check.type === 'sheet-drag') {
      const handle = page.locator('.ta-expense-sheet__handle');
      const box = await handle.boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const session = await page.context().newCDPSession(page);
      const touch = (type, dy) => session.send('Input.dispatchTouchEvent', {
        type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: y + dy }],
      });
      try {
        await touch('touchStart', 0);
        await touch('touchMove', 18);
        const moved = await handle.boundingBox();
        const opacity = await page.locator('.ta-expense-drawer').evaluate((paper) =>
          Number(getComputedStyle(paper.parentElement.querySelector('.MuiBackdrop-root')).opacity));
        await touch('touchEnd');
        if (Math.abs(moved.y - box.y - 18) > 2 || opacity >= 1 || opacity <= 0) {
          throw new Error(`抽屉拖动未跟手或遮罩未渐隐：${moved.y - box.y}px，opacity=${opacity}`);
        }
        await page.waitForFunction((top) => {
          const current = document.querySelector('.ta-expense-sheet__handle')?.getBoundingClientRect();
          return current && Math.abs(current.y - top) < 1;
        }, box.y, { timeout: 1200 });
      } finally {
        await session.detach();
      }
      continue;
    }
    if (check.type === 'expense-confirm-delete') {
      const dialog = page.getByRole('alertdialog', { name: '删除这笔账单？' });
      await assertVisibleText(dialog, expectedYuan(expenseScenario.expected.bills.lunch.amountCents, true));
      await dialog.getByText(/青川老街午餐/).waitFor({ state: 'visible' });
      await dialog.getByRole('button', { name: '取消' }).click({ trial: true });
      await dialog.getByRole('button', { name: '确认删除' }).click({ trial: true });
      continue;
    }
    if (check.type === 'expense-sheet-after-delete') {
      const dialog = page.getByRole('dialog', { name: '记一笔' });
      const save = dialog.getByTestId('expense-submit');
      await save.click({ trial: true });
      const button = await save.boundingBox();
      if (await page.getByTestId('expense-undo').count() || await page.getByTestId('expense-card-e1').count() ||
          !await page.getByTestId('expense-card-e2').count() || !button || button.y + button.height > page.viewportSize().height) {
        throw new Error('确认删除后仅目标账单消失，记账抽屉不应显示撤销通知，保存按钮须完整可用');
      }
      continue;
    }
    if (check.type === 'place-map-touch-target') {
      const metrics = await page.locator(PLACE_MAP_ACTION).first().evaluate((button) => {
        const edit = button.closest('.nodebody')?.querySelector('[data-ta-row-action="edit"]');
        const box = button.getBoundingClientRect();
        const hit = getComputedStyle(button, '::after');
        const top = box.top + Number.parseFloat(hit.top);
        const right = box.right - Number.parseFloat(hit.right);
        const left = box.left + Number.parseFloat(hit.left);
        const bottom = box.bottom - Number.parseFloat(hit.bottom);
        const centerX = box.left + box.width / 2;
        return {
          width: right - left,
          height: bottom - top,
          hit: [top + 2, bottom - 2].every((y) => [left + 2, centerX, right - 2].every((x) =>
            button.contains(document.elementFromPoint(x, y)))),
          editClear: Boolean(edit && (right <= edit.getBoundingClientRect().left || left >= edit.getBoundingClientRect().right)),
        };
      });
      if (metrics.width < 44 || metrics.height < 44 || !metrics.hit || !metrics.editClear) {
        throw new Error(`地点地图按钮热区不足或遮挡编辑按钮：${JSON.stringify(metrics)}`);
      }
      continue;
    }
    if (check.type === 'visible-within-viewport') {
      const rect = await page.evaluate((selector) => {
        for (const element of document.querySelectorAll(selector)) {
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          const visible =
            box.width > 0 &&
            box.height > 0 &&
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            Number(style.opacity) > 0;
          if (!visible) continue;
          return {
            left: box.left,
            top: box.top,
            right: box.right,
            bottom: box.bottom,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          };
        }
        return null;
      }, check.selector);
      if (!rect) throw new Error(`布局检查失败：未找到可见元素 ${check.selector}`);
      const epsilon = 1;
      const outside =
        rect.left < -epsilon ||
        rect.top < -epsilon ||
        rect.right > rect.viewportWidth + epsilon ||
        rect.bottom > rect.viewportHeight + epsilon;
      if (outside) {
        throw new Error(
          `布局检查失败：${check.selector} 超出视口 ` +
            `(${Math.round(rect.left)},${Math.round(rect.top)})–` +
            `(${Math.round(rect.right)},${Math.round(rect.bottom)})，` +
            `视口 ${rect.viewportWidth}×${rect.viewportHeight}`,
        );
      }
      continue;
    }
    if (check.type === 'chrome-geometry') {
      await runChromeGeometryCheck(page, check);
      continue;
    }
    if (check.type === 'mobile-header-bar') {
      // E 类回归守卫：手机端「返回 + 标题」页头统一几何（满宽 58px、返回 44px 贴左、标题起点 58px / 17px / 600）。
      const result = await page.evaluate(
        ({ headerSelector, backSelector, titleSelector }) => {
          const header = document.querySelector(headerSelector);
          if (!header) return { ok: false, reason: `未找到页头 ${headerSelector}` };
          const hs = getComputedStyle(header);
          const hr = header.getBoundingClientRect();
          if (hs.display === 'none' || hs.visibility === 'hidden' || hr.width === 0 || hr.height === 0) {
            return { ok: false, reason: `页头不可见 ${headerSelector}` };
          }
          const back = header.querySelector(backSelector);
          if (!back) return { ok: false, reason: `未找到返回按钮 ${backSelector}` };
          const title = header.querySelector(titleSelector);
          if (!title) return { ok: false, reason: `未找到标题 ${titleSelector}` };
          const br = back.getBoundingClientRect();
          const tr = title.getBoundingClientRect();
          const ts = getComputedStyle(title);
          return {
            ok: true,
            viewportWidth: window.innerWidth,
            header: { left: hr.left, right: hr.right, top: hr.top, height: hr.height },
            back: { left: br.left, top: br.top, width: br.width, height: br.height },
            title: {
              left: tr.left,
              fontSize: parseFloat(ts.fontSize),
              fontWeight: Number(ts.fontWeight),
              lineHeight: parseFloat(ts.lineHeight),
              whiteSpace: ts.whiteSpace,
              overflow: ts.overflow,
              textOverflow: ts.textOverflow,
            },
          };
        },
        { headerSelector: check.header, backSelector: check.back, titleSelector: check.title },
      );
      if (!result.ok) throw new Error(`布局检查失败（mobile-header-bar）：${result.reason}`);
      const errors = [];
      const near = (a, b, tolerance = 1.5) => Math.abs(a - b) <= tolerance;
      if (!near(result.header.left, 0) || !near(result.header.right, result.viewportWidth)) {
        errors.push(`页头未满宽 (左=${result.header.left.toFixed(1)}, 右=${result.header.right.toFixed(1)}, 视口=${result.viewportWidth})`);
      }
      if (!near(result.header.top, check.top ?? 0)) {
        errors.push(`页头顶部=${result.header.top.toFixed(1)}px，应为 ${check.top ?? 0}px`);
      }
      if (!near(result.header.height, 58)) {
        errors.push(`页头高度=${result.header.height.toFixed(1)}px，应为 58px`);
      }
      if (!near(result.back.left, 8)) {
        errors.push(`返回按钮 x=${result.back.left.toFixed(1)}px，应为 8px`);
      }
      if (!near(result.back.width, 44) || !near(result.back.height, 44)) {
        errors.push(`返回按钮尺寸=${result.back.width.toFixed(1)}×${result.back.height.toFixed(1)}px，应为 44×44px`);
      }
      const expectedBackTop = result.header.top + (result.header.height - result.back.height) / 2;
      if (!near(result.back.top, expectedBackTop)) {
        errors.push(`返回按钮未垂直居中 (top=${result.back.top.toFixed(1)}px，应为 ${expectedBackTop.toFixed(1)}px)`);
      }
      if (!near(result.title.left, 58)) {
        errors.push(`标题起点 x=${result.title.left.toFixed(1)}px，应为 58px`);
      }
      if (!near(result.title.fontSize, 17, 0.1)) {
        errors.push(`标题字号=${result.title.fontSize}px，应为 17px`);
      }
      if (result.title.fontWeight !== 600) {
        errors.push(`标题字重=${result.title.fontWeight}，应为 600`);
      }
      if (result.title.whiteSpace !== 'nowrap') {
        errors.push(`标题未限制单行 (white-space=${result.title.whiteSpace})`);
      }
      if (errors.length > 0) {
        throw new Error(`布局检查失败（mobile-header-bar）：${errors.join('；')}`);
      }
      continue;
    }
    if (check.type === 'sticky-head-visible') {
      // A 类回归守卫：顶部页签 / 筛选吸顶（.sidehead）在内容滚动后必须仍贴在滚动容器顶部。
      const result = await page.evaluate(() => {
        const head = document.querySelector('.trip-render-host .sidehead') ?? document.querySelector('.sidehead');
        if (!head) return { ok: true, skipped: 'no-sidehead' };
        let scroller = head.parentElement;
        while (scroller && scroller !== document.body && scroller !== document.documentElement) {
          const style = getComputedStyle(scroller);
          if (
            /(auto|scroll|overlay)/.test(style.overflowY) &&
            scroller.scrollHeight > scroller.clientHeight + 8
          ) {
            break;
          }
          scroller = scroller.parentElement;
        }
        if (!scroller || scroller === document.body || scroller === document.documentElement) {
          scroller = document.scrollingElement ?? document.documentElement;
        }
        const maxScroll = scroller.scrollHeight - scroller.clientHeight;
        const delta = Math.min(240, maxScroll);
        if (delta < 40) return { ok: true, skipped: 'not-scrollable' };
        const previous = scroller.scrollTop;
        scroller.scrollTop = previous + delta;
        const moved = scroller.scrollTop > previous + 8;
        const docScroll = scroller === document.scrollingElement || scroller === document.documentElement;
        const scrollerTop = docScroll ? 0 : scroller.getBoundingClientRect().top;
        const rect = head.getBoundingClientRect();
        const ok =
          moved &&
          rect.top >= scrollerTop - 2 &&
          rect.top <= scrollerTop + 48 &&
          rect.top >= -2 &&
          rect.bottom <= window.innerHeight + 2;
        const detail = {
          ok,
          moved,
          headTop: Math.round(rect.top),
          scrollerTop: Math.round(scrollerTop),
          scrollTop: Math.round(scroller.scrollTop),
        };
        scroller.scrollTop = previous;
        return detail;
      });
      if (result.skipped) continue;
      if (!result.ok) {
        throw new Error(
          `布局检查失败（sticky-head-visible）：.sidehead 滚动后未吸顶 ` +
            `(headTop=${result.headTop}, scrollerTop=${result.scrollerTop}, scrollTop=${result.scrollTop})`,
        );
      }
      continue;
    }
    if (check.type === 'compact-toolbar') {
      // D 类回归守卫：手机端行程头部工具条 / 筛选 chip 保持紧凑视觉（28–36px），热区由透明 ::after 承担。
      const result = await page.evaluate(() => {
        const selectors = [
          '.trip-render-host .sidehead .ta-editbar .MuiButton-root',
          '.trip-render-host .sidehead .chips button',
        ];
        const measured = [];
        for (const selector of selectors) {
          for (const element of document.querySelectorAll(selector)) {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) {
              continue;
            }
            measured.push({
              selector,
              height: Math.round(rect.height),
              width: Math.round(rect.width),
              label: (element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 12),
            });
          }
        }
        return { measured };
      });
      const oversized = result.measured.filter((item) => item.height < 28 || item.height > 36);
      if (oversized.length > 0) {
        throw new Error(
          '布局检查失败（compact-toolbar）：头部工具 / chip 视觉高度应在 28–36px：' +
            oversized.map((item) => `${item.label || item.selector}=${item.height}px`).join('、'),
        );
      }
      continue;
    }
    if (check.type === 'fixed-import-layout') {
      // B 类回归守卫：手机导入页固定占满视口，页头 / 底部操作条常驻，内容区单一滚动、输入框不自滚。
      const result = await page.evaluate(() => {
        const pageEl = document.querySelector('.ta-import-page');
        const header = document.querySelector('.ta-import-page > .ta-page-header');
        const body = document.querySelector('.ta-import-body');
        const bar = document.querySelector('.ta-import-actionbar');
        const input = document.querySelector('[data-testid="import-input"]');
        if (!pageEl || !header || !body || !bar || !input) {
          return { ok: false, reason: '缺少导入页固定布局元素' };
        }
        const pr = pageEl.getBoundingClientRect();
        const hr = header.getBoundingClientRect();
        const br = bar.getBoundingClientRect();
        const style = getComputedStyle(pageEl);
        const bodyStyle = getComputedStyle(body);
        const scrollEl = document.scrollingElement;
        const windowScrolled =
          scrollEl !== null && scrollEl.scrollHeight > scrollEl.clientHeight + 1;
        const inputScrolls = input.scrollHeight > input.clientHeight + 2;
        const inputRect = input.getBoundingClientRect();
        return {
          ok:
            style.position === 'fixed' &&
            Math.abs(pr.width - window.innerWidth) <= 1 &&
            Math.abs(pr.height - window.innerHeight) <= 1 &&
            hr.top <= 1 &&
            br.bottom <= window.innerHeight + 1 &&
            br.bottom >= window.innerHeight - 1 &&
            bodyStyle.overflowY === 'auto' &&
            body.scrollHeight > body.clientHeight &&
            !windowScrolled &&
            !inputScrolls &&
            inputRect.right <= window.innerWidth + 1,
          detail: {
            position: style.position,
            page: [Math.round(pr.width), Math.round(pr.height)],
            viewport: [window.innerWidth, window.innerHeight],
            headerTop: Math.round(hr.top),
            barBottom: Math.round(br.bottom),
            bodyScroll: [body.scrollHeight, body.clientHeight],
            windowScrolled,
            inputScrolls,
            inputRight: Math.round(inputRect.right),
          },
        };
      });
      if (!result.ok) {
        throw new Error(
          `布局检查失败（fixed-import-layout）：${result.reason ?? JSON.stringify(result.detail)}`,
        );
      }
      continue;
    }
    throw new Error(`未知布局检查类型：${check.type}`);
  }
}

// 截图后才改变页面状态；直接发送触点，不让 locator 自动改选无遮挡的落点。
async function checkReverseFocus(page, scene) {
  const control = scene === 'itinerary'
    ? page.getByTestId('record-day-button').last()
    : page.locator('.ta-review summary').first();
  await control.focus();
  await page.keyboard.press('Tab');
  // 保持焦点在下一项，模拟向下阅读，再用键盘回到吸顶栏上方的控件。
  await control.evaluate(el => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) {
        p.scrollTop = p.scrollHeight;
        return;
      }
    }
    window.scrollTo(0, document.documentElement.scrollHeight);
  });
  await page.keyboard.press('Shift+Tab');
  await page.waitForFunction(el => {
    const r = el.getBoundingClientRect();
    return document.activeElement === el && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }, await control.elementHandle(), { timeout: 2500 }).catch(async error => {
    const position = await control.evaluate(el => ({ focused: el === document.activeElement, top: el.getBoundingClientRect().top }));
    throw new Error(`反向键盘焦点未露出：${JSON.stringify(position)}，${error.message}`);
  });
  await page.keyboard.press('Tab');
  await control.evaluate(el => {
    for (let p = el.parentElement; p; p = p.parentElement) p.scrollTop = 0;
  });
}

async function checkInteractions(page, scene, target) {
  if (scene === 'team-share') {
    const row = page.getByTestId('share-link-sl_team_1');
    await row.getByRole('button', { name: '撤销', exact: true }).click();
    const error = row.getByRole('alert');
    await error.waitFor({ timeout: 3000 });
    await page.waitForFunction(el => {
      const box = el.getBoundingClientRect();
      return el === document.activeElement && el.contains(document.elementFromPoint(
        box.left + box.width / 2, box.top + box.height / 2,
      ));
    }, await error.elementHandle(), { timeout: 3000 });
  }
  if (scene === 'itinerary') {
    const tab = page.locator('.trip-render-host input[type="radio"].tabstate:checked').first();
    await tab.focus();
    await page.keyboard.press('Tab');
    if (await page.locator('.trip-render-host input[type="checkbox"].tabstate:focus').count()) {
      throw new Error('行程视图切换后焦点进入了不可见的侧栏折叠状态框');
    }
  }
  if (scene === 'plans') {
    const url = new URL(page.url());
    url.searchParams.set('fixture', 'plans-long');
    await page.goto(url.href);
    await page.getByTestId('plan-card-p2').waitFor({ timeout: 5000 });
    await page.evaluate(() => document.fonts.ready);
    for (const index of [1, 2]) {
      const title = page.getByTestId(`plan-card-p${index}`).locator('.ta-plancard__title');
      const intact = await title.evaluate((el, suffix) => {
        const box = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        return el.textContent.endsWith(suffix) && box.left >= 0 && box.right <= innerWidth &&
          Array.from(range.getClientRects()).every(r => r.left >= box.left - 1 &&
            r.right <= box.right + 1 && r.bottom <= box.bottom + 1);
      }, `· ${index}`);
      if (!intact) throw new Error(`计划长标题或末尾编号被截断：p${index}`);
    }
  }
  if (scene === 'expenses') {
    const url = new URL(page.url());
    url.searchParams.set('fixture', 'settlement-large');
    await page.goto(url.href);
    if (target !== 'desktop') await page.getByRole('button', { name: /查看结算/ }).click();
    const summary = page.locator('.ta-expense-page__phases');
    await summary.getByText('+¥1,759,839.94', { exact: true }).waitFor({ timeout: 5000 });
    await summary.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    for (const text of ['初到云岭', '估 ¥1,080,000', '实 ¥2,839,839.94', '+¥1,759,839.94', '-¥1,800,000']) {
      const intact = await summary.getByText(text, { exact: true }).evaluate((node) => {
        const bounds = node.closest('.ta-expense-page__phases').getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = Array.from(range.getClientRects());
        return rects.length > 0 && rects.every((r) => r.width > 0 && r.left >= bounds.left &&
          r.right <= bounds.right && Math.abs(r.top - rects[0].top) < 1);
      });
      if (!intact) throw new Error(`结算阶段汇总断行或越界：${text}`);
    }
  }
  if (MOBILE_TARGETS.includes(target) && ['itinerary-place-map', 'draft-place-map'].includes(scene)) {
    const directory = page.getByTestId('trip-map-directory');
    const toggle = page.getByTestId('trip-map-sheet-toggle');
    const short = await directory.evaluate(el => ({
      height: el.clientHeight,
      gap: el.getBoundingClientRect().bottom - el.lastElementChild.getBoundingClientRect().bottom,
    }));
    if (short.gap > 44) throw new Error(`单日地图目录留白过大：${short.gap}px`);
    await toggle.click();
    if (await directory.isVisible()) throw new Error('地图目录未收起');
    await toggle.click();
    await page.getByTestId('trip-map-days').locator('[data-day-no="0"]').click();
    const long = await directory.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return { height: el.clientHeight, scroll: el.scrollTop };
    });
    if (long.height < short.height || !long.scroll) throw new Error(`全部日期目录未扩展或不能滚动：${JSON.stringify(long)}`);
  }
  if (scene === 'profile') {
    const title = page.getByTestId('profile-title');
    await title.fill('正在保存 A');
    await page.getByTestId('profile-save-stay').click({ timeout: 3000 });
    await title.evaluate(input => input.focus());
    await page.keyboard.type('B');
    if (!await title.isDisabled() || await title.inputValue() !== '正在保存 A' ||
        await page.getByTestId('profile-saved-notice').count()) throw new Error('资料提交期间仍可修改或提前提示成功');
    const url = new URL(page.url());
    url.searchParams.set('fixture', 'profile-saved');
    await page.goto(url.href);
    await page.getByRole('button', { name: '温泉', exact: true }).click();
    await page.getByTestId('profile-save-stay').click();
    const notice = page.getByTestId('profile-saved-notice');
    await notice.waitFor({ timeout: 3000 });
    await page.waitForFunction(el => {
      const rect = el.getBoundingClientRect();
      const footer = document.querySelector('.ta-profile-actions');
      return rect.top >= 0 && rect.bottom <= footer.getBoundingClientRect().top &&
        el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }, await notice.elementHandle(), { timeout: 3000 });
  }
  if (scene === 'invite') {
    const title = page.getByText('云岭九日行程 · 大理、丽江与香格里拉家庭自驾旅行计划', { exact: true });
    const accept = page.getByTestId('invite-accept');
    const titleFits = () => title.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 &&
        [...range.getClientRects()].every(r => r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight);
    });
    const canAccept = () => accept.evaluate(el => {
      const box = el.getBoundingClientRect();
      return box.bottom <= innerHeight && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    for (const width of target === 'mobile-360' ? [null, 320] : [null]) {
      if (width) await page.setViewportSize({ width, height: 640 });
      if (!await titleFits() || !await accept.isEnabled() || !await canAccept()) {
        throw new Error('邀请计划名称被截断或接受按钮不可操作');
      }
    }
  }
  if (scene === 'archives') {
    await page.getByTestId('archive-delete-archive-visual-1').click();
    const dialog = page.getByTestId('archive-delete-dialog');
    const content = dialog.locator('.MuiDialogContent-root');
    const fits = await content.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    if (!fits || !(await content.innerText()).includes('ABCDEF')) throw new Error('删除确认未完整显示长存档名');
    await page.getByTestId('archive-delete-cancel').click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByTestId('archive-item-archive-visual-1').waitFor();
  }
  if (scene === 'archive-preview') {
    for (const width of target === 'mobile-360' ? [360, 320] : [null]) {
      if (width) await page.setViewportSize({ width, height: 800 });
      const meta = page.getByTestId('archive-preview-meta');
      const name = target === 'desktop' ? page.getByTestId('archive-preview-title') : meta;
      if (!(await name.innerText()).includes('ABCDEF') ||
          !(await name.evaluate(el => el.scrollWidth <= el.clientWidth + 1))) {
        throw new Error('预览无法核对长存档名末尾');
      }
      const fits = await meta.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        return bounds.height > 0 && bounds.top >= 0 && bounds.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth + 1 && [...range.getClientRects()].every(r =>
            r.left >= 0 && r.right <= innerWidth + 1 && r.top >= bounds.top - 1 && r.bottom <= bounds.bottom + 1);
      });
      if (!fits) throw new Error('存档时间、来源或只读说明被截断');
      await page.getByTestId('archive-preview-restore').click();
      const dialog = page.getByTestId('archive-preview-restore-dialog');
      const time = await meta.locator('time').innerText();
      const text = await dialog.innerText();
      if (!time || !text.includes(time) || !text.includes('初始导入') || !text.includes('自动存档')) {
        throw new Error('恢复确认未展示目标时间、来源和自动存档后果');
      }
      await page.getByTestId('archive-preview-restore-cancel').click();
      await dialog.waitFor({ state: 'hidden' });
    }
    await page.getByTestId('archive-preview-restore').click();
    await page.getByTestId('archive-preview-restore-confirm').click();
    await page.getByTestId('archive-preview-page').waitFor({ state: 'hidden', timeout: 5000 });
    await page.getByText('当前行程与该存档一致，无需恢复', { exact: true }).waitFor({ timeout: 5000 });
    if (await page.getByTestId('itinerary-apply-undo').count() ||
        await page.getByText(/恢复前的当前行程已自动存档/).count()) {
      throw new Error('相同内容恢复不应提供撤销或声称已自动存档');
    }
  }
  if (scene === 'conflicts-long') {
    const last = page.getByTestId('sync-conflict-conf-visual-6');
    const choice = last.getByTestId('sync-conflict-candidate-op_b-6');
    const alert = last.getByRole('alert');
    await choice.click();
    await alert.filter({ hasText: '重试仍未连接' }).waitFor({ timeout: 2500 });
    if (await choice.getAttribute('aria-describedby') !== await alert.getAttribute('id') ||
        !await alert.evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight)) {
      throw new Error('再次保留同一候选后，错误提示未在原候选处可见');
    }
  }
  if (scene === 'offline-missing') {
    const dialog = page.getByRole('dialog');
    const file = dialog.getByRole('listitem');
    if (!await file.evaluate(node => node.textContent.endsWith('091500.pdf') && node.scrollWidth <= node.clientWidth + 1)) {
      throw new Error('离线缺件文件名截断或溢出');
    }
    await dialog.getByRole('button', { name: '重新检查' }).click();
    await file.waitFor({ timeout: 2500 });
  }
  if (['conflicts-loading', 'conflicts-denied', 'conflicts-readonly'].includes(scene)) {
    if (await page.locator('[data-testid^="sync-conflict-candidate-"]').count()) {
      throw new Error('读取权限中、无访问权或只读时不能出现保留候选操作');
    }
  }
  if (scene === 'draft-compare') {
    const before = page.locator('.ta-change-line__value--pair .ta-change-line__before:visible');
    if (!await before.count() || await before.evaluateAll(nodes => nodes.some(node => {
      for (let el = node; el; el = el.parentElement) {
        if (getComputedStyle(el).textDecorationLine.includes('line-through')) return true;
      }
      return false;
    }))) throw new Error('改前文字缺失或被整段划去');
  }
  if (scene === 'import' || scene === 'import-pasted') {
    if (target !== 'desktop') {
      const back = page.getByTestId('import-back');
      await back.focus();
      await page.keyboard.press('Shift+Tab');
      if (await page.locator('.ta-topbar :focus, .ta-tabbar :focus').count()) {
        throw new Error('导入页反向切换焦点进入了被遮挡的全局导航');
      }
      await page.keyboard.press('Tab');
      if (!await back.evaluate(el => el === document.activeElement)) {
        throw new Error('导入页首个焦点应是返回按钮');
      }
    }
    const aligned = await page.locator('[data-testid="import-steps"]').evaluate(list => {
      const steps = [...list.children];
      return steps.length === 3 && steps[0].matches('[aria-current="step"]') &&
        steps.every(el => el.offsetTop === steps[0].offsetTop && el.scrollWidth <= el.clientWidth + 1);
    });
    if (!aligned) throw new Error('导入步骤应等行排列、标识当前步骤且不溢出');
    if (scene === 'import-pasted' || target === 'desktop') {
      if (scene === 'import') {
        await page.getByTestId('import-input').fill(`{\n${'  "day": 1,\n'.repeat(80)}}`);
      }
      const showError = page.getByRole('button', { name: '查看错误' });
      await showError.click({ timeout: 3000 });
      const error = page.locator('#import-validation-error');
      if (!await error.evaluate(el => {
        const box = el.getBoundingClientRect();
        return document.activeElement === el && box.top >= 0 &&
          box.bottom <= document.querySelector('.ta-import-actionbar').getBoundingClientRect().top;
      })) throw new Error('导入错误未获焦点或被操作栏遮挡');
    }
    if (scene === 'import-pasted' && target === 'mobile') {
      const session = await page.context().newCDPSession(page);
      try {
        await session.send('Emulation.setTouchEmulationEnabled', { enabled: true });
        await page.setViewportSize({ width: 923, height: 411 });
        await page.waitForFunction(() => {
          const field = document.querySelector('[data-testid="import-input"]');
          return matchMedia('(any-pointer: coarse)').matches && field.value.split('\n').length === 36 &&
            field.scrollHeight <= field.clientHeight + 2;
        }, null, { timeout: 2500 });
      } finally {
        await session.detach();
      }
    }
  }
  const touchTargets = {
    plans: ['.ta-brand'],
    login: ['[data-testid="auth-tab-login"]', '[data-testid="auth-tab-register"]'],
    'share-scope': ['[data-testid="share-expires-permanent"]'],
    'budget-review': ['#costpanel .scopedet > summary'],
    'draft-compare': ['[data-testid="draft-mode-itinerary"]', '[data-testid="draft-mode-compare"]', '.ta-review-ai-reply summary'],
    share: ['.more2 > summary'],
    'itinerary-record': ['[data-testid="record-payment-summary"] + button'],
  };
  if (target !== 'desktop') {
    for (const selector of touchTargets[scene] ?? []) {
      const control = page.locator(`${selector}:visible`).first();
      await control.scrollIntoViewIfNeeded({ timeout: 3000 });
      const hit = await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return [-21, 0, 21].every(dy => el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2 + dy)));
      });
      if (!hit) throw new Error(`触控区域上下边缘未命中：${selector}`);
    }
  }
  if (scene === 'draft-compare' && target === 'mobile') {
    // 只对文本做压力检查，不能替代系统字体缩放。
    await page.setViewportSize({ width: 320, height: 800 });
    const fits = await page.locator('.ta-decision-bar__buttons button').evaluateAll(buttons => {
      const sizes = buttons.map(button => parseFloat(getComputedStyle(button).fontSize));
      buttons.forEach((button, i) => button.style.setProperty('font-size', `${sizes[i] * 1.5}px`, 'important'));
      return buttons.length === 3 && buttons.every(button => {
        const box = button.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight &&
          box.height >= 44 && button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1;
      });
    });
    if (!fits) throw new Error('草稿决策按钮在 320 宽、150% 文字下被裁切');
  }
  if (scene === 'draft-compare') {
    const url = new URL(page.url());
    url.searchParams.set('fixture', 'draft-note');
    await page.goto(url.href);
    await page.getByTestId('draft-mode-compare').click();
    await page.getByRole('button', { name: /在完整行程中定位/ }).click();
    await page.waitForFunction(() => {
      const note = document.querySelector('[data-day-note].ta-draft-changed');
      if (!note?.checkVisibility() || !note.textContent.includes('次日返程')) return false;
      const r = note.getBoundingClientRect();
      return note.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }, null, { timeout: 3000 });
  }
  if (scene === 'receipt-long') {
    const fits = await page.getByTestId('receipt-item-r1').evaluate((item, primaryMobile) => {
      const body = item.closest('.MuiDialogContent-root');
      const title = item.querySelector(':scope > div > div');
      const description = title.parentElement.getBoundingClientRect();
      const actions = item.querySelector('button').getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(title);
      return body?.textContent.includes('.pdf') && item.querySelectorAll('button').length === 3 &&
        new Set([...text.getClientRects()].map(rect => rect.top)).size === 1 &&
        (!primaryMobile || (description.right <= actions.left && description.bottom > actions.top)) &&
        [...body.querySelectorAll('button')].every(button => button.getBoundingClientRect().height >= 44) &&
        [body, item].every(el => el.scrollWidth <= el.clientWidth + 1);
    }, target === 'mobile');
    if (!fits) throw new Error('票据文件名、说明或操作组布局异常');
  }
  if (scene === 'budget-review') {
    const summary = page.locator('.ta-review summary').first();
    await summary.hover();
    if (await summary.evaluate(el => getComputedStyle(el).textDecorationLine.includes('underline'))) {
      throw new Error('预算阶段标题和金额不应整段带下划线');
    }
    const metrics = await page.evaluate(() => {
      const rows = ['#costdaybar', '#costtypebar'].map(id => document.querySelector(`${id} button`));
      const [a, b] = rows.map(el => el.getBoundingClientRect());
      const hit = rows.every(el => {
        const r = el.getBoundingClientRect();
        return [-21, 21].every(dy => el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2 + dy)));
      });
      return { gap: b.top - a.bottom, hit };
    });
    if (metrics.gap > 16 || !metrics.hit) throw new Error(`预算筛选行间距或热区异常：${JSON.stringify(metrics)}`);
  }
  if (scene === 'itinerary' || scene === 'budget-review') {
    const rails = page.locator('.ta-chip-rail:visible');
    if (MOBILE_TARGETS.includes(target)) {
      if (await rails.locator('.ta-chip-arrow:visible').count()) throw new Error('手机筛选栏不应出现翻页箭头');
    } else {
      let exercised = 0;
      for (const rail of await rails.all()) {
        const strip = rail.locator(':scope > div');
        if (!await strip.evaluate(el => el.scrollWidth > el.parentElement.clientWidth)) continue;
        const selected = strip.locator('[aria-pressed="true"]');
        const before = await selected.innerText();
        await strip.evaluate(el => { el.scrollLeft = 0; });
        await rail.getByRole('button', { name: '向右滚动' }).click();
        if (!await strip.evaluate(el => el.scrollLeft > 0)) throw new Error('箭头未滚动筛选栏');
        await rail.getByRole('button', { name: '向左滚动' }).click();
        await strip.hover();
        await page.mouse.wheel(0, 60);
        await page.waitForFunction(el => el.scrollLeft > 0, await strip.elementHandle(), { timeout: 2000 });
        const box = await strip.boundingBox();
        await page.mouse.move(box.x + 12, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + 115, box.y + box.height / 2, { steps: 8 });
        await page.mouse.up();
        if (await strip.evaluate(el => el.scrollLeft !== 0) || await selected.innerText() !== before) {
          throw new Error('鼠标拖动未滚回起点或误选筛选项');
        }
        exercised++;
      }
      if (!exercised) throw new Error(`${scene} 未覆盖溢出筛选栏`);
    }
    await checkReverseFocus(page, scene);
  }
  if (target === 'desktop' && scene === 'draft') {
    const offset = await page.locator('.ta-workspace__dock .ta-decision-bar__buttons').evaluate(el => {
      const r = el.getBoundingClientRect();
      return (r.left + r.right - innerWidth) / 2;
    });
    if (Math.abs(offset) > 1) throw new Error(`草稿操作栏偏离页面中心 ${offset}px`);
  }
  if (target === 'desktop' && ['itinerary-place-map', 'draft-place-map'].includes(scene)) {
    const cards = page.locator('#daylist .nodebody:has(.spot[data-map-card])');
    const rail = page.locator('.ta-route-stops__rail button[aria-pressed]');
    // 第二站在多天重复出现。切换入口时，旧卡片和同名站点都不能留框。
    for (const [source, index] of [[cards, 1], [rail, 0], [rail, 1], [cards, 0]]) {
      await source.nth(index).click({ timeout: 3000, ...(source === cards ? { position: { x: 6, y: 6 } } : {}) });
      await rail.nth(index).and(page.locator('[aria-pressed="true"]')).waitFor({ timeout: 2500 });
      const state = await cards.evaluateAll((cards, i) => {
        const card = cards[i];
        const marked = cards.filter(c => c.querySelector('.spot.on'));
        return {
          single: marked.length === 1 && marked[0] === card && getComputedStyle(card).boxShadow !== 'none',
          stale: cards.some(c => c !== card && getComputedStyle(c).boxShadow !== 'none'),
          duplicate: !!document.querySelector('#daylist :is(.ta-coord-overlay__btn, .ta-place-map-action)'),
        };
      }, index);
      if (!state.single || state.stale || state.duplicate ||
          await rail.and(page.locator('[aria-pressed="true"]')).count() !== 1) {
        throw new Error(`第 ${index + 1} 站卡片与地图选择异常：${JSON.stringify(state)}`);
      }
    }
    const segment = page.locator('#daylist .mini[data-segment-id]').first();
    const hoverRing = async card => {
      await card.hover({ position: { x: 6, y: 6 } });
      return card.evaluate(el => getComputedStyle(el).boxShadow);
    };
    const ring = await hoverRing(cards.nth(1));
    if (ring === 'none' || ring !== await hoverRing(segment)) throw new Error('地点和交通悬浮描边不一致');
    const selected = await cards.first().evaluate(el => getComputedStyle(el).boxShadow);
    await segment.click({ position: { x: 6, y: 6 } });
    // 交通选中先由运行时写入卡片，React 站序在下一次提交才清掉地点选择。
    await rail.and(page.locator('[aria-pressed="true"]')).waitFor({ state: 'detached', timeout: 2500 });
    const segmentState = {
      pinned: await rail.and(page.locator('[aria-pressed="true"]')).count(),
      pressed: await segment.getAttribute('aria-pressed'),
      ring: await segment.evaluate(el => getComputedStyle(el).boxShadow),
      selected,
    };
    if (segmentState.pinned || segmentState.pressed !== 'true' || segmentState.ring !== selected) {
      throw new Error(`交通卡片未切换选中：${JSON.stringify(segmentState)}`);
    }
    await cards.first().locator('.spot').click();
    await rail.first().and(page.locator('[aria-pressed="true"]')).waitFor({ timeout: 2500 });
    if (await segment.getAttribute('aria-pressed') !== 'false') throw new Error('点击地点标题后交通仍被选中');
    const details = segment.locator('details').first();
    const blank = await details.evaluate(el => {
      const r = el.getBoundingClientRect();
      const point = { x: r.width - 6, y: r.height / 2 };
      return document.elementFromPoint(r.left + point.x, r.top + point.y) === el ? point : null;
    });
    if (!blank) throw new Error('未找到交通详情行右侧空白');
    await details.click({ position: blank });
    if (await segment.getAttribute('aria-pressed') !== 'true' || await details.getAttribute('open') !== null) {
      throw new Error('交通详情行空白未切换选择或误展开详情');
    }
    await segment.press('Enter');
    if (await page.locator('#daylist :is(.spot, .mini).on').count()) throw new Error('再次选择交通卡片未取消');
  }
  if (scene === 'itinerary-record') {
    const url = new URL(page.url());
    url.searchParams.set('fixture', 'undated');
    await page.goto(url.href);
    const footer = page.locator('.trip-render-host .dayfoot').first();
    const dates = footer.getByText('设置日期', { exact: true });
    await dates.waitFor({ timeout: 5000 });
    await dates.scrollIntoViewIfNeeded();
    const result = await dates.evaluate(el => {
      const r = el.getBoundingClientRect();
      const summary = el.closest('.dayfoot').querySelector('[data-live-day-sum]');
      return { hit: el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        fits: r.left >= 0 && r.right <= innerWidth, text: summary.textContent };
    });
    if (!result.hit || !result.fits || !result.text.includes('已关联')) {
      throw new Error(`无日期行程小计或设置入口异常：${JSON.stringify(result)}`);
    }
    await dates.click();
    await page.getByTestId('profile-title').waitFor({ timeout: 5000 });
  }
  if (!MOBILE_TARGETS.includes(target) ||
      !['itinerary', 'draft-place-map-editing', 'expenses-create-after-delete', 'expenses-confirm-discard'].includes(scene)) return;
  async function assertSelectedChipVisible(chip) {
    await chip.waitFor({ timeout: 2500 });
    const visible = await chip.evaluate((button) => {
      const box = button.getBoundingClientRect();
      const strip = button.parentElement.getBoundingClientRect();
      return button.getAttribute('aria-pressed') === 'true' &&
        box.left >= strip.left - 1 && box.right <= strip.right + 1;
    });
    if (!visible) throw new Error(`选中的筛选项未完整进入横向滚动区：${chip}`);
  }
  async function checkSelectedDay(days = 9) {
    const dayStrip = page.locator('#daybar');
    const selectedDay = dayStrip.locator('button[aria-pressed="true"]');
    await assertSelectedChipVisible(selectedDay);
    const buttons = dayStrip.getByRole('button');
    if (await buttons.count() !== days + 1) throw new Error(`${days} 天日期栏数量异常`);
    await selectedDay.focus();
    for (const [key, index] of [['End', days], ['ArrowLeft', days - 1], ['Home', 0], ['ArrowRight', 1]]) {
      await page.keyboard.press(key);
      const expected = buttons.nth(index);
      await assertSelectedChipVisible(expected);
      if (scene === 'itinerary' && await dayStrip.locator('[aria-current="date"]').getAttribute('data-day', { timeout: 1500 }) !== '1') {
        throw new Error('切换选中日不应改变今天标记');
      }
      if (await selectedDay.count() !== 1 || !await expected.evaluate(node => document.activeElement === node)) {
        throw new Error(`${days} 天日期栏 ${key} 后选中与焦点不一致`);
      }
    }
  }
  if (scene === 'draft-place-map-editing') {
    await checkSelectedDay();
    return;
  }
  const session = await page.context().newCDPSession(page);
  // 从相邻按钮的内缘滑到另一项，既不能执行起点，也不能执行终点。
  async function swipeAcross(from, to, holdBeforeReleaseMs = 0) {
    const [a, b] = await Promise.all([from.boundingBox(), to.boundingBox()]);
    if (!a || !b) throw new Error(`滑动目标不可见：${from} → ${to}`);
    const x = a.x < b.x ? a.x + a.width - 3 : a.x + 3;
    const y = a.y + a.height / 2;
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const fraction of [0.5, 1]) {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: x + (b.x + b.width / 2 - x) * fraction, y }],
      });
    }
    if (holdBeforeReleaseMs) await page.waitForTimeout(holdBeforeReleaseMs);
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  async function tap(control, edge = 'center', scroll = true) {
    if (scroll) await control.scrollIntoViewIfNeeded();
    const box = await control.boundingBox();
    if (!box) throw new Error(`无法定位 ${control}`);
    const x = box.x + (edge === 'right' || edge === 'corner' ? box.width - 1 : box.width / 2);
    const y = box.y + (edge === 'corner' ? 3 : edge === 'bottom' ? box.height - 2 : box.height / 2);
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  try {
    if (scene === 'expenses-confirm-discard') {
      const resume = page.getByRole('button', { name: '继续编辑' });
      if (!await resume.evaluate(el => document.activeElement === el)) throw new Error('放弃确认未默认聚焦继续编辑');
      await tap(resume);
      await page.getByRole('alertdialog').waitFor({ state: 'hidden', timeout: 2500 });
      if (await page.getByTestId('expense-unit-price').inputValue() !== '12.34') throw new Error('继续编辑后金额丢失');
      return;
    }
    if (scene === 'itinerary') {
      const map = page.getByTestId('itinerary-map-toggle');
      const overlay = page.getByTestId('trip-map-overlay');
      const edit = page.getByTestId('itinerary-edit-toggle');
      await swipeAcross(map, edit);
      if (await overlay.isVisible() || !await page.getByRole('button', { name: '开启编辑' }).isVisible()) {
        throw new Error('地图滑向编辑后误触操作');
      }
      const days = page.locator('#daybar button');
      const selection = () => days.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-pressed')).join(','));
      const initialDay = await selection();
      // 拖到相邻日期后停指再抬起，避免甩动把选中日滑出视口，或让 Chromium 吞掉下一次地图轻触来停止惯性滚动。
      await swipeAcross(days.nth(2), days.nth(1), 100);
      if (initialDay !== await selection()) throw new Error('横滑日期条误选日期');
      for (const edge of ['right', 'center', 'corner']) {
        await tap(map, edge);
        await overlay.waitFor({ timeout: 2500 });
        await overlay.getByRole('button', { name: '关闭地图' }).click();
        await overlay.waitFor({ state: 'hidden', timeout: 2500 });
        if (!await page.getByRole('button', { name: '开启编辑' }).isVisible()) {
          throw new Error(`地图 ${edge} 触点误入编辑`);
        }
      }
      await checkSelectedDay();

      await page.getByText('预算', { exact: true }).click();
      const lastCategory = page.locator('#costtypebar button').last();
      // 不让 Playwright 或 focusin 先滚动类别条，单独验证选中态触发的显露。
      await lastCategory.evaluate((button) => button.click());
      await assertSelectedChipVisible(lastCategory);
      if (target === 'mobile') {
        const url = new URL(page.url());
        for (const days of [1, 30]) {
          url.searchParams.set('days', days);
          await page.goto(url.href, { waitUntil: 'networkidle' });
          await checkSelectedDay(days);
        }
      }
    } else {
      const dialog = page.getByRole('dialog', { name: '记一笔' });
      const boxes = dialog.getByRole('checkbox');
      const undo = page.getByTestId('expense-undo');
      const lastRow = dialog.locator('label.ta-expense-splitrow').last();
      const states = () => boxes.evaluateAll((nodes) => nodes.map((node) => node.checked));
      const before = await states();
      if (before.length !== 3) throw new Error('均分应展示三位成员');

      await lastRow.evaluate((row) => row.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const metrics = await lastRow.evaluate((row) => {
        const body = row.closest('.ta-expense-form__body');
        const drawer = row.closest('.ta-expense-drawer');
        const box = row.getBoundingClientRect();
        const scrollArea = body.getBoundingClientRect();
        const footer = drawer.querySelector('.ta-expense-form__actions').getBoundingClientRect();
        return {
          height: box.height,
          top: box.top,
          bottom: box.bottom,
          bodyTop: scrollArea.top,
          bodyBottom: scrollArea.bottom,
          footerTop: footer.top,
        };
      });
      if (metrics.height < 44 || metrics.top < metrics.bodyTop - 1 ||
          metrics.bottom > Math.min(metrics.bodyBottom, metrics.footerTop) + 1 || await undo.count()) {
        throw new Error(`删除后继续记账，最后一位成员须完整滚动至操作栏上方并保留 44px 热区：${JSON.stringify(metrics)}`);
      }
      await tap(lastRow, 'bottom', false);
      const afterLastRowTap = await states();
      if (before.some((value, j) => afterLastRowTap[j] !== (j === before.length - 1 ? !value : value)) ||
          await undo.count()) throw new Error('最后一位成员的行底部热区不可点击或出现撤销提示');
      await tap(lastRow, 'bottom', false);

      for (const i of [1, 2, 0]) {
        const box = boxes.nth(i);
        await tap(box);
        const after = await states();
        if (before.some((value, j) => after[j] !== (i === j ? !value : value)) ||
            await undo.count()) {
          throw new Error(`点击第 ${i + 1} 位成员时未独立切换或出现撤销提示`);
        }
        await tap(box);
      }
      const note = dialog.getByRole('textbox', { name: '备注' });
      await tap(note);
      if (!await note.evaluate((node) => document.activeElement === node) ||
          await undo.count()) throw new Error('删除后继续记账，备注应可直接获得焦点');
      await note.fill('删除后继续记账');
      if (!await note.evaluate(node => document.activeElement === node && node.value === '删除后继续记账') ||
          (await states()).some((checked, i) => checked !== before[i])) {
        throw new Error('删除后继续记账，备注、焦点或分摊状态丢失');
      }
      await dialog.getByTestId('expense-unit-price').fill('125');
      const submit = dialog.getByTestId('expense-submit');
      const cancel = dialog.getByRole('button', { name: '取消' });
      await swipeAcross(submit, cancel);
      await swipeAcross(cancel, submit);
      if (!await dialog.isVisible() || await page.getByRole('alertdialog').isVisible() ||
          await note.inputValue() !== '删除后继续记账' || !await submit.isEnabled()) {
        throw new Error('记账底栏横滑触发取消或保存');
      }
    }
  } finally {
    await session.detach();
  }
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const maxDiff = readMaxDiffPixels();
  if (options.update && process.env.VISUAL_CHANNEL) {
    throw new Error('--update 仅允许使用 Playwright 内置 Chromium 生成基线，禁止设置 VISUAL_CHANNEL');
  }
  const targets = TARGETS.filter((item) => !options.targets || options.targets.includes(item.name));
  const pages = PAGES.filter((item) => !options.pages || options.pages.includes(item.name));
  if (targets.length === 0 || pages.length === 0) throw new Error('没有匹配的视觉目标或页面');
  if (!targets.some((target) => pages.some((page) => !page.targets || page.targets.includes(target.name)))) {
    throw new Error('没有匹配当前 target / page 组合的视觉场景');
  }

  const timeoutMs = resolveVisualRunTimeoutMs(process.env);
  let shutdownReason = null;
  let server = null;
  let browser = null;
  let cleanupPromise = null;
  const cleanupResources = () => {
    cleanupPromise ??= (async () => {
      const activeBrowser = browser;
      browser = null;
      if (activeBrowser) await activeBrowser.close().catch(() => undefined);
      const activeServer = server;
      server = null;
      if (activeServer) {
        await new Promise((resolveClose) => {
          activeServer.close(resolveClose);
          activeServer.closeAllConnections?.();
        });
      }
    })();
    return cleanupPromise;
  };
  const shutdownError = () => {
    if (shutdownReason === 'TIMEOUT') {
      return Object.assign(new Error(`视觉回归超过 ${timeoutMs}ms 未完成，已中止`), { exitCode: 1 });
    }
    return Object.assign(new Error(`视觉回归收到 ${shutdownReason}，已中止`), {
      exitCode: shutdownReason === 'SIGINT' ? 130 : 143,
    });
  };
  const ensureRunning = () => {
    if (shutdownReason) throw shutdownError();
  };
  const requestShutdown = (reason) => {
    if (shutdownReason) return;
    shutdownReason = reason;
    void cleanupResources();
  };
  const onSigint = () => requestShutdown('SIGINT');
  const onSigterm = () => requestShutdown('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  const timer = setTimeout(() => requestShutdown('TIMEOUT'), timeoutMs);
  timer.unref?.();

  const results = [];
  try {
    buildFixtureApp();
    ensureRunning();
    const started = await startStaticServer();
    server = started.server;
    const url = started.url;
    browser = await chromium.launch({
      headless: true,
      ...(process.env.VISUAL_CHANNEL ? { channel: process.env.VISUAL_CHANNEL } : {}),
      args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb'],
    });
    ensureRunning();

    for (const target of targets) {
      ensureRunning();
      // Playwright 时钟作用于整个 context，关闭单页不会解除暂停。按场景隔离计时器和存储。
      for (const pageDef of pages) {
        ensureRunning();
        if (Array.isArray(pageDef.targets) && !pageDef.targets.includes(target.name)) continue;
        const context = await browser.newContext({
          viewport: target.viewport,
          deviceScaleFactor: 1,
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
          colorScheme: 'light',
          reducedMotion: 'reduce',
          serviceWorkers: 'block',
        });
        await context.addInitScript(({ fixedTime }) => {
          const fixed = new Date(fixedTime).valueOf();
          class FixedDate extends Date {
            constructor(...args) {
              if (args.length === 0) super(fixed);
              else super(...args);
            }
            static now() {
              return fixed;
            }
          }
          Object.defineProperty(window, 'Date', { value: FixedDate });
          let seed = 20310501;
          Math.random = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 0x100000000;
          };
        }, { fixedTime: FIXED_TIME });

        await context.route('**/*', (route) => {
          const requestUrl = route.request().url();
          if (requestUrl.startsWith(url) || requestUrl.startsWith('data:') || requestUrl.startsWith('blob:')) {
            void route.continue();
          } else {
            void route.abort();
          }
        });

        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));
        try {
          if (pageDef.name === 'web-startup') {
            await openWebStartup(page, url);
          } else {
            const search = new URLSearchParams({ path: pageDef.path });
            if (pageDef.fixture) search.set('fixture', pageDef.fixture);
            await page.goto(`${url}/?${search.toString()}`, {
              waitUntil: 'networkidle',
            });
          }
          const readySelector =
            resolveForTarget(pageDef.readyByTarget, target.name) ?? pageDef.ready;
          if (!readySelector) throw new Error('场景缺少当前目标可用的 ready 选择器');
          await page.waitForSelector(readySelector, { timeout: 15000 });
          if (pageDef.pauseClock) {
            // 固定短暂交互状态，避免截图与业务等待上限竞争。
            const time = new Date(FIXED_TIME).valueOf();
            await page.clock.install({ time: time - 60_000 });
            await page.clock.pauseAt(time);
          }
          for (const step of pageDef.steps ?? []) {
            if (step.targets && !step.targets.includes(target.name)) continue;
            if (step.waitFor) {
              await page.waitForSelector(step.waitFor, { timeout: 15000 });
            }
            if (step.scrollTo) {
              await page.evaluate((selector) => {
                document.querySelector(selector)?.scrollIntoView({ block: 'start' });
              }, step.scrollTo);
            }
            if (step.fill) await page.fill(step.fill.selector, step.fill.value);
            if (step.click) await page.click(step.click);
            if (step.press) await page.locator(step.press.selector).first().press(step.press.key);
            if (step.advanceClockMs) await page.clock.runFor(step.advanceClockMs);
          }
          const readyAfter =
            resolveForTarget(pageDef.readyAfterByTarget, target.name) ?? pageDef.readyAfter;
          if (readyAfter) {
            await page.waitForSelector(readyAfter, { timeout: 15000 });
          }
          await page.evaluate(async () => {
            await document.fonts.ready;
          });
          const settle = pageDef.settle ?? { ms: 200 };
          if (settle.waitFor) {
            const settleWaitFor =
              resolveForTarget(settle.waitForByTarget, target.name) ?? settle.waitFor;
            await page.waitForSelector(settleWaitFor, { timeout: 5000 }).catch(() => undefined);
          }
          await page.waitForTimeout(settle.ms);
          if (pageErrors.length > 0) {
            throw new Error(`页面脚本错误：${pageErrors.join(' | ')}`);
          }
          await runLayoutChecks(page, pageDef, target.name);
          if (options.checkOnly) {
            await checkInteractions(page, pageDef.name, target.name);
            results.push({
              ok: true,
              label: `${target.name}/${pageDef.name}`,
              detail: '布局与交互检查通过（check-only）',
            });
            continue;
          }
          const relative = join(target.name, `${pageDef.name}.png`);
          const baselineFile = join(BASELINE_DIR, relative);
          const artifactActual = join(ARTIFACT_DIR, target.name, `${pageDef.name}.actual.png`);
          if (options.update) {
            const screenshot = await page.screenshot({ animations: 'disabled', caret: 'hide' });
            await checkInteractions(page, pageDef.name, target.name);
            mkdirSync(dirname(baselineFile), { recursive: true });
            writeFileSync(baselineFile, screenshot);
            results.push({ ok: true, label: `${target.name}/${pageDef.name}`, detail: '已更新基线' });
          } else {
            mkdirSync(dirname(artifactActual), { recursive: true });
            await page.screenshot({ path: artifactActual, animations: 'disabled', caret: 'hide' });
            await checkInteractions(page, pageDef.name, target.name);
            if (!existsSync(baselineFile)) {
              results.push({
                ok: false,
                label: `${target.name}/${pageDef.name}`,
                detail: `缺少基线 ${relative}，请显式运行 --update`,
              });
            } else {
              const diffFile = join(ARTIFACT_DIR, target.name, `${pageDef.name}.diff.png`);
              const compared = comparePng(artifactActual, baselineFile, diffFile, maxDiff);
              results.push({
                ok: compared.ok,
                label: `${target.name}/${pageDef.name}`,
                detail: compared.ok ? '一致' : `${compared.reason}；diff=${diffFile}`,
              });
            }
          }
        } catch (error) {
          if (shutdownReason) throw shutdownError();
          results.push({
            ok: false,
            label: `${target.name}/${pageDef.name}`,
            detail: error instanceof Error ? error.message : String(error),
          });
        } finally {
          await context.close().catch(() => undefined);
        }
      }
    }
  } finally {
    clearTimeout(timer);
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    await cleanupResources();
  }
  ensureRunning();

  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.label} — ${result.detail}`);
  }
  const failed = results.filter((item) => !item.ok);
  console.log(`\n视觉回归：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((error) => {
    if (typeof error?.exitCode === 'number') {
      console.error(error.message);
      process.exitCode = error.exitCode;
      return;
    }
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
