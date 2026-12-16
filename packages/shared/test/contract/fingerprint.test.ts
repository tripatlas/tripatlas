/**
 * D. 契约与骨架指纹：确定性、版本双轨、篡改可检测。
 */
import { describe, expect, it } from 'vitest';

import {
  CONTRACT_VERSION,
  RENDERER_VERSION,
  buildSkeletonManifest,
  compareSkeletonFingerprint,
  computeSkeletonFingerprint,
  extractDataRegion,
  readTemplateMeta,
} from '../../src/contract/index.js';
import { exportContractPackage } from '../../src/export/index.js';
import { renderTripHtml } from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

const trip = loadReferenceTrip();
const html = renderTripHtml(trip);

describe('D · 版本双轨（contract_version / renderer_version 独立演进）', () => {
  it('两者取值独立且都是字符串', () => {
    expect(CONTRACT_VERSION).toBe('2.0');
    // 骨架版本随结构 / 样式约定演进（当前为时间轴节点行 + 费用列表面板）。
    expect(RENDERER_VERSION).toBe('1.4');
    expect(CONTRACT_VERSION).not.toBe(RENDERER_VERSION + '_x');
  });

  it('契约包同时声明两个版本号', () => {
    const exported = exportContractPackage(trip);
    expect(exported).toContain(`contract_version=${CONTRACT_VERSION}`);
    expect(exported).toContain(`renderer_version=${RENDERER_VERSION}`);
  });

  it('元信息区可读回 TemplateMeta', () => {
    const exported = exportContractPackage(trip);
    const meta = readTemplateMeta(exported);
    expect(meta?.contract_version).toBe(CONTRACT_VERSION);
    expect(meta?.renderer_version).toBe(RENDERER_VERSION);
    expect(meta?.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('D · 指纹确定性', () => {
  it('同输入两次计算结果完全相同', () => {
    const first = computeSkeletonFingerprint(html);
    const second = computeSkeletonFingerprint(html);
    expect(first).toBe(second);
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('同一份数据的多次渲染产物指纹一致（模板与导出同指纹）', () => {
    const a = computeSkeletonFingerprint(renderTripHtml(trip));
    const b = computeSkeletonFingerprint(renderTripHtml(loadReferenceTrip()));
    expect(a).toBe(b);
  });

  it('契约包文档与 React 片段的指纹一致', () => {
    const exported = exportContractPackage(trip);
    expect(computeSkeletonFingerprint(exported)).toBe(computeSkeletonFingerprint(html));
  });
});

describe('D · 改动骨架特征后结果不同', () => {
  it('改动 L2 渲染器 CSS → 指纹变化', () => {
    const tampered = html.replace('#side{width:var(--side-width)', '#side{width:999px');
    expect(tampered).not.toBe(html);
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('改动 L2 渲染器 JS → 指纹变化', () => {
    const tampered = html.replace('var CTX =', 'var CTX_TAMPERED =');
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('删除骨架标记（data-sk）→ 指纹变化', () => {
    const tampered = html.replace(' data-sk="daylist"', '');
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('改动骨架外壳（增删一个结构元素）→ 指纹变化', () => {
    const tampered = html.replace('</aside>', '<div class="injected"></div></aside>');
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });
});

/**
 * 期望值来源：**推荐方案与理由 原则 3 + 骨架 Manifest 与指纹算法** ——
 * 指纹 = 「只含骨架的规范化 Manifest」的哈希（版本 + CSS 哈希 + bundle 哈希 + 外壳哈希 + 锚点集合），
 * **不含数据区**。因此：
 * - 改骨架 → **必然**变指纹；
 * - 改数据 → **必然不变**指纹（否则「模板与导出同指纹」「指纹与数据无关」两条都失效）。
 */
describe('D · 指纹只覆盖骨架，不含数据', () => {
  it('改行程数据（标题 / 地点名 / 预算金额）→ 指纹不变', () => {
    const changed = loadReferenceTrip();
    changed.title = '完全不同的标题';
    changed.places[0]!.name = '完全不同的地点名';
    changed.budget_items[0]!.low = 99999;
    changed.budget_items[0]!.high = 100000;
    changed.days[0]!.title = '改了标题的第一天';

    expect(computeSkeletonFingerprint(renderTripHtml(changed))).toBe(
      computeSkeletonFingerprint(html),
    );
  });

  it('增删行程日（数据变化）→ 指纹不变', () => {
    const changed = loadReferenceTrip();
    changed.days.pop();
    expect(computeSkeletonFingerprint(renderTripHtml(changed))).toBe(
      computeSkeletonFingerprint(html),
    );
  });

  it('指纹 Manifest 不含数据区内容（只含版本 / CSS / bundle / 骨架 / 锚点）', () => {
    const manifest = buildSkeletonManifest(html);
    expect(Object.keys(manifest).sort()).toEqual([
      'anchors',
      'contract_version',
      'css_hash',
      'renderer_version',
      'runtime_hash',
      'shell_hash',
    ]);
    // Manifest 的任何字段都不应包含行程内容
    const serialized = JSON.stringify(manifest);
    expect(serialized).not.toContain('屯溪老街');
    expect(serialized).not.toContain('假期前');
  });
});

describe('D · 样式令牌（L3）改动不影响指纹', () => {
  it('改 --accent 的取值 → 指纹不变（改配色是 AI 被允许的行为）', () => {
    const base = renderTripHtml(trip);
    const recolored = renderTripHtml(trip, { styleTokens: { '--accent': '#ff0000' } });
    expect(recolored).not.toBe(base);
    expect(computeSkeletonFingerprint(recolored)).toBe(computeSkeletonFingerprint(base));
  });
});

describe('D · 指纹比对与数据区提取', () => {
  it('声明指纹与复算指纹一致 → matched', () => {
    const exported = exportContractPackage(trip);
    const region = extractDataRegion(exported);
    const declared = region.markerParams['fingerprint'] ?? null;
    const comparison = compareSkeletonFingerprint(exported, declared);
    expect(comparison.matched).toBe(true);
    expect(comparison.actual).toBe(declared);
    expect(comparison.missingMarkers).toEqual([]);
  });

  it('声明指纹被篡改 → matched = false', () => {
    const tampered = exportContractPackage(trip).replace(
      /fingerprint=sha256:[0-9a-f]{64}/,
      'fingerprint=sha256:0000000000000000000000000000000000000000000000000000000000000000',
    );
    const region = extractDataRegion(tampered);
    const declared = region.markerParams['fingerprint'] ?? null;
    const comparison = compareSkeletonFingerprint(tampered, declared);
    expect(comparison.matched).toBe(false);
  });

  it('Manifest 覆盖 CSS / 渲染器 / 骨架三部分', () => {
    const manifest = buildSkeletonManifest(html);
    expect(manifest.css_hash).toMatch(/^sha256:/);
    expect(manifest.runtime_hash).toMatch(/^sha256:/);
    expect(manifest.shell_hash).toMatch(/^sha256:/);
    expect(manifest.anchors).toContain('app');
    expect(manifest.anchors).toContain('map');
  });
});
