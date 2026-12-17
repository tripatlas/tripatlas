/**
 * QA · F. 骨架指纹（推荐方案与理由 原则 3「P3 骨架指纹校验」+ 骨架 Manifest 与指纹算法 / 契约版本兼容策略）
 * ---------------------------------------------------------------
 * 期望值来源：
 * - 推荐方案与理由 原则 3：模板骨架带结构指纹，导入时比对，指纹不符即判定为 P2 降级路径；
 * - 骨架 Manifest 与指纹算法：Manifest = css_hash + runtime_hash + shell_hash + anchors + 版本号；
 * - 契约版本兼容策略：「指纹**包含**版本号；版本相同但指纹不同 = 文件被改（而非版本演进）」
 *   → 由此推出：**同一 renderer_version 的指纹必须与行程数据无关**（否则 App 无法持有"官方指纹"）；
 * - `src/contract/fingerprint.ts` 自身的契约注释：「本实现把 Manifest 定义为**数据无关**的五元组」。
 */
import { describe, expect, it } from 'vitest';

import {
  buildSkeletonManifest,
  compareSkeletonFingerprint,
  computeSkeletonFingerprint,
  extractDataRegion,
} from '../../src/contract/index.js';
import { exportContractPackage } from '../../src/export/index.js';
import { renderTripHtml } from '../../src/renderer/index.js';
import type { TripData } from '../../src/types/index.js';
import { clone, referenceTrip } from './helpers.js';

const trip = referenceTrip();
const html = renderTripHtml(trip);

describe('指纹确定性（骨架 Manifest 与指纹算法「纯函数、确定性」）', () => {
  it('同一输入两次计算完全相同', () => {
    expect(computeSkeletonFingerprint(html)).toBe(computeSkeletonFingerprint(html));
  });

  it('指纹格式为 sha256: + 64 位十六进制', () => {
    expect(computeSkeletonFingerprint(html)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('同一份数据多次渲染的指纹一致（模板 / 导出 / React 片段三者同指纹）', () => {
    const a = computeSkeletonFingerprint(renderTripHtml(trip));
    const b = computeSkeletonFingerprint(renderTripHtml(referenceTrip()));
    const c = computeSkeletonFingerprint(exportContractPackage(trip));
    expect(a).toBe(b);
    expect(a).toBe(c);
  });
});

describe('对骨架改动敏感（推荐方案与理由 原则 3）', () => {
  it('改动 L2 渲染器 CSS → 指纹变化', () => {
    const tampered = html.replace('#side{width:var(--side-width)', '#side{width:999px');
    expect(tampered).not.toBe(html);
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('改动 L2 渲染器 JS → 指纹变化', () => {
    const tampered = html.replace('var CTX =', 'var CTX_TAMPERED =');
    expect(tampered).not.toBe(html);
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('删除一个骨架标记（data-sk）→ 指纹变化', () => {
    const tampered = html.replace(' data-sk="daylist"', '');
    expect(tampered).not.toBe(html);
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('增删一个骨架结构元素 → 指纹变化', () => {
    const tampered = html.replace('</aside>', '<div class="injected"></div></aside>');
    expect(tampered).not.toBe(html);
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });

  it('改一个骨架锚点 id → 指纹变化', () => {
    const tampered = html.replace('id="map" data-sk="map"', 'id="map2" data-sk="map"');
    expect(tampered).not.toBe(html);
    expect(computeSkeletonFingerprint(tampered)).not.toBe(computeSkeletonFingerprint(html));
  });
});

describe('对数据改动不敏感（契约版本兼容策略：版本相同但指纹不同 = 文件被改）', () => {
  /** 改动数据后指纹应保持不变。 */
  function fingerprintAfter(mutate: (data: TripData) => void): string {
    const mutated = clone(trip);
    mutate(mutated);
    return computeSkeletonFingerprint(renderTripHtml(mutated));
  }

  const baseline = computeSkeletonFingerprint(html);

  it('改标题 / 副标题 → 指纹不变', () => {
    expect(fingerprintAfter((d) => { d.title = '完全不同的标题'; })).toBe(baseline);
    expect(fingerprintAfter((d) => { d.subtitle = '完全不同的副标题'; })).toBe(baseline);
  });

  it('改地点名称 / 坐标 → 指纹不变', () => {
    expect(fingerprintAfter((d) => { d.places[0]!.name = '新名字'; })).toBe(baseline);
    expect(fingerprintAfter((d) => { d.places[0]!.lat = 1.234; })).toBe(baseline);
  });

  it('改预算金额 → 指纹不变', () => {
    expect(fingerprintAfter((d) => { d.budget_items[0]!.low = 999; })).toBe(baseline);
    expect(fingerprintAfter((d) => { d.budget_items[0]!.high = 1999; })).toBe(baseline);
  });

  it('改每日安排 / 餐食 / 口碑文案 → 指纹不变', () => {
    expect(fingerprintAfter((d) => { d.days[0]!.slots.morning = '新的上午安排'; })).toBe(baseline);
    expect(
      fingerprintAfter((d) => {
        Object.values(d.meals)[0]!.text = '新的餐食文案';
      }),
    ).toBe(baseline);
    expect(
      fingerprintAfter((d) => {
        const key = Object.keys(d.ratings)[0]!;
        d.ratings[key]!.evidence = '新的口碑依据';
      }),
    ).toBe(baseline);
  });

  it('增删地点 / 行程日 → 指纹不变（动态容器子树被跳过）', () => {
    expect(fingerprintAfter((d) => { d.places.push({ key: 'zz', name: '新地点', type: 'spot' }); })).toBe(baseline);
    expect(fingerprintAfter((d) => { d.days.pop(); })).toBe(baseline);
  });

  it('增删住宿分站卡 / 特别提醒 → 指纹不变', () => {
    expect(fingerprintAfter((d) => { d.stays.push({ city: '新城市', nights: 1 }); })).toBe(baseline);
    expect(
      fingerprintAfter((d) => {
        d.reminders.push({ category: '风险', title: '新提醒', content: '正文' });
      }),
    ).toBe(baseline);
  });

  it('改路线条节点 → 指纹不变', () => {
    expect(
      fingerprintAfter((d) => {
        d.overview.route = [
          { name: '新起点', kind: 'origin' },
          { name: '新城市', kind: 'city' },
          { name: '新起点', kind: 'home' },
        ];
      }),
    ).toBe(baseline);
  });
});

describe('声明 == 复算（推荐方案与理由 原则 3 / 骨架 Manifest 与指纹算法 导入时三重比对）', () => {
  it('导出产物中声明的指纹，必须能从该产物本身复算出来并相等', () => {
    const exported = exportContractPackage(trip);
    const declared = extractDataRegion(exported).markerParams['fingerprint'] ?? null;
    expect(declared).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeSkeletonFingerprint(exported)).toBe(declared);
  });

  it('比对结果 matched === true，且没有缺失的骨架标记', () => {
    const exported = exportContractPackage(trip);
    const declared = extractDataRegion(exported).markerParams['fingerprint'] ?? null;
    const comparison = compareSkeletonFingerprint(exported, declared);
    expect(comparison.matched).toBe(true);
    expect(comparison.actual).toBe(declared);
    expect(comparison.missingMarkers).toEqual([]);
  });

  it('声明被篡改 → matched === false（能发现"改了骨架却没改声明"）', () => {
    const tampered = exportContractPackage(trip).replace(
      /fingerprint=sha256:[0-9a-f]{64}/,
      'fingerprint=sha256:0000000000000000000000000000000000000000000000000000000000000000',
    );
    const declared = extractDataRegion(tampered).markerParams['fingerprint'] ?? null;
    expect(compareSkeletonFingerprint(tampered, declared).matched).toBe(false);
  });

  it('Manifest 覆盖 CSS / 渲染器 JS / 骨架结构 / 锚点 / 版本号（骨架 Manifest 与指纹算法）', () => {
    const manifest = buildSkeletonManifest(html);
    expect(manifest.css_hash).toMatch(/^sha256:/);
    expect(manifest.runtime_hash).toMatch(/^sha256:/);
    expect(manifest.shell_hash).toMatch(/^sha256:/);
    expect(manifest.anchors).toContain('app');
    expect(manifest.anchors).toContain('map');
    expect(manifest.contract_version).toBeTruthy();
    expect(manifest.renderer_version).toBeTruthy();
  });

  it('骨架标记缺失可被诊断出来', () => {
    const tampered = html.replace(' data-sk="daylist"', '');
    const comparison = compareSkeletonFingerprint(tampered, null);
    expect(comparison.missingMarkers).toContain('daylist');
  });
});
