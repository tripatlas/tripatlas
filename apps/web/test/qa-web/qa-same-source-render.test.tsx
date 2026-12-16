/**
 * QA 独立复核 · 同源渲染（任务 B）。
 * ---------------------------------------------------------------
 * 【与实现者测试完全独立】
 * 实现者的 `test/same-source-render.test.tsx` 比的是**侧栏 innerHTML 字符串**。
 * 本文件做三件实现者没做的事：
 *
 * 1. **先判断「真正该比的节点」**，再比 —— 判断依据见下方长注释；
 * 2. 用**递归节点级结构比对**（元素标签 / 属性集 / 文本节点），
 * 而不是字符串相等，因此不受属性顺序、空白、注释影响；
 * 3. **反证检查**：在 `src/` 全量检索「用 React 组件重画行程内容」的代码路径，
 * 给出文件:行号级证据，而不是只看 `TripSurface.tsx`。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 真实 fetch 桩，
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败。
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { renderTripHtml } from '@tripatlas/shared/renderer';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import { TripSurface } from '../../src/components/TripSurface';
import { ItineraryTab } from '../../src/pages/ItineraryTab';
import { persistSession } from '../../src/data/session';
import { fakeServer } from '../support/fakeServer';
import type { Plan } from '../../src/data/types';
import type { Permissions } from '../../src/hooks/usePermissions';

/* ── 参考 fixture（路径不写死，见 qa-fixture-truth.test.ts 的说明） ── */

const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();
if (fixturePaths.length !== 1) {
  throw new Error(`src/data/fixtures/ 下应恰好 1 个参考样例，实际 ${fixturePaths.length} 个`);
}
const fixtureModule = fixtureModules[fixturePaths[0] as string] as
  | { default?: unknown }
  | undefined;
const legacy = (fixtureModule && 'default' in fixtureModule
  ? fixtureModule.default
  : fixtureModule) as LegacyBundle;

const trip = migrateLegacy(legacy, {
  travelers: 3,
  title: '合成样例',
  year: 2031,
});

/* ── 工具 ──────────────────────────────────────────────────────── */

/** DOM 节点类型常量。 */
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;

/**
 * 递归比对两个节点的**结构**。
 *
 * 比的是：元素标签名、属性集合（与顺序无关）、子节点序列（元素 / 文本节点）、
 * 文本节点的内容。**不比** HTML 字符串，因此属性顺序、空白、注释、
 * 自闭合写法等序列化差异一律不产生误报。
 *
 * @returns 差异描述列表（空数组 = 结构等价）
 */
function diffStructure(a: Node | null, b: Node | null, path: string): string[] {
  if (a === null || b === null) {
    return a === b ? [] : [`${path}: 一侧为 null（${a === null ? 'A' : 'B'}）`];
  }
  if (a.nodeType !== b.nodeType) {
    return [`${path}: 节点类型不同（A=${a.nodeType} B=${b.nodeType}）`];
  }
  if (a.nodeType === TEXT_NODE) {
    return a.textContent === b.textContent
      ? []
      : [`${path}: 文本不同（A=${JSON.stringify(a.textContent)} B=${JSON.stringify(b.textContent)}）`];
  }
  if (a.nodeType === COMMENT_NODE) return [];
  if (a.nodeType !== ELEMENT_NODE) return [];

  const ea = a as Element;
  const eb = b as Element;

  const diffs: string[] = [];
  if (ea.tagName !== eb.tagName) {
    diffs.push(`${path}: 标签不同（A=${ea.tagName} B=${eb.tagName}）`);
  }

  // 挂载后会给 DOM 追加稳定锚点 `data-eid`（DOM 侧投影层，不是渲染内容、
  // 也不改变任何文本/可见性）。比对结构时忽略这一个属性，其余属性/文本仍严格对齐。
  const attrsA = new Map(
    [...ea.attributes].filter((attr) => attr.name !== 'data-eid').map((attr) => [attr.name, attr.value]),
  );
  const attrsB = new Map(
    [...eb.attributes].filter((attr) => attr.name !== 'data-eid').map((attr) => [attr.name, attr.value]),
  );
  for (const [name, value] of attrsA) {
    if (!attrsB.has(name)) diffs.push(`${path}: 属性 ${name} 只在 A 存在`);
    else if (attrsB.get(name) !== value) {
      diffs.push(`${path}: 属性 ${name} 取值不同（A=${value} B=${attrsB.get(name)}）`);
    }
  }
  for (const name of attrsB.keys()) {
    if (!attrsA.has(name)) diffs.push(`${path}: 属性 ${name} 只在 B 存在`);
  }

  const childrenA = [...a.childNodes].filter((n) => n.nodeType !== COMMENT_NODE);
  const childrenB = [...b.childNodes].filter((n) => n.nodeType !== COMMENT_NODE);
  if (childrenA.length !== childrenB.length) {
    diffs.push(`${path}: 子节点数量不同（A=${childrenA.length} B=${childrenB.length}）`);
  }
  const max = Math.max(childrenA.length, childrenB.length);
  for (let i = 0; i < max; i += 1) {
    const child = childrenA[i];
    const other = childrenB[i];
    const label =
      child && other && child.nodeType === ELEMENT_NODE
        ? `${path}/${(child as Element).tagName.toLowerCase()}[${i}]`
        : `${path}[${i}]`;
    diffs.push(...diffStructure(child ?? null, other ?? null, label));
  }
  return diffs;
}

/** 把一段 HTML 挂到一个脱离文档的容器里，得到可查询的 DOM。 */
function parseDetached(html: string): HTMLElement {
  const holder = document.createElement('div');
  holder.innerHTML = html;
  return holder;
}

/**
 * 抽出「顶层规则的选择器列表」—— 供 CSS 作用域检查使用。
 *
 * 规则级解析：按顶层 `{` / `}` 配对切分；`@media` / `@supports` 递归下钻，
 * `@keyframes` / `@font-face` / `@page` 视为原子规则跳过。
 */
function collectSelectors(css: string): string[] {
  const selectors: string[] = [];
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');

  const walk = (block: string): void => {
    let index = 0;
    while (index < block.length) {
      const braceIndex = block.indexOf('{', index);
      if (braceIndex === -1) break;
      const prelude = block.slice(index, braceIndex).trim();
      const end = findMatching(block, braceIndex);
      const body = block.slice(braceIndex + 1, end);
      if (prelude.startsWith('@media') || prelude.startsWith('@supports')) {
        walk(body);
      } else if (prelude.startsWith('@')) {
        // @keyframes / @font-face / @page —— 原子规则，不检查选择器
      } else {
        selectors.push(...prelude.split(',').map((part) => part.trim()));
      }
      index = end + 1;
    }
  };
  walk(withoutComments);
  return selectors;
}

/** 找到与 `open` 处 `{` 匹配的 `}`。 */
function findMatching(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

/* ── 反证检查：src/ 全量扫描 ───────────────────────────────────── */

const APP_ROOT = resolve(process.cwd());
const REPO_ROOT = resolve(APP_ROOT, '..', '..');
const SRC_ROOT = resolve(APP_ROOT, 'src');
const ONLINE_UI_ROOT = resolve(REPO_ROOT, 'packages', 'ui', 'src', 'online');

/** 递归列出目录下的所有 .ts / .tsx 文件。 */
function listSourceFiles(dir = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

/** 应用与共享在线 UI 的全部源文件。 */
function listAllSourceFiles(): string[] {
  return [...listSourceFiles(SRC_ROOT), ...listSourceFiles(ONLINE_UI_ROOT)];
}

/** 读取源文件并返回「行号 → 内容」。 */
function readLines(file: string): Array<{ line: number; text: string }> {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((text, index) => ({ line: index + 1, text }));
}

/** 源文件的相对路径（应用文件相对 apps/web，共享文件相对仓库根；统一用 `/`）。 */
function rel(file: string): string {
  const fromRepo = relative(REPO_ROOT, file).split(sep).join('/');
  return fromRepo.startsWith('apps/web/') ? fromRepo.slice('apps/web/'.length) : fromRepo;
}

/* ──────────────────────────────────────────────────────────────
 * 反证检查器 —— 「渲染层是否自己重画了行程正文」
 * ────────────────────────────────────────────────────────────── */

/**
 * 行程**正文**字段清单 —— 这些字段的**呈现权**属于共享包渲染器。
 *
 * 判据设计说明（这里是踩过坑才定下来的）：
 * - ❌ 第一版判据是「扫 `src/` 全量看有没有 `trip.days.map` 这类集合遍历」。
 * 两个问题：① **假阳性** —— 数据层的白名单 DTO 构造器（例如遍历 `trip.days`
 * 剥掉 `note`）是**正当的数据变换**，不是「React 重画」；
 * ② **可绕过** —— 把 `.map` 换成 `for...of` 就躲过去了，于是规则形同虚设，
 * 反而把人逼向更别扭的写法。
 * - ✅ 现在的判据：只查**渲染层**（`src/components/**` + `src/pages/**` 的 `.tsx`）
 * 是否引用了下列正文**字段**。数据层的 `.ts` 不在扫描范围 —— `.ts` 不产出 JSX，
 * 遍历行程集合是数据变换，不是渲染。
 * - ✅ 再配一条**运行时**校验（见「运行时：行程日标题的文本节点全部落在
 * trip-render-host 之内」），那条**无法被写法绕过**。
 */
const RENDER_CONTENT_FIELDS: Array<{ name: string; regex: RegExp }> = [
  { name: '行程日三段安排 day.slots', regex: /\.slots\b/ },
  { name: '餐食 id 列表 meal_ids', regex: /meal_ids/ },
  { name: '地点补充信息 place_infos', regex: /place_infos/ },
  { name: '公交 / 班线明细 transit_details', regex: /transit_details/ },
  { name: '交通段详情 how / cost_text / duration', regex: /cost_text|\.how\b|\.duration\b/ },
  { name: '交通段特别提醒 alert', regex: /\.alert\b/ },
  { name: '口碑内容 evidence / verdict / score', regex: /\.evidence\b|\.verdict\b|\.score\b/ },
  { name: '攻略链接 guide_url', regex: /guide_url/ },
  { name: '公交线路明细 first_last / ticket_channel', regex: /first_last|ticket_channel/ },
  { name: '地点补充描述 desc / food', regex: /\.desc\b|\.food\b/ },
];

/** 渲染层的文件范围（真正产出 JSX 的层）。 */
function isRenderLayer(relPath: string): boolean {
  if (!relPath.endsWith('.tsx')) return false;
  return (
    relPath.startsWith('src/components/') ||
    relPath.startsWith('src/pages/') ||
    relPath.startsWith('packages/ui/src/online/components/') ||
    relPath.startsWith('packages/ui/src/online/pages/')
  );
}

/**
 * 在渲染层里找出「引用了行程正文字段」的地方。
 *
 * @param files 待检查的文件（相对路径 + 行）
 * @returns 违规描述（空数组 = 没有重画）
 */
function findContentFieldViolations(
  files: Array<{ rel: string; lines: Array<{ line: number; text: string }> }>,
): string[] {
  const violations: string[] = [];
  for (const { rel: r, lines } of files) {
    if (!isRenderLayer(r)) continue;
    lines.forEach(({ line, text }) => {
      const trimmed = text.trim();
      // 跳过注释行（文档里提到字段名不算引用）
      if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return;
      for (const field of RENDER_CONTENT_FIELDS) {
        if (field.regex.test(text)) {
          violations.push(`${r}:${line} [${field.name}] ${trimmed.slice(0, 140)}`);
        }
      }
    });
  }
  return violations;
}


/**
 * 找出「出现在 trip-render-host 之外」的行程正文文本节点。
 *
 * 遍历**文本节点**（最细粒度）：祖先节点会因为包含宿主而天然命中文本，
 * 只有文本节点才能精确定位「这条文字到底渲染在哪儿」。
 *
 * @param container 扫描根
 * @param host 渲染宿主元素
 * @param markers 有辨识度的行程正文片段
 * @returns 违规描述（空数组 = 没有宿主外的重画）
 */
function findTitlesOutsideHost(
  container: HTMLElement,
  host: HTMLElement,
  markers: readonly string[],
): string[] {
  const outside: string[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const text = node.textContent ?? '';
    if (!text.trim()) continue;
    const parent = node.parentElement;
    if (!parent) continue;
    for (const marker of markers) {
      if (text.includes(marker) && !host.contains(parent)) {
        outside.push(`「${marker}」出现在 trip-render-host 之外（<${parent.tagName.toLowerCase()}>`);
      }
    }
  }
  return outside;
}

/* ──────────────────────────────────────────────────────────────
 * 1. 同源渲染：结构等价
 * ────────────────────────────────────────────────────────────── */

describe('QA · 同源渲染 —— DOM 结构等价', () => {
  /**
   * 【该比哪个节点？判断依据】
   *
   * 共享包 `renderTripHtml` 产出的是一个**完整 HTML 文档**，其 body 内依次是：
   * `<style id="trip-tokens">` → `<style id="trip-css">` → `<div id="app">`
   * → `<script id="trip-data">` → `<script id="trip-map-data">` → `<script id="trip-renderer">`
   *
   * App 侧 `TripSurface` 的挂载行为对上述序列做了三处**刻意**的加工：
   * a) `<style id="trip-css">` 被抽出并加作用域后单独注入 → 不在宿主内；
   * b) `<script id="trip-renderer">` 被显式执行一次 → 会**重写** `#daylist` /
   * `#costsum` / `#costdetail` / `#costtypesum` 的 innerHTML；
   * c) `#app > #map` 的占位内容被清空，改由 `MapView` 接管（地图不属于渲染器职责，
   * 渲染器只输出容器 + 序列化数据）。
   *
   * 而 `<script id="trip-data">` / `#trip-map-data` 是**数据载体**而非「行程内容」。
   *
   * 因此：
   * - 比整个 body → 必然不等（a/b/c 三处加工）；
   * - 比整个 `#app` → 必然不等（c：地图占位被替换）；
   * - 比 `#side` → 正确：它是**行程内容的完整容器**（三个 Tab 的全部面板都在其中），
   * 既不含数据载体，也不含被委派给 MapView 的地图容器，且 App 侧对它**不做任何改写**。
   *
   * 所以本文件的结论性断言是：**`#side` 子树结构等价** + **`#app` 根属性等价**。
   */
  it('#side 子树与共享包产物结构等价（节点级递归比对，非 innerHTML 字符串）', () => {
    const referenceHtml = renderTripHtml(trip);
    const referenceRoot = parseDetached(referenceHtml);
    const referenceSide = referenceRoot.querySelector('#side');
    expect(referenceSide, '共享包产物必须包含 #side').not.toBeNull();

    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;
    const mountedSide = host.querySelector('#side');
    expect(mountedSide, 'App 内必须挂载出 #side').not.toBeNull();

    const diffs = diffStructure(referenceSide, mountedSide, '#side');
    expect(diffs, `挂载后的 #side 与共享包产物结构不等价：\n${diffs.join('\n')}`).toEqual([]);
  });

  it('#app 根节点属性（含骨架指纹）完全一致', () => {
    const referenceRoot = parseDetached(renderTripHtml(trip));
    const referenceApp = referenceRoot.querySelector('#app');
    expect(referenceApp).not.toBeNull();

    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;
    const mountedApp = host.querySelector('#app');
    expect(mountedApp).not.toBeNull();

    for (const attr of ['id', 'data-sk', 'data-contract-version', 'data-renderer-version', 'data-fingerprint']) {
      expect(mountedApp?.getAttribute(attr), `属性 ${attr} 必须一致`).toBe(
        referenceApp?.getAttribute(attr),
      );
    }
    // 指纹必须真实存在（不能是空串）
    expect(mountedApp?.getAttribute('data-fingerprint') ?? '').toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('挂载的内容不是空壳：行程 / 交通 / 预算三类内容数量与共享包一致', () => {
    const referenceRoot = parseDetached(renderTripHtml(trip));
    const referenceSide = referenceRoot.querySelector('#side') as HTMLElement;

    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;
    const mountedSide = host.querySelector('#side') as HTMLElement;

    const count = (root: HTMLElement, selector: string): number =>
      root.querySelectorAll(selector).length;

    // 9 张日程卡、38 条交通段、38 条预算明细、5 类分类汇总、9 条住宿概览
    expect(count(mountedSide, '.daycard')).toBe(9);
    expect(count(mountedSide, '.mini')).toBe(38);
    // 费用明细 = 38 条预算项 + 9 个按天分组；分类汇总 5 行
    expect(count(mountedSide, '#costdetail .costitem')).toBe(38);
    expect(count(mountedSide, '#costdetail .costday')).toBe(9);
    expect(count(mountedSide, '#costtypesum .costcatrow')).toBe(5);
    expect(count(mountedSide, '#daybar button')).toBe(10); // 全部日期 + D1..D9
    expect(count(mountedSide, '#costdaybar button')).toBe(10);

    for (const selector of ['.daycard', '.mini', '#costdetail .costitem', '#costtypesum .costcatrow']) {
      expect(count(mountedSide, selector), `${selector} 数量必须与共享包一致`).toBe(
        count(referenceSide, selector),
      );
    }

    // 关键标题文本确实来自共享包产物
    expect(mountedSide.querySelector('h1')?.textContent).toBe(trip.title);
  });

  /**
   * 【运行时 · 绕过不了的版本】
   *
   * 静态检查永远可能被「换个写法」绕过。所以再加一条**运行时**判据：
   * 把行程里**有辨识度的字符串**（每个行程日的标题）在页面上找出来，
   * 断言它们的**文本节点**全部落在 `trip-render-host` 之内。
   *
   * 无论用 `.map`、`for...of`、还是任何别的写法重画，
   * 那些文本节点都会落在宿主之外 → 这条断言立刻变红。
   */
  it('运行时检查器本身能发现「宿主之外的重画」（合成样本自检）', () => {
    // 造一个「在宿主之外渲染行程日标题」的假 DOM —— 正是「React 重画」的样子。
    const title = trip.days[0]?.title ?? '';
    expect(title.length).toBeGreaterThan(0);

    const container = document.createElement('div');
    const host = document.createElement('div');
    host.setAttribute('data-testid', 'trip-render-host');
    host.innerHTML = '<div id="app"><h2></h2></div>';
    const fake = document.createElement('div');
    fake.textContent = title; // ← 宿主之外的重画
    container.appendChild(host);
    container.appendChild(fake);

    const hits = findTitlesOutsideHost(container, host, [title]);
    expect(hits.length, '运行时检查器漏掉了宿主之外的重画').toBeGreaterThan(0);

    // 对照：同一段文字放在宿主之内 → 不应报警
    const clean = document.createElement('div');
    const cleanHost = document.createElement('div');
    cleanHost.setAttribute('data-testid', 'trip-render-host');
    cleanHost.innerHTML = `<div id="app"><h2>${title}</h2></div>`;
    clean.appendChild(cleanHost);
    expect(findTitlesOutsideHost(clean, cleanHost, [title])).toEqual([]);
  });

  it('运行时：行程日标题的文本节点全部落在 trip-render-host 之内', async () => {
    const PLAN_ID = 'plan_runtime_probe';
    // 通过 fakeServer 提供一个含该版本的行程（ItineraryTab 自建 shell 会经 repository 读服务端）。
    fakeServer.install();
    fakeServer.reset();
    const { token, user } = fakeServer.loginAs('probe@example.com');
    persistSession({ token, user });
    fakeServer.seed({
      plans: [
        {
          id: PLAN_ID,
          owner_user_id: user.id,
          name: '探针计划',
          origin: '杭州',
          destinations: ['云岭'],
          headcount: 3,
          preferences: { tags: [] },
          revision: 1,
          status: 'active',
          created_at: '2027-01-01T00:00:00.000Z',
          updated_at: '2027-01-01T00:00:00.000Z',
        },
      ],
      versions: [
        {
          id: 'iv_runtime_probe',
          plan_id: PLAN_ID,
          version_no: 1,
          source: 'import',
          fingerprint: 'fp1',
          contract_version: '1.0',
          renderer_version: '1.0',
          is_active: true,
          created_at: '2027-01-01T00:00:00.000Z',
          data: trip as unknown as Record<string, unknown>,
          phases: [],
        },
      ],
    });

    const plan: Plan = {
      id: PLAN_ID,
      title: '探针计划',
      origin: '杭州',
      destinations: ['云岭'],
      travelers: 3,
      preferences: [],
      member_roles: [],
      accommodation_standard: '舒适',
      notes: '',
      owner_user_id: 'u_probe',
      created_at: '2027-01-01T00:00:00.000Z',
      updated_at: '2027-01-01T00:00:00.000Z',
    };

    // 只给渲染层用到的能力；不给任何写能力，避免引入额外 UI 干扰。
    const permissions = {
      can: (id: string) => id === 'itinerary:read' || id === 'overview:read',
      capabilities: ['itinerary:read', 'overview:read'],
      isMember: true,
      isOwner: false,
      isAdmin: false,
      isParticipant: false,
      isSuperAdmin: false,
      role: 'participant',
      members: [],
      loading: false,
      refresh: async () => undefined,
      canEditExpense: () => false,
      canDeleteExpense: () => false,
    } as unknown as Permissions;

    const { container } = render(
      <MemoryRouter initialEntries={[`/plans/${PLAN_ID}/itinerary`]}>
        <ItineraryTab planId={PLAN_ID} plan={plan} versionId={null} permissions={permissions} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      const host = container.querySelector('[data-testid="trip-render-host"]');
      expect(host?.querySelector('#app')).toBeTruthy();
    });

    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;

    // 有辨识度的字符串：每个行程日的标题（它们在行程域里唯一）
    const distinctive = trip.days.map((day) => day.title).filter(Boolean);
    expect(distinctive.length).toBeGreaterThan(0);

    const outside = findTitlesOutsideHost(container, host, distinctive);
    expect(
      outside,
      `行程正文在宿主之外被渲染了 —— 存在第二条渲染路径：\n${outside.join('\n')}`,
    ).toEqual([]);
  });

  it('唯一被刻意替换的节点是地图容器 #map（渲染器出离线示意图，App 内由 MapView 接管）', () => {
    const referenceRoot = parseDetached(renderTripHtml(trip));
    const referenceMap = referenceRoot.querySelector('#map') as HTMLElement;
    // 参考产物（= 导出的单文件 HTML）：地图容器里是**内联 SVG 示意图**。
    // 导出文件不能带真实底图 —— 高德 key 是浏览器端公开凭证，写进去等于分发给每个拿到文件的人。
    expect(referenceMap.querySelector('svg.mpsvg__canvas')).not.toBeNull();
    // 底图用高德公开瓦片（无 key），覆盖层是同源数据画出来的点与线
    expect(referenceMap.querySelectorAll('svg.mpsvg__canvas image').length).toBeGreaterThan(0);
    // 用户可见文案只有「地图 / 示意图」：不再出现任何密钥 / 底图来源说明
    expect(referenceMap.textContent).toContain('地图 ·');
    expect(referenceMap.textContent).not.toContain('不含任何密钥');
    expect(referenceMap.textContent).not.toContain('底图');
    expect(referenceMap.textContent).not.toContain('瓦片');
    // 导出产物不能出现「实际记账」列 / 字样
    expect(referenceRoot.querySelector('#side')?.textContent ?? '').not.toContain('实际记账');

    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;
    const mountedMap = host.querySelector('#map') as HTMLElement;
    // 挂载后：占位被清空，改由 MapView 接管（无 key → 自带示意图；仍可切换地点列表）
    expect(mountedMap.querySelector('.maphint')).toBeNull();
    expect(
      mountedMap.querySelector('[data-testid="map-sketch"], [data-testid="map-fallback"]'),
    ).not.toBeNull();
  });
});

/* ──────────────────────────────────────────────────────────────
 * 2. CSS 作用域隔离
 * ────────────────────────────────────────────────────────────── */

describe('QA · 渲染器 CSS 作用域隔离', () => {
  it('不存在会污染宿主的裸选择器（html / body / table / th,td 等）', () => {
    const { container } = render(<TripSurface data={trip} />);
    const scopedCss =
      container.querySelector('[data-testid="trip-scoped-css"]')?.textContent ?? '';
    expect(scopedCss.length).toBeGreaterThan(0);

    const selectors = collectSelectors(scopedCss);
    expect(selectors.length).toBeGreaterThan(20);

    // 逐条检查：每个选择器的第一个复合选择器都必须落在作用域内
    for (const selector of selectors) {
      expect(
        selector.startsWith('.trip-render-host'),
        `选择器「${selector}」未被 .trip-render-host 作用域覆盖`,
      ).toBe(true);
    }

    // 明确点名的裸选择器一个都不许残留：
    // 「裸」= 选择器的**第一个复合选择器**就是 html/body/table/th/td/h1/p
    // （这类规则会作用到宿主页面的同名元素上）。
    const bare = selectors.filter((selector) =>
      /^(html|body|table|th|td|h1|p)(?![a-zA-Z0-9_-])/.test(selector),
    );
    expect(bare, `残留裸选择器：${bare.join(' | ')}`).toEqual([]);

    // 渲染器原始 CSS 里确实有 html,body{...} 规则 —— 证明上面的检查有意义
    const rawCss = renderTripHtml(trip);
    expect(rawCss).toMatch(/html,body\s*\{/);
    expect(scopedCss).not.toMatch(/html,body\s*\{/);
  });

  it('作用域规则同时覆盖了 html 与 body 的原始语义（都被替换为作用域本身）', () => {
    const { container } = render(<TripSurface data={trip} />);
    const scopedCss =
      container.querySelector('[data-testid="trip-scoped-css"]')?.textContent ?? '';
    // 原 `html,body{margin:0;...}` → `.trip-render-host,.trip-render-host{...}`
    expect(scopedCss).toMatch(/\.trip-render-host\s*,\s*\.trip-render-host\s*\{/);
    // `body.collapsed` → `.trip-render-host.collapsed`
    expect(scopedCss).toMatch(/\.trip-render-host\.collapsed\s+#side/);
    // 通用标签选择器也被加上作用域
    expect(scopedCss).toMatch(/\.trip-render-host h1\s*\{/);
    expect(scopedCss).toMatch(/\.trip-render-host details\.more2\s*>\s*summary\s*\{/);
  });
});

/* ──────────────────────────────────────────────────────────────
 * 3. 受保护配色真实出现在渲染产物中
 * ────────────────────────────────────────────────────────────── */

describe('QA · 受保护配色出现在渲染产物中', () => {
  /** 受保护配色契约 配色契约（写死字面值，不引用共享包常量，避免自证）。 */
  const PROTECTED = {
    air: '#2563eb',
    road: '#0f766e',
    city: '#b45309',
    walk: '#64748b',
    within: '#7c3aed',
    accent: '#0f766e',
  } as const;

  it('令牌层（trip-tokens）里 6 个受保护色值全部真实出现', () => {
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;
    const tokens = host.querySelector<HTMLStyleElement>('style#trip-tokens')?.textContent ?? '';
    expect(tokens.length).toBeGreaterThan(0);

    expect(tokens).toContain(`--air:${PROTECTED.air}`);
    expect(tokens).toContain(`--road:${PROTECTED.road}`);
    expect(tokens).toContain(`--city:${PROTECTED.city}`);
    expect(tokens).toContain(`--walk:${PROTECTED.walk}`);
    expect(tokens).toContain(`--within:${PROTECTED.within}`);
    expect(tokens).toContain(`--accent:${PROTECTED.accent}`);
  });

  it('地图序列化数据里的交通方式配色就是受保护色值', () => {
    const { container } = render(<TripSurface data={trip} />);
    const host = container.querySelector('[data-testid="trip-render-host"]') as HTMLElement;
    const raw = host.querySelector('#trip-map-data')?.textContent ?? '';
    expect(raw.length).toBeGreaterThan(0);
    const payload = JSON.parse(raw) as {
      mode_colors: Record<string, string>;
      places: unknown[];
      segments: unknown[];
    };
    expect(payload.mode_colors['air']).toBe(PROTECTED.air);
    expect(payload.mode_colors['road']).toBe(PROTECTED.road);
    expect(payload.mode_colors['city']).toBe(PROTECTED.city);
    expect(payload.mode_colors['walk']).toBe(PROTECTED.walk);
    expect(payload.mode_colors['within']).toBe(PROTECTED.within);
    // 地图数据确实带上了 32 个地点 / 38 条线段
    expect(payload.places).toHaveLength(32);
    expect(payload.segments).toHaveLength(38);
  });
});

/* ──────────────────────────────────────────────────────────────
 * 4. 反证检查：src/ 中是否存在「用 React 重画行程内容」的代码路径
 * ────────────────────────────────────────────────────────────── */

describe('QA · 反证检查（无 React 重画路径）', () => {
  const files = listAllSourceFiles();
  const sourceFiles = files.map((file) => ({ file, rel: rel(file), lines: readLines(file) }));

  it('源码里存在可扫描的文件（扫描非空，避免「扫了个寂寞」的空通过）', () => {
    expect(sourceFiles.length).toBeGreaterThan(30);
    expect(sourceFiles.some((f) => f.rel.endsWith('components/TripSurface.tsx'))).toBe(true);
  });

  it('dangerouslySetInnerHTML 只出现在 TripSurface.tsx，且只用于 <style> 标签', () => {
    const hits: string[] = [];
    for (const { rel: r, lines } of sourceFiles) {
      lines.forEach(({ line, text }) => {
        if (text.includes('dangerouslySetInnerHTML')) hits.push(`${r}:${line}: ${text.trim()}`);
      });
    }
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      expect(
        hit.startsWith('packages/ui/src/online/components/TripSurface.tsx:'),
        `越界注入点：${hit}`,
      ).toBe(true);
    }
    // 唯一一处是渲染器 CSS 的作用域 <style>
    const tripSurface = sourceFiles.find(
      (f) => f.rel === 'packages/ui/src/online/components/TripSurface.tsx',
    );
    const injection = tripSurface?.lines.find((l) => l.text.includes('dangerouslySetInnerHTML'));
    expect(injection?.text).toContain('<style');
  });

  it('renderTripHtml / renderTripFragment 只在同源渲染桥与导出入口被引用', () => {
    const allowed = new Set([
      'packages/ui/src/online/lib/tripRender.ts',
      'packages/ui/src/online/lib/taskPackage.ts',
      'packages/ui/src/online/pages/SharePage.tsx',
      'src/pages/PlanDetailPage.tsx',
      // 任务包（「和 AI 改」取材出口）只能经同源渲染器产出单文件 HTML，
      // 是合法消费者；本文件只做数据层裁剪，绝不自造外壳。
      'src/lib/taskPackage.ts',
    ]);
    const hits: string[] = [];
    for (const { rel: r, lines } of sourceFiles) {
      lines.forEach(({ line, text }) => {
        // 只看真正的代码行，跳过文档注释（注释里提到函数名不算引用）
        const trimmed = text.trim();
        if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) return;
        if (/renderTripHtml|renderTripFragment/.test(text)) {
          hits.push(`${r}:${line}: ${trimmed}`);
        }
      });
    }
    expect(hits.length).toBeGreaterThan(0);
    for (const hit of hits) {
      const file = hit.split(':')[0] ?? '';
      expect(allowed.has(file), `渲染器被越权引用：${hit}`).toBe(true);
    }
  });

  it('渲染层不引用「行程正文字段」（这些字段的呈现权属于共享包渲染器）', () => {
    const offenders = findContentFieldViolations(sourceFiles);
    expect(
      offenders,
      `渲染层引用了行程正文字段（= 自己重画渲染器的内容）：\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('静态检查器本身能发现「重画」（合成样本自检 —— 证明规则不是摆设）', () => {
    // 合成一个「用 React 重画行程正文」的假实现，喂给检查器，必须被抓出来。
    const synthetic = [
      {
        rel: 'src/components/FakeTrip.tsx',
        lines: [
          { line: 1, text: "import type { TripData } from '../data/types';" },
          { line: 2, text: 'export function FakeTrip({ data }: { data: TripData }) {' },
          { line: 3, text: '  return <ul>' },
          { line: 4, text: '    {data.days.map((day) => (' },
          { line: 5, text: '      <li key={day.day_no}>{day.slots.morning}</li>' },
          { line: 6, text: '    ))}' },
          { line: 7, text: '  </ul>;' },
          { line: 8, text: '}' },
        ],
      },
    ];
    const violations = findContentFieldViolations(synthetic);
    expect(violations.length, '检查器漏掉了合成的重画实现').toBeGreaterThan(0);
    expect(violations.join('\n')).toContain('slots');
  });

  it('行程正文的容器只有 TripSurface 一处（其它页面不直接渲染 days/places/segments 内容）', () => {
    // ItineraryTab 是页面壳：只给渲染器一个定高容器（版本/导入/导出已上移到页头，
    // 日期与方式筛选由渲染器自带的 chip 提供，宿主不再画第二套）
    const itTab = sourceFiles.find(
      (f) => f.rel === 'packages/ui/src/online/pages/ItineraryTab.tsx',
    );
    const text = itTab?.lines.map((l) => l.text).join('\n') ?? '';
    expect(text).toContain('<TripSurface');
    // 页面壳里不得出现 slots / meal / segment 等正文内容的渲染
    expect(text).not.toMatch(/\.slots\./);
    expect(text).not.toMatch(/segments\.map/);
    expect(text).not.toMatch(/meals\b/);
  });

  it('TripSurface 的挂载方式是把共享包产出的 HTML 片段整体塞进宿主', () => {
    const tripSurface = sourceFiles.find(
      (f) => f.rel === 'packages/ui/src/online/components/TripSurface.tsx',
    );
    const text = tripSurface?.lines.map((l) => l.text).join('\n') ?? '';
    expect(text).toContain('buildTripArtifacts');
    expect(text).toContain('host.innerHTML = artifacts.fragment');
    // 不得出现 JSX 形式的行程内容节点
    expect(text).not.toMatch(/<div className="daycard"/);
    expect(text).not.toMatch(/<section className="panel"/);
  });
});
