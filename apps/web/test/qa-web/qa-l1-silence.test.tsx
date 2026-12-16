/**
 * QA 独立复核 · L1 静默 / 导入预检面板（任务 C）。
 * ---------------------------------------------------------------
 * 【独立复现路径】
 * 1. 用共享包 `migrateLegacy` 把参考 fixture（旧格式）迁成 `TripData`；
 * 2. 分别走 **（JSON）** 与 **（完整 HTML 文档）** 两个通道跑 `parseImport`；
 * 3. 断言两个通道得到**同一份**问题画像；
 * 4. 把真实问题清单喂给**真实的预检面板组件**（UI 层），断言：
 * - 进面板的 blocking **恰好 2 条**，且均为 `XREF_ORPHAN_RATING`；
 * - `CONTENT_TRANSIT_MISSING` 一条都不进面板。
 *
 * 期望值不是抄来的：8 条 CONTENT_TRANSIT_MISSING 与 2 条孤儿口碑，
 * 都是由「哪些交通段缺公交明细」「哪些口碑没有对应地点」**逐条枚举**得到的。
 */

import { describe, expect, it, vi } from 'vitest';

/**
 * 【超时上限】本文件部分用例会渲染完整页面 + 假服务端（fetch 桩），
 * 在 CI 满负载下可能超过 vitest 默认的单用例 5 秒上限而被误判为失败
 * （实测在并行负载下会出现整片 `timed out in 5000ms`，单独重跑则全绿）。
 *
 * 这里在**模块级**放宽到 30s —— 只影响本文件。
 * ⚠️ 两点注意：
 * 1. 必须在**模块级**（文件顶部）调用才有效：模块级调用发生在 collection 阶段，
 * 早于任务创建；而放进 `beforeEach` 就太晚了（任务已全部创建完）。
 * 2. **同步**用例体永远无法被超时打断（事件循环被阻塞）——
 * 用同步探针验证「超时是否生效」会得到假阴性，判断机制要用带 `await` 的异步用例。
 *
 * 配置层 `vite.config.ts` 里另有一层项目级 30s 兜底（全仓生效），两者语义一致、不冲突。
 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });


import { render, screen } from '@testing-library/react';
import { parseImport } from '@tripatlas/shared/parser';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import { renderTripHtml } from '@tripatlas/shared/renderer';
import type { ImportIssue } from '@tripatlas/shared/parser';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import {
  ImportPrecheckPanel,
  selectPrecheckIssues,
} from '../../src/components/ImportPrecheckPanel';

/* ── 参考 fixture（路径不写死） ── */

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

/* ──────────────────────────────────────────────────────────────
 * 1. 真实问题清单
 * ────────────────────────────────────────────────────────────── */

describe('QA · 导入问题清单（独立复现）', () => {
  it('（JSON）与 （HTML）两个通道产出完全一致的问题画像', () => {
    const viaJson = parseImport(JSON.stringify(trip));
    const viaHtml = parseImport(renderTripHtml(trip));

    expect(viaJson.channel).toBe('P3');
    expect(viaHtml.channel).toBe('P1');
    expect(viaJson.level).toBe('L2');
    expect(viaHtml.level).toBe('L2');

    const normalize = (issues: readonly ImportIssue[]): unknown =>
      issues.map((issue) => ({
        code: issue.code,
        severity: issue.severity,
        path: issue.location.path,
      }));

    expect(normalize(viaHtml.issues)).toEqual(normalize(viaJson.issues));
  });

  it('进面板的 blocking 恰好 2 条，且均为 XREF_ORPHAN_RATING', () => {
    const result = parseImport(JSON.stringify(trip));
    const blocking = result.issues.filter((issue) => issue.severity === 'blocking');

    expect(blocking).toHaveLength(2);
    expect(blocking.map((issue) => issue.code)).toEqual([
      'XREF_ORPHAN_RATING',
      'XREF_ORPHAN_RATING',
    ]);
    // 路径分别指向星 / 柳两个孤儿口碑
    expect(blocking[0]?.location.path).toContain('/trip/ratings/wuming');
    expect(blocking[1]?.location.path).toContain('/trip/ratings/laohuai');
    // 两条问题都带定位标签与影响说明（面板要展示得出来）
    for (const issue of blocking) {
      expect(issue.location.label.length).toBeGreaterThan(0);
      expect(issue.impact.length).toBeGreaterThan(0);
      expect(issue.message.length).toBeGreaterThan(0);
    }
  });

  it('孤儿口碑的判定与 fixture 事实一致：只有带自带的地点名的口碑才是孤儿', () => {
    const result = parseImport(JSON.stringify(trip));
    const orphanPaths = result.issues
      .filter((issue) => issue.code === 'XREF_ORPHAN_RATING')
      .map((issue) => issue.location.path.replace('/trip/ratings/', ''));

    // fixture 里只有 star / liuguo 两条口碑自带地点名（没有对应 place key）
    const rawOrphans = Object.entries(legacy.RATE)
      .filter(([, value]) => Boolean(value.n))
      .map(([key]) => key)
      .sort();
    expect(orphanPaths.sort()).toEqual(rawOrphans);
    expect(rawOrphans).toEqual(['laohuai', 'wuming']);
  });

  it('CONTENT_TRANSIT_MISSING 一律是 warn（L1），且数量为 8', () => {
    const result = parseImport(JSON.stringify(trip));
    const transitIssues = result.issues.filter(
      (issue) => issue.code === 'CONTENT_TRANSIT_MISSING',
    );

    expect(transitIssues).toHaveLength(8);
    for (const issue of transitIssues) {
      expect(issue.severity).toBe('warn');
      expect(issue.severity).not.toBe('blocking');
    }
    // 位置都落在「某个交通段的 transit 明细」上
    for (const issue of transitIssues) {
      expect(issue.location.path).toMatch(/^\/trip\/segments\/[^/]+\/transit$/);
    }
  });

  it('数量基线：9 天 / 32 地点 / 38 交通段 / 38 预算项 / 3 阶段 / 27 餐食 / 24 口碑', () => {
    const result = parseImport(JSON.stringify(trip));
    expect(result.summary).toEqual({
      days: 9,
      places: 32,
      segments: 38,
      budget_items: 38,
      phases: 3,
      meals: 27,
      ratings: 24,
    });
  });

  it('总问题数 = 2 blocking + 8 warn，判定级别为 L2', () => {
    const result = parseImport(JSON.stringify(trip));
    expect(result.issues).toHaveLength(10);
    expect(result.issues.filter((i) => i.severity === 'blocking')).toHaveLength(2);
    expect(result.issues.filter((i) => i.severity === 'warn')).toHaveLength(8);
    expect(result.level).toBe('L2');
  });
});

/* ──────────────────────────────────────────────────────────────
 * 2. 预检面板（UI 层）
 * ────────────────────────────────────────────────────────────── */

describe('QA · 预检面板只显示 L2（L1 静默）', () => {
  const result = parseImport(JSON.stringify(trip));

  it('selectPrecheckIssues 只挑出 blocking 的 2 条', () => {
    const selected = selectPrecheckIssues(result.issues);
    expect(selected).toHaveLength(2);
    expect(selected.every((issue) => issue.code === 'XREF_ORPHAN_RATING')).toBe(true);
  });

  it('面板里恰好渲染 2 条待确认项，且没有一条 CONTENT_TRANSIT_MISSING', () => {
    render(
      <ImportPrecheckPanel
        issues={result.issues}
        decisions={{}}
        onDecide={() => undefined}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );

    const items = screen.getAllByTestId('precheck-item');
    expect(items).toHaveLength(2);
    expect(screen.getByTestId('precheck-count').textContent ?? '').toContain('2 处需确认');

    // 面板文本里不得出现任何 CONTENT_TRANSIT_MISSING 的定位路径
    const panelText = screen.getByTestId('import-precheck-panel').textContent ?? '';
    for (const issue of result.issues) {
      if (issue.code === 'CONTENT_TRANSIT_MISSING') {
        expect(panelText).not.toContain(issue.location.path);
        expect(panelText).not.toContain(issue.code);
      }
    }
    // 但静默数量要给一行汇总（不逐条罗列）
    expect(screen.getByTestId('precheck-silent-note').textContent ?? '').toContain('8 处内容缺失');
  });

  it('面板里确实展示了两条孤儿口碑的定位', () => {
    render(
      <ImportPrecheckPanel
        issues={result.issues}
        decisions={{}}
        onDecide={() => undefined}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    const panelText = screen.getByTestId('import-precheck-panel').textContent ?? '';
    expect(panelText).toContain('无名渡口');
    expect(panelText).toContain('老槐树');
    expect(panelText).toContain('XREF_ORPHAN_RATING');
  });

  it('没有 blocking 时面板整体不渲染（而不是渲染一个空壳）', () => {
    render(
      <ImportPrecheckPanel
        issues={result.issues.filter((issue) => issue.severity === 'warn')}
        decisions={{}}
        onDecide={() => undefined}
        onCancel={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(screen.queryByTestId('import-precheck-panel')).toBeNull();
  });
});
